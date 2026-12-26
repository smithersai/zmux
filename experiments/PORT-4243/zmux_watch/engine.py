"""The two interchangeable matching engines: native (engine.c) and pure Python.

Both drain an event socket on their own thread and produce identical events.
The Python engine is the portable fallback and the reference in tests.
"""

from __future__ import annotations

import ctypes
import json
import queue
import re
import socket
import subprocess
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import NamedTuple

from zmux import PaneOutputEvent, ZmuxError, parse_notification
from zmux.protocol import FrameDecoder

MATCH, GAP, FRAME, EOF = 1, 2, 3, 4
LINE_CAP = 256


class Event(NamedTuple):
    kind: int
    pane: int = -1
    pattern: int = -1
    start: int = 0
    end: int = 0
    generation: int = 0
    data: bytes = b""


class PaneSpec(NamedTuple):
    id: str
    generation: int


def build(target: Path, compiler: Sequence[str] = ("cc",)) -> Path:
    """Compile engine.c into `target`. Needs a C11 compiler and nothing else."""
    source = Path(__file__).with_name("engine.c")
    flags = ["-std=c11", "-D_GNU_SOURCE", "-O2", "-shared", "-fPIC", "-pthread"]
    subprocess.run([*compiler, *flags, "-o", str(target), str(source)], check=True)
    return target


class _CEvent(ctypes.Structure):
    _fields_ = [
        ("next", ctypes.c_void_p),
        ("kind", ctypes.c_int32),
        ("pane", ctypes.c_int32),
        ("pattern", ctypes.c_int32),
        ("len", ctypes.c_uint32),
        ("start", ctypes.c_uint64),
        ("end", ctypes.c_uint64),
        ("generation", ctypes.c_uint64),
    ]


class NativeEngine:
    def __init__(self, library: str | Path, patterns: Sequence[bytes], panes: Sequence[PaneSpec]) -> None:
        self._lib = lib = ctypes.CDLL(str(library))
        u64, size, ptr, i32 = ctypes.c_uint64, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_int
        strings = ctypes.POINTER(ctypes.c_char_p)
        for name, result, args in (
            ("zw_new", ptr, [strings, ctypes.POINTER(size), size, strings, ctypes.POINTER(u64), size]),
            ("zw_start", i32, [ptr, i32]),
            ("zw_repair", i32, [ptr, size, u64, u64, ctypes.c_char_p, size, i32]),
            ("zw_expect", i32, [ptr, size, u64, u64]),
            ("zw_position", None, [ptr, size, *[ctypes.POINTER(u64)] * 3]),
            ("zw_bytes", u64, [ptr]),
            ("zw_next", ctypes.POINTER(_CEvent), [ptr, ctypes.c_int64]),
            ("zw_event_free", None, [ctypes.POINTER(_CEvent)]),
            ("zw_free", None, [ptr]),
        ):
            function = getattr(lib, name)
            function.restype, function.argtypes = result, args
        self._engine = lib.zw_new(
            (ctypes.c_char_p * len(patterns))(*patterns),
            (size * len(patterns))(*map(len, patterns)),
            len(patterns),
            (ctypes.c_char_p * len(panes))(*(p.id.encode() for p in panes)),
            (u64 * len(panes))(*(p.generation for p in panes)),
            len(panes),
        )
        if not self._engine:
            raise MemoryError("could not create the native watch engine")

    def start(self, sock: socket.socket) -> None:
        self._sock = sock  # keeps the descriptor open while the thread reads it
        sock.settimeout(None)
        if self._lib.zw_start(self._engine, sock.fileno()):
            raise RuntimeError("could not start the native watch thread")

    def repair(self, pane: int, generation: int, offset: int, data: bytes, lost: bool = False) -> None:
        self._lib.zw_repair(self._engine, pane, generation, offset, data, len(data), lost)

    def expect(self, pane: int, generation: int, end: int) -> None:
        self._lib.zw_expect(self._engine, pane, generation, end)

    def position(self, pane: int) -> tuple[int, int, int]:
        """Return the pane's generation and cursor, and the number of events emitted so far."""
        out = [ctypes.c_uint64() for _ in range(3)]
        self._lib.zw_position(self._engine, pane, *map(ctypes.byref, out))
        return out[0].value, out[1].value, out[2].value

    def bytes_scanned(self) -> int:
        return int(self._lib.zw_bytes(self._engine))

    def next(self, timeout: float) -> Event | None:
        pointer = self._lib.zw_next(self._engine, int(timeout * 1000))
        if not pointer:
            return None
        try:
            e = pointer.contents
            address = ctypes.addressof(e) + ctypes.sizeof(_CEvent)
            return Event(e.kind, e.pane, e.pattern, e.start, e.end, e.generation, ctypes.string_at(address, e.len))
        finally:
            self._lib.zw_event_free(pointer)

    def close(self) -> None:
        if self._engine:
            self._lib.zw_free(self._engine)
            self._engine = None
            if hasattr(self, "_sock"):
                self._sock.close()


