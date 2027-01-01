"""Behaviour tests against the original zmuxd. Run: ZMUX_BIN=... KEEP_BIN=... python3 -m unittest -v test_keep"""

import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from harness import HERE, KEEP, Daemon, alive, until

JOB = f"{sys.executable} {HERE / 'jobs.py'}"


def expected(lines):
    return b"".join(b"line %08d %s\r\n" % (i, b"x" * (i % 60)) for i in range(lines))


class KeepTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="k", dir=os.environ.get("KEEP_TMP"))
        self.d = Daemon(self.tmp)
        self.addCleanup(self.d.stop)

    def settle(self, name, size):
        until(lambda: int(self.d.kept().get(name, {"bytes": -1})["bytes"]) >= size)

    def test_control_plain_pane_dies_with_daemon(self):
        self.d.new("plain", "exec sleep 600")
        rows = self.d.zmux("ls").stdout.splitlines()[1]
        pid = int(rows.split()[3])
        self.assertTrue(alive(pid))
        os.kill(self.d.pid(), 9)
        until(lambda: not alive(pid))
        self.assertIn("no sessions", self.d.zmux("ls").stdout)

    def test_read_request_that_kills_daemon_spares_kept_pane(self):
        self.d.new("plain", "seq 100; exec sleep 600")
        self.d.new("kept", "seq 100; exec sleep 600", kept=True)
        self.settle("kept", 292)
        self.d.zmux("wait", "plain", "--pattern", "100")
        daemon, job = self.d.pid(), int(self.d.kept()["kept"]["pid"])
        self.d.zmux("screen", "plain", "--format", "cells", "--scrollback", "20", check=False)
        time.sleep(0.5)
        if alive(daemon):
            self.skipTest("this daemon no longer panics on scrollback cells")
        until(lambda: self.d.kept()["kept"]["state"] == "detached")
        self.assertTrue(alive(job))
        self.assertIn("restored 1, failed 0", self.d.restore())
        self.assertIn("100", until(lambda: self.d.zmux("screen", "kept").stdout.strip()))

    def test_no_byte_lost_and_exit_code_kept_across_crashes(self):
        self.d.new("job", f"{JOB} count 3000 0.001 7", kept=True)
        for _ in range(3):
            time.sleep(0.4)
            self.d.crash()
            self.d.restore()
        until(lambda: self.d.kept().get("job", {"state": "exited"})["state"] == "exited" or None)
        # Collection removes the ring, so compare what the daemon itself received.
        rpc = self.d.rpc()
        waited = rpc.call("pane.wait", paneId=self.d.pane("job"), exit=True, timeoutMs=20000)
        got = rpc.call("session.capture", sessionId=self.d.pane("job"), lines=100000, format="raw")
        rpc.close()
        self.assertEqual(waited["exitCode"], 7)
        self.assertEqual(base64.b64decode(got["textBase64"]).rstrip(), expected(3000).rstrip())

    def test_exit_while_daemon_is_down_is_reported_later(self):
        self.d.new("job", f"{JOB} count 50 0.01 9", kept=True)
        self.settle("job", 1)
        self.d.crash()
        until(lambda: self.d.kept()["job"]["state"] == "exited")
        self.assertEqual(self.d.keep("log", "job").stdout, expected(50))
        self.d.restore()
        rpc = self.d.rpc()
        self.assertEqual(rpc.call("pane.wait", paneId=self.d.pane("job"), exit=True, timeoutMs=9000)["exitCode"], 9)
        rpc.close()
        until(lambda: "job" not in self.d.kept())

    def compare_screens(self, frames, alt, ring, resize=None, **env):
        """The restored screen must equal the same workload in a pane that never crashed."""
        self.d.new("kept", f"exec {JOB} tui {frames} {alt}", kept=True, ring=ring, **env)
        from jobs import tui_bytes
        size = len(tui_bytes(frames, alt))
        self.settle("kept", size)
        if resize:
            rpc = self.d.rpc()
            rpc.call("session.resize", sessionId=self.d.pane("kept"), rows=resize[0], cols=resize[1])
            rpc.close()
            until(lambda: self.d.kept()["kept"]["size"] == "%dx%d" % resize)
        self.d.crash()
        self.d.restore()
        self.d.new("ref", f"exec {JOB} tui {frames} {alt}")
        self.d.zmux("wait", "ref", "--idle-ms", 500)
        if resize:
            rpc = self.d.rpc()
            rpc.call("session.resize", sessionId=self.d.pane("ref"), rows=resize[0], cols=resize[1])
            rpc.close()
        self.d.zmux("wait", "kept", "--idle-ms", 500)
        kept, ref = self.d.cells("kept"), self.d.cells("ref")
        return {k: (kept[k], ref[k]) for k in ("cells", "cursor", "altScreen", "modes", "title", "lines")
                if kept[k] != ref[k]}

    def test_screen_identical_when_history_fits(self):
        self.assertEqual(self.compare_screens(40, 1, None), {})

    def test_screen_identical_after_ring_wraps(self):
        self.assertEqual(self.compare_screens(400, 1, 65536), {})

    def test_primary_screen_identical_after_ring_wraps(self):
        self.assertEqual(self.compare_screens(400, 0, 65536), {})

    def test_screen_identical_after_resize(self):
        self.assertEqual(self.compare_screens(40, 1, None, resize=(30, 100)), {})

    def test_negative_control_missing_checkpoint_is_detected(self):
        """Without checkpoints a wrapped alternate screen must differ, or the comparison proves nothing."""
        diff = self.compare_screens(400, 1, 65536, ZMUX_KEEP_TEST_FOLD_CRASH="1")
        self.assertIn("altScreen", diff)
        self.assertIn(self.d.kept()["kept"]["state"], ("attached", "detached"))

    def test_shell_state_and_exec_survive(self):
        self.d.new("sh", "exec /bin/sh", kept=True)
        first = self.d.zmux("exec", "sh", "SECRET=41; cd /usr").returncode
        self.assertEqual(first, 0)
        self.d.crash()
        self.d.restore()
        out = json.loads(self.d.zmux("--json", "exec", "sh", "echo $((SECRET+1)) $PWD; (exit 5)", check=False).stdout)
        self.assertEqual(out["result"]["exitCode"], 5)
        self.assertIn("42 /usr", out["result"]["output"])

    def test_kill_ends_job_even_if_it_ignores_hangup(self):
        self.d.new("stubborn", "trap '' HUP TERM; while :; do sleep 1; done", kept=True)
        self.settle("stubborn", 0)
        time.sleep(0.3)
        pid = int(self.d.kept()["stubborn"]["pid"])
        self.d.zmux("kill", "stubborn")
        until(lambda: not alive(pid))
        until(lambda: "stubborn" not in self.d.kept(), 5)  # a killed pane must not come back
        self.assertIn("restored 0", self.d.restore())

    def test_interrupt_reaches_job(self):
        self.d.new("int", "trap 'echo got-int; exit 3' INT; echo ready; while :; do sleep 0.05; done", kept=True)
        self.d.zmux("wait", "int", "--pattern", "ready")
        self.d.zmux("signal", "int", "INT")
        self.d.zmux("wait", "int", "--pattern", "got-int", "--timeout-ms", 5000)

    def test_park_allows_planned_upgrade(self):
        self.d.new("a", "exec /bin/sh", kept=True)
        self.d.zmux("exec", "a", "X=7")
        old = self.d.pid()
        self.d.keep("park")
        until(lambda: self.d.kept()["a"]["state"] == "detached")
        self.d.zmux("shutdown")
        until(lambda: not alive(old))
        self.d.restore()
        self.assertNotEqual(self.d.pid(), old)
        self.assertIn("7", self.d.zmux("exec", "a", "echo $X").stdout)

    def test_watch_restores_without_help(self):
        self.d.new("a", "exec sleep 600", kept=True)
        w = subprocess.Popen([KEEP, "--dir", self.d.keep_dir, "restore", "--zmux", self.d.env["PATH"].split(":")[0] + "/zmux",
                              "--watch", f"{self.d.socket}.pid"], env=self.d.env, stdout=subprocess.DEVNULL)
        try:
            for _ in range(2):
                time.sleep(0.3)
                old = self.d.pid()
                os.kill(old, 9)
                until(lambda: not alive(old))
                until(lambda: self.d.kept()["a"]["state"] == "attached" and self.d.pid() != old)
        finally:
            w.kill()
            w.wait()

    def test_holder_crash_costs_one_pane(self):
        for n in "ab":
            self.d.new(n, "exec sleep 600", kept=True)
        until(lambda: [v["state"] for v in self.d.kept().values()] == ["attached"] * 2)
        job = int(self.d.kept()["a"]["pid"])
        holder = int(Path(f"/proc/{job}/stat").read_text().rsplit(")", 1)[1].split()[1])
        os.kill(holder, 9)
        until(lambda: self.d.kept()["a"]["state"] == "lost")
        self.assertEqual(self.d.kept()["b"]["state"], "attached")
        self.assertIn("restored 0, failed 0", self.d.restore())

    def test_scrollback_identical_after_ring_wraps(self):
        text = "seq 1 40000; exec sleep 600"
        self.d.new("kept", text, kept=True, ring=65536)
        self.settle("kept", 268894)
        self.d.crash()
        self.d.restore()
        self.d.new("ref", text)
        lines = []
        for name in ("kept", "ref"):
            self.d.zmux("wait", name, "--idle-ms", 500)
            rpc = self.d.rpc()
            lines.append(rpc.call("session.screen", paneId=self.d.pane(name), includeScrollback=3000)["lines"])
            rpc.close()
        self.assertGreater(len(lines[1]), 2000)
        self.assertEqual(lines[0], lines[1])

    def test_known_gap_signal_kill_stops_only_the_relay(self):
        """Differs from a plain pane. Closing it needs support inside zmuxd."""
        self.d.new("a", "exec sleep 600", kept=True)
        until(lambda: self.d.kept().get("a", {}).get("state") == "attached")
        job = int(self.d.kept()["a"]["pid"])
        self.d.zmux("signal", "a", "KILL")
        until(lambda: self.d.kept()["a"]["state"] == "detached")
        self.assertTrue(alive(job))

    def test_known_gap_foreground_changes_are_not_reported(self):
        """Differs from a plain pane, which is measured first as the control."""
        self.d.new("seed", "exec sleep 600")
        seen = {}
        for name in ("plain", "kept"):
            rpc = self.d.rpc()
            rpc.call("events.subscribe", panes=["*"])
            rpc.sock.settimeout(3)
            self.d.new(name, "exec bash -i", kept=name == "kept")
            time.sleep(0.7)
            self.d.zmux("send", name, "sleep 1", "--enter")
            seen[name] = []
            try:
                while True:
                    e = rpc.event()
                    if e.get("method") == "foreground_changed":
                        seen[name].append(e["params"]["comm"])
            except TimeoutError:
                rpc.close()
        self.assertIn("sleep", seen["plain"])
        self.assertEqual(seen["kept"], [])

    def test_restore_races_a_dying_daemon(self):
        """Restore starts the instant after SIGKILL, before the kernel has torn the daemon down."""
        self.d.new("a", "exec sleep 600", kept=True)
        until(lambda: self.d.kept().get("a", {}).get("state") == "attached")
        for _ in range(20):
            os.kill(self.d.pid(), 9)
            until(lambda: self.d.kept()["a"]["state"] == "detached", step=0.0005)
            self.assertIn("restored 1, failed 0", self.d.restore())
            until(lambda: self.d.kept()["a"]["state"] == "attached")

    def test_garbage_client_does_not_hurt_the_job(self):
        self.d.new("a", "exec /bin/sh", kept=True)
        self.d.zmux("exec", "a", "X=7")
        self.d.crash()
        for blob in (b"\xff" * 9000, b"I\xff\xff\xff\xff", b"R\x04\0\0\0\0\0\0\0", b"S\x04\0\0\0\xff\xff\xff\xff", b"I"):
            with socket.socket(socket.AF_UNIX) as s:
                s.connect(str(self.d.keep_dir / "a.sock"))
                try:
                    s.sendall(blob)
                except (BrokenPipeError, ConnectionResetError):
                    pass
        until(lambda: self.d.kept()["a"]["state"] == "detached")
        self.d.restore()
        self.assertIn("7", self.d.zmux("exec", "a", "echo $X").stdout)

    def test_bad_inputs_are_refused(self):
        for name in ("../x", ".hidden", "a b", "a;b", "x" * 65):
            self.assertEqual(self.d.keep("attach", name, check=False).returncode, 2, name)
        self.d.keep("list")
        (self.d.keep_dir / "fake.ring").write_bytes(b"ZKEEP01\0" + b"\xff" * 8192)
        self.assertNotIn("fake", self.d.kept())
        self.d.keep_dir.chmod(0o755)
        self.assertEqual(self.d.keep("list", check=False).returncode, 125)
        self.d.keep_dir.chmod(0o700)


if __name__ == "__main__":
    unittest.main()
