"""Offline regression tests for async recovery and shared transport helpers."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import unittest
from typing import Any
from unittest.mock import AsyncMock, Mock, patch

from zmux import AsyncZmuxClient, PaneBellEvent, ZmuxTimeoutError
from zmux._transport import build_send_params, match_pattern

REPLAY = b"READY\n"


def _frame(**fields: Any) -> bytes:
    return json.dumps({"jsonrpc": "2.0", **fields}).encode("ascii") + b"\n"


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _streams(*, replay: bytes = REPLAY, before_reply: bytes = b"") -> tuple[asyncio.StreamReader, Mock]:
    """Return streams whose peer answers each request in a single read."""
    reader = asyncio.StreamReader()

    def respond(payload: bytes) -> None:
        request = json.loads(payload)
        if "id" not in request:
            return
        result: dict[str, Any] = {"ok": True, "version": "test"}
        if request["method"] == "client.attach":
            pane_id = request["params"]["paneId"]
            result = {
                "clientId": f"client-{pane_id}",
                "sessionId": "session-1",
                "windowId": "window-1",
                "paneId": pane_id,
                "rows": 24,
                "cols": 80,
                "created": False,
                "exited": False,
                "exitCode": None,
                "signal": None,
                "generation": 1,
                "replayBase64": _b64(replay),
                "replayStartOffset": 0,
                "replayEndOffset": len(replay),
            }
        reader.feed_data(before_reply + _frame(id=request["id"], result=result))

    writer = Mock(spec=asyncio.StreamWriter)
    writer.write.side_effect = respond
    return reader, writer


def _client(**options: bytes) -> AsyncZmuxClient:
    reader, writer = _streams(**options)
    return AsyncZmuxClient(reader, writer, "/unused-zmux.sock")


class AsyncRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_raising_callback_keeps_the_connection_open(self) -> None:
        reported: list[str] = []
        asyncio.get_running_loop().set_exception_handler(
            lambda _loop, context: reported.append(str(context.get("exception")))
        )
        bell = _frame(method="pane_bell", params={"pane_id": "pane-a", "last_bell_ms": 9, "generation": 1})
        seen: list[object] = []

        def broken(_event: object) -> None:
            raise ValueError("callback failed")

        async with _client(before_reply=bell) as client:
            client.on_notification(broken)
            client.on_notification(seen.append)
            self.assertEqual((await client.ping()).version, "test")
            self.assertFalse(client.is_closed)
        self.assertEqual(reported, ["callback failed"])
        self.assertEqual([type(event) for event in seen], [PaneBellEvent])

    async def test_wait_for_timeout_keeps_unmatched_output(self) -> None:
        async with _client() as client:
            pane = await client.attach("pane-a")
            with self.assertRaises(ZmuxTimeoutError):
                await pane.wait_for(pattern="NEVER", timeout=0.01)
            result = await pane.wait_for(pattern="READY", timeout=1.0)
            self.assertEqual(result.match, "READY")
            self.assertEqual(await pane.read_output(timeout=0), b"\n")

    async def test_wait_for_cancellation_keeps_unmatched_output(self) -> None:
        async with _client() as client:
            pane = await client.attach("pane-a")
            task = asyncio.create_task(pane.wait_for(pattern="NEVER", timeout=None))
            await asyncio.sleep(0)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(await pane.read_output(timeout=0), REPLAY)

    async def test_regex_match_keeps_bytes_after_invalid_utf8(self) -> None:
        async with _client(replay=b"\xff\xffREADY-tail") as client:
            pane = await client.attach("pane-a")
            await pane.wait_for(pattern=re.compile("READY"), timeout=1.0)
            self.assertEqual(await pane.read_output(timeout=0), b"-tail")

    async def test_notifications_end_on_a_closed_client(self) -> None:
        client = _client()
        await client.close()

        async def collect() -> list[object]:
            return [event async for event in client.notifications()]

        self.assertEqual(await asyncio.wait_for(collect(), timeout=1.0), [])

    async def test_sibling_pane_ends_until_reconnected(self) -> None:
        async with _client() as client:
            first = await client.attach("pane-a")
            second = await client.attach("pane-b")
            self.assertEqual(await second.read_output(timeout=0), REPLAY)
            await client.close()

            reader, writer = _streams()
            with patch.object(AsyncZmuxClient, "_open_streams", AsyncMock(return_value=(reader, writer))):
                await first.reconnect()
            self.assertIsNone(await second.read_output(timeout=1.0))

            await second.reconnect()
            live = {"pane_id": "pane-b", "data_base64": _b64(b"live"), "offset": len(REPLAY), "generation": 1}
            reader.feed_data(_frame(method="pane_output", params=live))
            self.assertEqual(await second.read_output(timeout=1.0), b"live")


class TransportHelperTests(unittest.TestCase):
    def test_text_match_returns_original_byte_offset(self) -> None:
        ready = re.compile("READY")
        for prefix in (b"", b"\xff\xff", b"\xe2\x82", b"\xf0\x9f\x98", "é\ufffd".encode(), b"\xffok\xe2\x82"):
            with self.subTest(prefix=prefix):
                self.assertEqual(match_pattern(prefix + b"READY-tail", ready), ("READY", len(prefix) + 5))
        self.assertEqual(match_pattern(b"\xffREADY-tail", "\ufffdREADY"), ("\ufffdREADY", 6))

    def test_enter_is_appended_to_data(self) -> None:
        for enter, expected in ((False, b"ls"), (True, b"ls\r")):
            with self.subTest(enter=enter):
                params = build_send_params("pane-a", data=b"ls", enter=enter)
                self.assertEqual(base64.b64decode(params["dataBase64"]), expected)


if __name__ == "__main__":
    unittest.main()
