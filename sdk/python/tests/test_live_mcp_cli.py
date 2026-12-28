"""End-to-end agent journeys through the built `zmux mcp` server, `zmuxd`, and a real PTY."""

from __future__ import annotations

import json
import os
import pathlib
import select
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
from typing import Any

from zmux import ZmuxClient, ZmuxConnectionError

ZMUX = pathlib.Path(__file__).resolve().parents[3] / "zig-out" / "bin" / "zmux"


class McpHost:
    """Drives one `zmux mcp` child the way an MCP host does: one JSON line per message."""

    def __init__(self, socket_path: str, env: dict[str, str], *flags: str) -> None:
        argv = [str(ZMUX), "mcp", "--socket", socket_path, *flags]
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, bufsize=0
        )
        self.next_id = 0

    def exchange(self, line: bytes) -> dict[str, Any]:
        self.proc.stdin.write(line + b"\n")
        ready, _, _ = select.select([self.proc.stdout], [], [], 20.0)
        assert ready, f"no reply to {line[:80]!r}"
        reply = self.proc.stdout.readline()
        assert reply, f"zmux mcp closed stdout after {line[:80]!r}"
        return json.loads(reply)

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self.next_id += 1
        frame = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}
        reply = self.exchange(json.dumps(frame).encode())
        assert reply["id"] == self.next_id, reply
        return reply

    def tool(self, tool_name: str, /, **arguments: Any) -> tuple[bool, str]:
        result = self.request("tools/call", {"name": tool_name, "arguments": arguments})["result"]
        return result["isError"], result["content"][0]["text"]

    def tool_ok(self, tool_name: str, /, **arguments: Any) -> Any:
        is_error, text = self.tool(tool_name, **arguments)
        assert not is_error, f"{tool_name}: {text}"
        return json.loads(text)

    def close(self) -> tuple[int, bytes]:
        """Close stdin like a departing host; return the exit code and any unread output."""
        self.proc.stdin.close()
        code = self.proc.wait(timeout=20.0)
        return code, self.proc.stdout.read()

    def dispose(self) -> None:
        self.proc.kill()
        self.proc.wait()
        self.proc.stdin.close()
        self.proc.stdout.close()


