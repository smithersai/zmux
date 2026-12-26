"""End-to-end `zmux ssh` recovery: real CLI, real `zmuxd`, and a killable stand-in for `ssh`.

The stand-in honors the `-L local:remote` UNIX-socket forward and nothing else, so the CLI's
own tunnel supervision, retry, and resume logic runs unmodified. Panes run `cat` on a raw
terminal, which makes the exact bytes a user must see known in advance.
"""

from __future__ import annotations

import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import threading
import time
import unittest
from collections.abc import Callable

from zmux import ZmuxClient

if __package__:
    from .test_live_daemon import LiveDaemonBase
else:
    from test_live_daemon import LiveDaemonBase

RAW_CAT = "stty raw -echo; printf 'ready\\n'; exec cat"
WAIT_SECONDS = 15.0

# Appends {pid, argv} to `launches`, then forwards until killed. While the
# file `down` exists the host is unreachable and it exits 255, as ssh does.
FAKE_SSH = """#!{python}
import json, os, pathlib, signal, socket, sys, threading, time
root = pathlib.Path({root!r})
with open(root / "launches", "a") as log:
    log.write(json.dumps(dict(pid=os.getpid(), argv=sys.argv[1:])) + "\\n")
if (root / "down").exists():
    sys.exit(255)
local, remote = sys.argv[sys.argv.index("-L") + 1].split(":")

def stop(*_):
    try:
        os.unlink(local)
    except FileNotFoundError:
        pass
    os._exit(255)

def pump(src, dst):
    try:
        while data := src.recv(65536):
            dst.sendall(data)
    except OSError:
        pass
    for sock in (src, dst):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

def serve():
    while True:
        near, _ = listener.accept()
        far = socket.socket(socket.AF_UNIX)
        far.connect(remote)
        for pair in ((near, far), (far, near)):
            threading.Thread(target=pump, args=pair, daemon=True).start()

signal.signal(signal.SIGTERM, stop)
listener = socket.socket(socket.AF_UNIX)
listener.bind(local)
listener.listen()
threading.Thread(target=serve, daemon=True).start()
parent = os.getppid()
while os.getppid() == parent:
    time.sleep(0.05)
stop()
"""


