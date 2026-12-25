"""`Watch`: first-match events and provable answers across many panes."""

from __future__ import annotations

import json
import os
import queue
import socket
import threading
import time
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from zmux import ZmuxClient, ZmuxConnectionError, ZmuxError, ZmuxRpcError, encode_request, resolve_socket_path
from zmux._transport import verify_peer_euid

from .engine import EOF, FRAME, GAP, MATCH, Event, NativeEngine, PaneSpec, PythonEngine

_EVERYTHING = 1 << 40
# Time between reads of an active pane. A burst starts at the first and relaxes to the second.
FIRST_INTERVAL, READ_INTERVAL = 0.002, 0.02
# zmuxd announces activity only after 1 s of silence, so keep reading for longer than that.
QUIET = 1.5
# A read this large means the pane may outrun zmuxd's 256 KiB limit before the next one.
FAST = 64 * 1024


@dataclass(frozen=True)
class Match:
    """The first time `pattern` appeared in `pane`. `offset` is just past it."""

    pane: str
    pattern: str
    offset: int
    generation: int
    line: str


@dataclass(frozen=True)
class Exited:
    """The pane's process ended. Every match in its output has been reported before this."""

    pane: str
    exit_code: int | None
    signal: int | None


@dataclass(frozen=True)
class Lost:
    """Output zmuxd no longer has. Text in [start, end) cannot be checked.

    `end` is None when the pane itself was removed.
    """

    pane: str
    start: int
    end: int | None


@dataclass(frozen=True)
class Verdict:
    """`answer` is "seen", "absent" (every byte up to `checked_to` was read), or "unknown"."""

    answer: str
    checked_to: int
    match: Match | None = None
    lost: tuple[Lost, ...] = ()


@dataclass
class _State:
    name: str
    id: str
    matches: dict[int, Match] = field(default_factory=dict)
    lost: list[Lost] = field(default_factory=list)
    generation: int = 0
    live: bool = False
    read_at: float | None = None
    active_until: float = 0.0
    delay: float = FIRST_INTERVAL
    seen_end: int = -1
    exited: Exited | None = None
    exit_after: int | None = None  # engine events to handle before reporting the exit

    def wake(self) -> None:
        self.read_at = 0.0
        self.active_until = time.monotonic() + QUIET
        self.delay = FIRST_INTERVAL