class LiveMcpCliTests(unittest.TestCase):
    def setUp(self) -> None:
        self.assertTrue(ZMUX.is_file(), f"{ZMUX} not found; run `zig build` first")
        self.tmp_dir = tempfile.mkdtemp(prefix="zmux-mcp-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp_dir, ignore_errors=True)
        self.socket_path = os.path.join(self.tmp_dir, "s.sock")
        # Keep the caller's zmux settings and shell profile out of the daemon and its panes.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("ZMUX", "SMITHERS"))}
        self.env.update(HOME=self.tmp_dir, SHELL="/bin/sh", ENV="")
        self.addCleanup(self.stop_daemon)

    def start_host(self, *flags: str) -> McpHost:
        host = McpHost(self.socket_path, self.env, *flags)
        self.addCleanup(host.dispose)
        return host

    def stop_daemon(self) -> None:
        try:
            with ZmuxClient.connect(self.socket_path, timeout=5.0) as client:
                client.shutdown()
        except ZmuxConnectionError:
            return
        # A graceful shutdown unlinks the socket.
        self.wait_until_fails(lambda: os.stat(self.socket_path), FileNotFoundError)

    def daemon_state(self) -> tuple[int, list[str | None]]:
        with ZmuxClient.connect(self.socket_path, timeout=5.0) as client:
            return client.ping().pid, [s.session_name for s in client.list_sessions()]

    def wait_until_fails(self, probe: Any, expected: type[Exception]) -> None:
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                probe()
            except expected:
                return
            time.sleep(0.02)
        self.fail(f"timed out waiting for {expected.__name__}")

    def test_agent_recovers_from_hung_command_and_daemon_crash(self) -> None:
        host = self.start_host()
        pinned = self.start_host("--no-spawn")

        # Without a daemon, a host that may not spawn gets a tool error and keeps serving.
        is_error, text = pinned.tool("zmux_list_sessions")
        self.assertTrue(is_error)
        self.assertIn("failed to connect to zmuxd", text)
        self.assertFalse(os.path.exists(self.socket_path))

        # The default host starts one. Exit status and output come from a real shell.
        host.tool_ok("zmux_create_session", name="agent", command="/bin/sh", cwd=self.tmp_dir)
        ran = host.tool_ok("zmux_exec", target="agent", command="echo $$ > shell.pid; (exit 7)")
        self.assertEqual((ran["exitCode"], ran["timedOut"]), (7, False))
        shell_pid = pathlib.Path(self.tmp_dir, "shell.pid").read_text().strip()

        # A hung command is reported as data, C-c frees the pane, and the same shell carries on.
        hung = host.tool_ok("zmux_exec", target="agent", command="sleep 300", timeoutMs=400)
        self.assertEqual((hung["exitCode"], hung["timedOut"]), (None, True))
        host.tool_ok("zmux_send_key", target="agent", key="C-c")
        after = pinned.tool_ok("zmux_exec", target="agent", command="echo PID=$$", timeoutMs=10_000)
        self.assertEqual((after["exitCode"], after["timedOut"]), (0, False))
        self.assertIn(f"PID={shell_pid}", after["output"])
        old_pid, names = self.daemon_state()
        self.assertEqual(names, ["agent"])

        # The host replaces a crashed daemon over its stale socket. The lost session is an error.
        os.kill(old_pid, signal.SIGKILL)
        self.wait_until_fails(self.daemon_state, ZmuxConnectionError)
        self.assertTrue(os.path.exists(self.socket_path))
        self.assertTrue(pinned.tool("zmux_list_sessions")[0])
        is_error, text = host.tool("zmux_read_screen", target="agent")
        self.assertTrue(is_error, text)
        self.assertIn("RPC error", text)
        host.tool_ok("zmux_create_session", name="agent", command="/bin/sh")
        ran = pinned.tool_ok("zmux_exec", target="agent", command="echo BACK", timeoutMs=10_000)
        self.assertEqual(ran["exitCode"], 0)
        self.assertIn("BACK", ran["output"])
        new_pid, names = self.daemon_state()
        self.assertNotEqual(new_pid, old_pid)
        self.assertEqual(names, ["agent"])

    def test_second_host_takes_over_a_session_and_ends_it(self) -> None:
        first = self.start_host()
        first.tool_ok("zmux_create_session", name="shared", command="/bin/sh", rows=30, cols=100)
        ran = first.tool_ok("zmux_exec", target="shared", command="echo PID=$$")
        shell_pid = int(ran["output"].split("PID=")[1].split()[0])
        # Sessions outlive their host: stdin EOF is a clean exit, not a shutdown.
        self.assertEqual(first.close(), (0, b""))
        os.kill(shell_pid, 0)

        second = self.start_host("--no-spawn")
        # The input never contains the joined marker, so terminal echo cannot satisfy the wait.
        second.tool_ok("zmux_send_input", target="shared", text="printf 'JOINED_%s\\n' MARKER", enter=True)
        waited = second.tool_ok("zmux_wait", target="shared", pattern="JOINED_MARKER", timeoutMs=5_000)
        self.assertTrue(waited["matched"], waited)
        screen = second.tool_ok("zmux_read_screen", target="shared")
        self.assertEqual((screen["rows"], screen["cols"]), (30, 100))
        self.assertIn("JOINED_MARKER", screen["text"])

        second.tool_ok("zmux_terminate", target="shared")
        self.assertEqual(self.daemon_state()[1], [])
        self.wait_until_fails(lambda: os.kill(shell_pid, 0), ProcessLookupError)

    def test_rejected_lines_do_not_desynchronize_the_stream(self) -> None:
        host = self.start_host("--no-spawn")
        # The tail of the oversized line looks like a request but must not be answered as one.
        oversized = b"x" * (1024 * 1024) + b'{"jsonrpc":"2.0","id":99,"method":"ping"}'
        for line, code in ((b'{"jsonrpc":', -32700), (oversized, -32600)):
            reply = host.exchange(line)
            self.assertEqual((reply["id"], reply["error"]["code"]), (None, code))
        self.assertEqual(host.request("ping", {})["result"], {})
        self.assertEqual(host.close(), (0, b""))
