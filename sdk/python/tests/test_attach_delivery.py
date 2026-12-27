"""Offline tests for notifications received while the Python SDK attaches."""

from __future__ import annotations

import asyncio
import base64
import json
import socket
import unittest
from collections import deque
from typing import Any
from unittest.mock import Mock, patch

from zmux import AsyncZmuxClient, ZmuxClient, ZmuxProtocolError, ZmuxRpcError, ZmuxTimeoutError

PANE_ID = "pane-1"
GENERATION = 3
REPLAY_START = 40
REPLAY = b"old\n"
REPLAY_END = REPLAY_START + len(REPLAY)
LIVE = b"\x00\xffnew\n"
EXIT_CODE = 7

Frame = dict[str, Any]
Exchange = tuple[str, tuple[Frame, ...]]


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


ATTACHED = {
    "result": {
        "clientId": "client-1",
        "sessionId": "session-1",
        "windowId": "window-1",
        "paneId": PANE_ID,
        "rows": 24,
        "cols": 80,
        "created": False,
        "exited": False,
        "exitCode": None,
        "signal": None,
        "generation": GENERATION,
        "replayBase64": _b64(REPLAY),
        "replayStartOffset": REPLAY_START,
        "replayEndOffset": REPLAY_END,
    },
}


def _output(data: bytes) -> Frame:
    return {
        "method": "pane_output",
        "params": {
            "pane_id": PANE_ID,
            "data_base64": _b64(data),
            "offset": REPLAY_END,
            "generation": GENERATION,
        },
    }


def _exit(code: int) -> Frame:
    return {
        "method": "session_exited",
        "params": {
            "session_id": PANE_ID,
            "pid": 123,
            "exit_code": code,
            "signal": None,
            "generation": GENERATION,
        },
    }


ATTACH_BURST = ("client.attach", (ATTACHED, _output(LIVE), _exit(EXIT_CODE)))
REJECTED_ATTACH = (
    "client.attach",
    (
        _output(b"stale\n"),
        _exit(99),
        {"error": {"code": -32602, "message": "attach rejected"}},
    ),
)
CLEAN_ATTACH = ("client.attach", (ATTACHED,))
LATER_BURST = ("daemon.ping", ({"result": {"version": "0.4.0"}}, _output(LIVE), _exit(EXIT_CODE)))


class _ReplyScript:
    """Return one complete NDJSON read per scripted request."""

    def __init__(self, exchanges: tuple[Exchange, ...]) -> None:
        self._exchanges = deque(exchanges)

    def reply(self, payload: bytes) -> bytes:
        request = json.loads(payload)
        if not self._exchanges:
            raise AssertionError(f"unexpected request: {request!r}")
        method, frames = self._exchanges.popleft()
        if request["method"] != method:
            raise AssertionError(f"expected {method}, got {request!r}")
        if method == "client.attach" and request["params"]["paneId"] != PANE_ID:
            raise AssertionError(f"unexpected attach target: {request!r}")

        lines = []
        for frame in frames:
            message = {"jsonrpc": "2.0", **frame}
            if "method" not in frame:
                message["id"] = request["id"]
            lines.append(json.dumps(message).encode("ascii") + b"\n")
        return b"".join(lines)


def _sync_client(*exchanges: Exchange) -> ZmuxClient:
    script = _ReplyScript(exchanges)
    reads: deque[bytes] = deque()
    sock = Mock(spec=socket.socket)
    sock.sendall.side_effect = lambda payload: reads.append(script.reply(payload))
    sock.recv.side_effect = lambda size: reads.popleft()
    return ZmuxClient(sock, "/unused-zmux.sock")


def _async_client(*exchanges: Exchange) -> AsyncZmuxClient:
    script = _ReplyScript(exchanges)
    reader = asyncio.StreamReader()
    writer = Mock(spec=asyncio.StreamWriter)
    writer.write.side_effect = lambda payload: reader.feed_data(script.reply(payload))
    return AsyncZmuxClient(reader, writer, "/unused-zmux.sock")