class SshReconnectTests(LiveDaemonBase):
    def setUp(self) -> None:
        super().setUp()
        self.root = pathlib.Path(self.tmp_dir)
        self.zmux_bin = pathlib.Path(self.zmuxd_bin).with_name("zmux")
        self.assertTrue(self.zmux_bin.is_file(), f"{self.zmux_bin} missing; run `zig build` first")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        fd = os.open(bin_dir / "ssh", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
        with os.fdopen(fd, "w") as script:
            script.write(FAKE_SSH.format(python=sys.executable, root=str(self.root)))
        self.stdout = bytearray()
        self.stderr = bytearray()
        self.stop_cli: Callable[[], None] = lambda: None
        self.start_daemon()
        self.daemon = ZmuxClient.connect(self.socket_path, timeout=5.0)
        self.addCleanup(self.daemon.close)

    def tearDown(self) -> None:
        self.stop_cli()
        super().tearDown()

    def attach_over_ssh(self, session: str) -> subprocess.Popen[bytes]:
        """Run `zmux ssh` with an open stdin and collect everything it prints."""
        proc = subprocess.Popen(
            [str(self.zmux_bin), "ssh", "dev@box", session, "--remote-socket", self.socket_path],
            env={**os.environ, "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ.get('PATH', '')}"},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        def collect(stream, into: bytearray) -> None:
            while chunk := stream.read1(65536):
                into.extend(chunk)

        readers = [
            threading.Thread(target=collect, args=(proc.stdout, self.stdout), daemon=True),
            threading.Thread(target=collect, args=(proc.stderr, self.stderr), daemon=True),
        ]
        for reader in readers:
            reader.start()

        def stop() -> None:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3.0)
            for reader in readers:
                reader.join(timeout=3.0)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                stream.close()
            # A signalled CLI leaves its private socket directory behind.
            for launch in self.launches():
                local = launch["argv"][launch["argv"].index("-L") + 1].split(":")[0]
                shutil.rmtree(os.path.dirname(local), ignore_errors=True)

        self.stop_cli = stop
        return proc

    def wait_until(self, what: str, ready: Callable[[], bool]) -> None:
        deadline = time.monotonic() + WAIT_SECONDS
        while not ready():
            if time.monotonic() >= deadline:
                self.fail(f"timed out waiting for {what}; stdout={bytes(self.stdout)!r} stderr={bytes(self.stderr)!r}")
            time.sleep(0.02)

    def launches(self) -> list[dict]:
        log = self.root / "launches"
        lines = log.read_text().splitlines(keepends=True) if log.exists() else []
        return [json.loads(line) for line in lines if line.endswith("\n")]

    def create_pane(self, name: str) -> str:
        pane_id = self.daemon.create_session(name, shell="/bin/sh", command=RAW_CAT).pane_id
        self.wait_until("pane to start", lambda: "ready" in self.daemon.capture_session(name).text)
        return pane_id

    def print_in_pane(self, pane_id: str, text: str) -> None:
        """Make the pane print `text`, and wait until the daemon has recorded it."""
        self.daemon.send(pane_id, text)
        self.wait_until("pane output", lambda: text.strip() in self.daemon.capture_session(pane_id).text)

    def drop_network(self) -> None:
        """Kill the live tunnel and keep the host unreachable for at least one retry."""
        before = self.launches()
        (self.root / "down").touch()
        os.kill(before[-1]["pid"], signal.SIGKILL)
        self.wait_until("a failed reconnect", lambda: len(self.launches()) > len(before))

    def restore_network(self) -> None:
        (self.root / "down").unlink()

    def expect_stdout(self, expected: str) -> None:
        self.wait_until("expected output", lambda: len(self.stdout) >= len(expected))
        self.assertEqual(self.stdout.decode(), expected)

    def test_piped_attach_waits_for_quiet_after_the_last_output(self) -> None:
        pane = self.create_pane("stream")
        proc = self.attach_over_ssh("stream")
        self.expect_stdout("ready\n")
        proc.stdin.write(b"start\n")
        proc.stdin.close()
        expected = "ready\nstart\n"
        self.expect_stdout(expected)
        # Stay active past the two-second grace period without any two-second gap.
        for chunk in ("first\n", "second\n", "last\n"):
            time.sleep(0.8)
            self.print_in_pane(pane, chunk)
            expected += chunk
        self.assertEqual(proc.wait(timeout=WAIT_SECONDS), 0, bytes(self.stderr))
        self.assertEqual(self.stdout.decode(), expected)

    def test_outage_output_is_shown_exactly_once_and_typing_works_again(self) -> None:
        pane_id = self.create_pane("work")
        proc = self.attach_over_ssh("work")
        self.expect_stdout("ready\n")
        self.print_in_pane(pane_id, "before\n")
        self.expect_stdout("ready\nbefore\n")

        self.drop_network()
        self.print_in_pane(pane_id, "during\n")
        # Another client may rename the session while this one is offline.
        self.daemon.rename_session("work", "renamed")
        self.restore_network()
        self.expect_stdout("ready\nbefore\nduring\n")

        proc.stdin.write(b"typed\n")
        proc.stdin.flush()
        self.expect_stdout("ready\nbefore\nduring\ntyped\n")

        self.daemon.terminate_session("renamed")
        self.assertEqual(proc.wait(timeout=WAIT_SECONDS), 0, bytes(self.stderr))
        self.expect_stdout("ready\nbefore\nduring\ntyped\n")
        for launch in self.launches():
            self.assertEqual(launch["argv"][-2:], ["--", "dev@box"])
            with self.assertRaises(ProcessLookupError, msg="ssh tunnel outlived zmux"):
                os.kill(launch["pid"], 0)

    def test_respawn_during_outage_replays_the_new_process_from_its_start(self) -> None:
        pane_id = self.create_pane("work")
        self.attach_over_ssh("work")
        self.expect_stdout("ready\n")
        self.print_in_pane(pane_id, "old process\n")
        self.expect_stdout("ready\nold process\n")

        self.drop_network()
        self.daemon.respawn_pane(pane_id, kill=True)
        self.wait_until("respawned pane", lambda: self.daemon.capture_session(pane_id).text == "ready\n")
        # Longer than everything the old process printed, so the old offset
        # is also a valid, but wrong, position in the new stream.
        fresh = "new process: " + "x" * 64 + "\n"
        self.print_in_pane(pane_id, fresh)
        self.restore_network()
        self.expect_stdout("ready\nold process\n" + "ready\n" + fresh)

    def test_session_ended_during_outage_is_not_silently_recreated(self) -> None:
        self.create_pane("work")
        self.attach_over_ssh("work")
        self.expect_stdout("ready\n")

        self.drop_network()
        self.daemon.terminate_session("work")
        self.restore_network()
        # `not_found` is the daemon's own answer, so a retry really got through.
        self.wait_until(
            "the reattach to be answered",
            lambda: b"not_found" in self.stderr or bool(self.daemon.list_sessions()),
        )
        self.assertEqual(self.daemon.list_sessions(), [])
        self.expect_stdout("ready\n")


if __name__ == "__main__":
    unittest.main()