# One complete escape sequence, as the state machine in engine.c consumes it.
_ESCAPE = re.compile(
    rb"\x1b(?:"
    rb"\[[^\x1b@-~]*(?:[@-~]|(?=\x1b))"
    rb"|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b[^\\]))"
    rb"|[ -/][^\x1b0-\xff]*(?:[0-\xff]|(?=\x1b))"
    rb"|(?=\x1b)"
    rb"|[^\x1b\[\]PX^_ -/])",
    re.DOTALL,
)
_HIDDEN = bytes(c for c in range(0x20) if c not in b"\n\t") + b"\x7f"


def _carry(tail: bytes) -> bytes:
    """Shorten an unfinished escape to a prefix that leaves the parser in the same state."""
    if len(tail) < 2:
        return tail
    if tail[1] in b"]PX^_":
        return tail[:2] + (b"\x1b" if len(tail) > 2 and tail.endswith(b"\x1b") else b"")
    return tail[:2]


class _Pane:
    def __init__(self, spec: PaneSpec, patterns: int) -> None:
        self.id = spec.id
        self.patterns = patterns
        self.restart(spec.generation)

    def restart(self, generation: int) -> None:
        self.generation = generation
        self.cursor = self.tip = 0
        self.gapped = False
        self.armed = set(range(self.patterns))
        self.reset_text()

    def reset_text(self) -> None:
        self.escape = self.recent = self.line = b""