class SyncAttachDeliveryTests(unittest.TestCase):
    def test_listener_error_preserves_other_listeners_and_same_read_reply(self) -> None:
        burst = ("daemon.ping", (_output(LIVE), {"result": {"version": "0.4.0"}}))
        with _sync_client(burst) as client:
            events = []
            client.on_notification(Mock(side_effect=ValueError("callback failed")))
            client.on_notification(events.append)
            with self.assertLogs("zmux.client", level="ERROR") as logs:
                self.assertEqual(client.ping().version, "0.4.0")
            self.assertIn("ValueError: callback failed", logs.output[0])
            self.assertEqual([event.method for event in events], ["pane_output"])
            self.assertEqual(client.drain_notifications(), events)

    def test_listener_interrupt_propagates(self) -> None:
        with _sync_client(("daemon.ping", (_output(LIVE),))) as client:
            client.on_notification(Mock(side_effect=KeyboardInterrupt))
            with self.assertRaises(KeyboardInterrupt):
                client.ping()

    def test_listener_error_does_not_hide_malformed_reply(self) -> None:
        with _sync_client(("daemon.ping", (_output(LIVE), {}))) as client:
            client.on_notification(Mock(side_effect=ValueError("callback failed")))
            with self.assertLogs("zmux.client", level="ERROR"), self.assertRaises(ZmuxProtocolError):
                client.ping()

    def test_timed_out_wait_preserves_unmatched_output(self) -> None:
        with _sync_client(CLEAN_ATTACH) as client:
            pane = client.attach(PANE_ID)
            with self.assertRaises(ZmuxTimeoutError):
                pane.wait_for(pattern="NEVER", timeout=0)
            self.assertEqual(pane.wait_for(pattern="old", timeout=0).match, "old")
            self.assertEqual(pane.read_output(timeout=0), b"\n")

    def test_reopening_socket_ends_other_attachments(self) -> None:
        with _sync_client(CLEAN_ATTACH, CLEAN_ATTACH) as client:
            first = client.attach(PANE_ID)
            second = client.attach(PANE_ID)
            client.close()
            with _sync_client(CLEAN_ATTACH, CLEAN_ATTACH) as replacement:
                with patch.object(ZmuxClient, "_open_socket", return_value=replacement._sock):
                    first.reconnect()
                self.assertEqual(second.read_output(timeout=0), REPLAY)
                self.assertIsNone(second.read_output(timeout=0))
                second.reconnect()
                self.assertFalse(second.detached)

    def test_output_and_exit_in_attach_reply_read(self) -> None:
        with _sync_client(ATTACH_BURST) as client:
            events = []
            client.on_notification(events.append)
            pane = client.attach(PANE_ID)

            self.assertEqual([event.method for event in events], ["pane_output", "session_exited"])
            self.assertEqual(client.drain_notifications(), events)
            self.assertEqual(pane.attach_result.replay_start_offset, REPLAY_START)
            self.assertEqual(pane.attach_result.replay_end_offset, REPLAY_END)
            self.assertEqual(pane.read_output(timeout=0), REPLAY)
            with self.subTest("cursor and exit state"):
                self.assertEqual(
                    (pane.generation, pane.cursor_offset, pane.exited, pane.exit_code, pane.signal),
                    (GENERATION, REPLAY_END + len(LIVE), True, EXIT_CODE, None),
                )
            with self.subTest("live bytes and end of stream"):
                try:
                    self.assertEqual(pane.read_output(timeout=0), LIVE)
                except ZmuxTimeoutError as exc:
                    self.fail(f"live bytes missing immediately after attach: {exc}")
                self.assertIsNone(pane.read_output(timeout=0))

    def test_rejected_attach_does_not_leak_events_into_retry(self) -> None:
        with _sync_client(REJECTED_ATTACH, CLEAN_ATTACH, LATER_BURST) as client:
            with self.assertRaisesRegex(ZmuxRpcError, "attach rejected"):
                client.attach(PANE_ID)

            pane = client.attach(PANE_ID)
            self.assertEqual((pane.cursor_offset, pane.exited, pane.exit_code), (REPLAY_END, False, None))
            self.assertEqual(pane.read_output(timeout=0), REPLAY)
            with self.assertRaises(ZmuxTimeoutError):
                pane.read_output(timeout=0)

            self.assertEqual(client.ping().version, "0.4.0")
            self.assertEqual(pane.read_output(timeout=0), LIVE)
            self.assertEqual(
                (pane.cursor_offset, pane.exited, pane.exit_code),
                (REPLAY_END + len(LIVE), True, EXIT_CODE),
            )
            self.assertIsNone(pane.read_output(timeout=0))


class AsyncAttachDeliveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_output_and_exit_in_attach_reply_read(self) -> None:
        async with _async_client(ATTACH_BURST) as client:
            events = []
            client.on_notification(events.append)
            pane = await client.attach(PANE_ID)

            self.assertEqual([event.method for event in events], ["pane_output", "session_exited"])
            self.assertEqual(pane.attach_result.replay_start_offset, REPLAY_START)
            self.assertEqual(pane.attach_result.replay_end_offset, REPLAY_END)
            self.assertEqual(await pane.read_output(timeout=0), REPLAY)
            with self.subTest("cursor and exit state"):
                self.assertEqual(
                    (pane.generation, pane.cursor_offset, pane.exited, pane.exit_code, pane.signal),
                    (GENERATION, REPLAY_END + len(LIVE), True, EXIT_CODE, None),
                )
            with self.subTest("live bytes and end of stream"):
                try:
                    self.assertEqual(await pane.read_output(timeout=0), LIVE)
                except ZmuxTimeoutError as exc:
                    self.fail(f"live bytes missing immediately after attach: {exc}")
                self.assertIsNone(await pane.read_output(timeout=0))

    async def test_rejected_attach_does_not_leak_events_into_retry(self) -> None:
        async with _async_client(REJECTED_ATTACH, CLEAN_ATTACH, LATER_BURST) as client:
            with self.assertRaisesRegex(ZmuxRpcError, "attach rejected"):
                await client.attach(PANE_ID)

            pane = await client.attach(PANE_ID)
            self.assertEqual((pane.cursor_offset, pane.exited, pane.exit_code), (REPLAY_END, False, None))
            self.assertEqual(await pane.read_output(timeout=0), REPLAY)
            with self.assertRaises(ZmuxTimeoutError):
                await pane.read_output(timeout=0)

            self.assertEqual((await client.ping()).version, "0.4.0")
            self.assertEqual(await pane.read_output(timeout=0), LIVE)
            self.assertEqual(
                (pane.cursor_offset, pane.exited, pane.exit_code),
                (REPLAY_END + len(LIVE), True, EXIT_CODE),
            )
            self.assertIsNone(await pane.read_output(timeout=0))