class Watch:
    """Watch `panes` for literal `patterns` on a background thread.

    Subscribing to a pane makes zmuxd encode, copy, and queue every chunk it prints,
    which slows busy panes down. So a pane is normally read by offset: zmuxd says when
    it becomes active, and `Watch` fetches what is new until it goes quiet. Only a pane
    printing too fast for that is subscribed to, until its next burst.

    `library` is a compiled engine.c (default `$ZMUX_WATCH_LIB`). Without one the
    pure Python engine is used. `since="now"` ignores output already printed.
    """

    def __init__(
        self,
        panes: Sequence[str],
        patterns: Sequence[str],
        *,
        socket_path: str | None = None,
        since: str = "start",
        library: str | Path | None = None,
    ) -> None:
        if since not in ("start", "now"):
            raise ValueError('since must be "start" or "now"')
        encoded = [p.encode() for p in patterns]
        if not 1 <= len(encoded) <= 64 or not panes:
            raise ValueError("Watch needs at least one pane and 1 to 64 patterns")
        if any(not p or any(c < 0x20 and c not in b"\n\t" or c == 0x7F for c in p) for p in encoded):
            raise ValueError("patterns must be non-empty visible text")

        self._path = resolve_socket_path(socket_path)
        self._patterns = list(patterns)
        self._events: queue.SimpleQueue[Match | Exited | Lost | None] = queue.SimpleQueue()
        self._changed = threading.Condition()
        self._closing = False
        self._handled = 0
        self._error: ZmuxError | None = None
        self._client: ZmuxClient | None = None  # used only by the background thread

        with ZmuxClient.connect(self._path) as client:
            infos = [client.info_session(p) for p in panes]
            self._states = [_State(n, i.pane_id or i.id, generation=i.generation) for n, i in zip(panes, infos)]
            starts = [self._end(client, s.id) for s in self._states] if since == "now" else []
        specs = [PaneSpec(s.id, s.generation) for s in self._states]
        library = library or os.environ.get("ZMUX_WATCH_LIB")
        self._engine: NativeEngine | PythonEngine = (
            NativeEngine(library, encoded, specs) if library else PythonEngine(encoded, specs)
        )
        for index, (generation, end) in enumerate(starts):
            self._engine.expect(index, generation, 0)
            self._engine.repair(index, generation, end, b"", lost=True)
        self._sock = self._open()
        self._engine.start(self._sock)
        self._subscribe()
        self._thread = threading.Thread(target=self._serve, name="zmux-watch-events", daemon=True)
        self._thread.start()

    def _open(self) -> socket.socket:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.settimeout(10)
            sock.connect(self._path)
            verify_peer_euid(sock)
        except OSError as exc:
            sock.close()
            raise ZmuxConnectionError(f"could not watch {self._path!r}: {exc}") from exc
        return sock

    def _subscribe(self) -> None:
        """Ask for the output of `live` panes. Activity and exits arrive for every pane anyway."""
        panes = [s.id for s in self._states if s.live]
        self._sock.sendall(encode_request("events.subscribe", {"panes": panes}, 1))

    @staticmethod
    def _end(client: ZmuxClient, pane: str) -> tuple[int, int]:
        """Return the pane's (generation, end offset). An empty pattern matches at once."""
        reply = client.call("pane.wait", {"paneId": pane, "pattern": "", "timeoutMs": 1})
        return reply["generation"], reply["offset"]

    # -- background thread ---------------------------------------------------

    def _serve(self) -> None:
        try:
            while not self._closing:
                event = self._engine.next(self._until_due())
                if event and event.kind == EOF:
                    raise ZmuxConnectionError("zmuxd closed the watch connection")
                if event:
                    self._handle(event)
                self._read_due()
                self._handled += event is not None
                self._report_exits()
                with self._changed:
                    self._changed.notify_all()
        except (ZmuxError, OSError) as exc:
            if not self._closing:
                self._error = exc if isinstance(exc, ZmuxError) else ZmuxConnectionError(str(exc))
        self._closing = True
        if self._client:
            self._client.close()
        self._events.put(None)
        with self._changed:
            self._changed.notify_all()

    def _until_due(self) -> float:
        due = [s.read_at for s in self._states if s.read_at is not None]
        return min(0.5, max(0.0, min(due) - time.monotonic())) if due else 0.5

    def _handle(self, event: Event) -> None:
        if event.kind == MATCH:
            state = self._states[event.pane]
            self._enter(state, event.generation)
            line = event.data.decode("utf-8", errors="replace")
            match = Match(state.name, self._patterns[event.pattern], event.end, event.generation, line)
            state.matches[event.pattern] = match
            self._events.put(match)
        elif event.kind == GAP:
            self._states[event.pane].read_at = 0.0
        elif event.kind == FRAME:
            self._handle_frame(json.loads(event.data))

    @staticmethod
    def _enter(state: _State, generation: int) -> None:
        if generation > state.generation:
            state.generation = generation
            state.matches.clear()
            state.lost.clear()

    def _handle_frame(self, frame: dict[str, Any]) -> None:
        if "id" in frame:
            if "error" in frame:
                raise ZmuxConnectionError(f"events.subscribe failed: {frame['error']}")
            # The subscription is in place. Fetch whatever came before it.
            for state in self._states:
                state.wake()
            return
        params = frame.get("params", {})
        method = frame.get("method")
        target = params.get("session_id" if method == "session_exited" else "pane_id")
        for index, state in enumerate(self._states):
            if state.id != target:
                continue
            if method == "pane_output_dropped":
                self._engine.expect(index, params["generation"], params["resume_offset"])
            elif method == "pane_activity" and state.live:
                state.live = False
                self._subscribe()
            elif method in ("pane_activity", "pane_respawned"):
                state.wake()
            elif method == "session_exited":
                state.wake()
                state.exited = Exited(state.name, params.get("exit_code"), params.get("signal"))

    def _read_due(self) -> None:
        now = time.monotonic()
        due = [(i, s) for i, s in enumerate(self._states) if s.read_at is not None and s.read_at <= now]
        if not due:
            if self._client and self._until_due() == 0.5:
                # An idle connection would back up with notifications nobody reads.
                self._client.close()
                self._client = None
            return
        self._client = self._client or ZmuxClient.connect(self._path)
        for index, state in due:
            try:
                size = self._read(self._client, index, state)
            except ZmuxRpcError:  # the pane was removed, and its scrollback with it
                self._lose(Lost(state.name, self._engine.position(index)[1], None), state)
                state.read_at, state.exit_after = None, 0
                continue
            now = time.monotonic()
            if (size is None or size > FAST) and not state.live:
                state.live = True
                self._subscribe()
            if size is None:
                state.read_at = now + READ_INTERVAL
                continue
            if state.exited:
                state.exit_after = self._engine.position(index)[2]
            if size:
                state.active_until = now + QUIET
            state.read_at = now + state.delay if now < state.active_until and not state.live else None
            state.delay = min(READ_INTERVAL, state.delay * 1.5)

    def _report_exits(self) -> None:
        for state in self._states:
            if state.exited and state.exit_after is not None and self._handled >= state.exit_after:
                self._events.put(state.exited)
                state.exited = state.exit_after = None

    def _lose(self, lost: Lost, state: _State) -> None:
        state.lost.append(lost)
        self._events.put(lost)

    def _read(self, client: ZmuxClient, index: int, state: _State) -> int | None:
        """Give the engine what the pane printed since its cursor, and return the size.

        None means that zmuxd still has it but the pane is too busy to get it exactly.
        """
        generation, cursor, _ = self._engine.position(index)
        replay = client.attach_raw(
            state.id, read_only=True, resize_policy="none", resume_from_offset=cursor, resume_generation=generation
        )
        client.detach(replay.client_id)
        client.drain_notifications()
        if replay.generation != generation:
            self._engine.expect(index, replay.generation, 0)
            self._enter(state, replay.generation)
            generation, cursor, _ = self._engine.position(index)
        start, end, data = replay.replay_start_offset, replay.replay_end_offset, replay.replay_bytes
        if start > cursor:
            # The replay is capped at 256 KiB. A capture holds more but has no offset, so
            # accept it only if the pane printed nothing while it was taken.
            if state.seen_end != end:
                state.seen_end = end
                return None
            captured = client.capture_session(state.id, lines=_EVERYTHING).raw_bytes
            if self._end(client, state.id) != (generation, end) or not captured.endswith(data):
                return None
            start, data = end - len(captured), captured
        if start > cursor:
            self._lose(Lost(state.name, cursor, start), state)
        self._engine.repair(index, generation, start, data, lost=start > cursor)
        return max(0, end - cursor)

    # -- caller's side -------------------------------------------------------

    def events(self, timeout: float | None = None) -> Iterator[Match | Exited | Lost]:
        """Yield events for `timeout` seconds in total. Raises ZmuxError if zmuxd goes away."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            try:
                left = None if deadline is None else max(0.0, deadline - time.monotonic())
                event = self._events.get(timeout=left)
            except queue.Empty:
                return
            if event is None:
                self._events.put(None)
                if self._error:
                    raise self._error
                return
            yield event

    def verdict(self, pane: str, pattern: str, timeout: float = 30.0) -> Verdict:
        """Say whether `pattern` has appeared in everything `pane` printed so far."""
        number = self._patterns.index(pattern)
        index = next(i for i, s in enumerate(self._states) if s.name == pane)
        state = self._states[index]
        with ZmuxClient.connect(self._path) as client:
            generation, end = self._end(client, state.id)
        self._engine.expect(index, generation, end)
        deadline = time.monotonic() + timeout
        with self._changed:
            while True:
                here, cursor, emitted = self._engine.position(index)
                match = state.matches.get(number)
                if match and match.generation == here:
                    return Verdict("seen", cursor, match)
                left = deadline - time.monotonic()
                caught_up = (here, cursor) >= (generation, end)
                if caught_up and self._handled >= emitted:
                    lost = tuple(state.lost)
                    return Verdict("unknown" if lost else "absent", cursor, None, lost)
                if left <= 0 or self._closing:
                    return Verdict("unknown", cursor, None, tuple(state.lost))
                self._changed.wait(min(left, 0.02))

    def bytes_scanned(self) -> int:
        return self._engine.bytes_scanned()

    def close(self) -> None:
        if not self._closing or self._thread.is_alive():
            self._closing = True
            self._thread.join()
        self._engine.close()

    def __enter__(self) -> Watch:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()