class PythonEngine:
    def __init__(self, patterns: Sequence[bytes], panes: Sequence[PaneSpec]) -> None:
        self._patterns = list(patterns)
        self._overlap = max(map(len, patterns)) - 1
        self._panes = [_Pane(p, len(patterns)) for p in panes]
        self._index = {p.id: i for i, p in enumerate(self._panes)}
        self._lock = threading.Lock()
        self._events: queue.SimpleQueue[Event] = queue.SimpleQueue()
        self._bytes = self._emitted = 0
        self._thread: threading.Thread | None = None

    def start(self, sock: socket.socket) -> None:
        self._sock = sock
        sock.settimeout(None)
        self._thread = threading.Thread(target=self._read, name="zmux-watch", daemon=True)
        self._thread.start()

    def _read(self) -> None:
        decoder = FrameDecoder()
        try:
            while chunk := self._sock.recv(1 << 18):
                for frame in decoder.feed(chunk):
                    method = frame.get("method")
                    if method == "pane_output":
                        event = parse_notification(method, frame.get("params"))
                        assert isinstance(event, PaneOutputEvent)
                        index = self._index.get(event.pane_id)
                        if index is not None:
                            with self._lock:
                                self._take(index, event.generation, event.offset, event.data, False)
                    else:
                        with self._lock:
                            self._emit(Event(FRAME, data=json.dumps(frame).encode()))
        except (OSError, ZmuxError):
            pass
        with self._lock:
            self._emit(Event(EOF))

    def _emit(self, event: Event) -> None:
        self._emitted += 1
        self._events.put(event)

    def _note_gap(self, index: int, end: int) -> None:
        p = self._panes[index]
        p.tip = max(p.tip, end)
        if not p.gapped and p.tip > p.cursor:
            p.gapped = True
            self._emit(Event(GAP, index, -1, p.cursor, p.tip, p.generation))

    def _take(self, index: int, generation: int, offset: int, data: bytes, repair: bool) -> None:
        p = self._panes[index]
        if generation < p.generation:
            return
        if generation > p.generation:
            p.restart(generation)
        end = offset + len(data)
        p.tip = max(p.tip, end)
        if offset > p.cursor:
            self._note_gap(index, end)
            return
        if end > p.cursor:
            self._scan(index, p, data[p.cursor - offset :])
        if repair:
            p.gapped = False
            self._note_gap(index, p.tip)

    def _scan(self, index: int, p: _Pane, data: bytes) -> None:
        base = p.cursor - len(p.escape)
        raw = p.escape + data if p.escape else data
        text, p.escape = raw, b""
        if b"\x1b" in raw:
            text = _ESCAPE.sub(b"", raw)
            unfinished = text.find(b"\x1b")
            if unfinished >= 0:
                p.escape, text = _carry(text[unfinished:]), text[:unfinished]
        text = text.translate(None, _HIDDEN)

        window = p.recent + text
        hits = []
        for number in p.armed:
            pattern = self._patterns[number]
            at = window.find(pattern, max(0, len(p.recent) - len(pattern) + 1))
            if at >= 0:
                hits.append((at + len(pattern) - len(p.recent), number))
        for length, number in sorted(hits):
            p.armed.discard(number)
            seen = text[:length]
            line = seen.rpartition(b"\n")[2] if b"\n" in seen else p.line + seen
            end = base + _raw_length(raw, length)
            self._emit(Event(MATCH, index, number, 0, end, p.generation, line[:LINE_CAP]))

        p.line = (text.rpartition(b"\n")[2] if b"\n" in text else p.line + text)[:LINE_CAP]
        p.recent = window[-self._overlap :] if self._overlap else b""
        p.cursor += len(data)
        self._bytes += len(data)

    def repair(self, pane: int, generation: int, offset: int, data: bytes, lost: bool = False) -> None:
        with self._lock:
            p = self._panes[pane]
            if lost and generation == p.generation and offset > p.cursor:
                p.cursor = offset
                p.reset_text()
            self._take(pane, generation, offset, data, True)

    def expect(self, pane: int, generation: int, end: int) -> None:
        with self._lock:
            p = self._panes[pane]
            if generation > p.generation:
                p.restart(generation)
            if generation == p.generation:
                self._note_gap(pane, end)

    def position(self, pane: int) -> tuple[int, int, int]:
        with self._lock:
            return self._panes[pane].generation, self._panes[pane].cursor, self._emitted

    def bytes_scanned(self) -> int:
        return self._bytes

    def next(self, timeout: float) -> Event | None:
        try:
            return self._events.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self) -> None:
        if self._thread:
            try:
                self._sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            self._thread.join()
            self._sock.close()
            self._thread = None


def _raw_length(raw: bytes, visible: int) -> int:
    """Return how many raw bytes produce the first `visible` visible bytes."""
    position = 0
    for escape in [*_ESCAPE.finditer(raw), None]:
        end = escape.start() if escape else len(raw)
        shown = len(raw[position:end].translate(None, _HIDDEN))
        if shown >= visible:
            for i in range(position, end):
                visible -= raw[i] not in _HIDDEN
                if not visible:
                    return i + 1
        visible -= shown
        position = escape.end() if escape else end
    raise AssertionError("visible text is longer than its source")
