"""`Watch` against a real zmuxd. Set ZMUXD_BIN, or put zmuxd on PATH."""

import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))
from zmux import ZmuxClient, ZmuxConnectionError, ZmuxTimeoutError  # noqa: E402
from zmux_watch import Exited, Lost, Match, Watch  # noqa: E402
from zmux_watch.engine import build  # noqa: E402

FILL = "yes 0123456789abcdefghijklmnopqrstuvwxyz | head -c"


@unittest.skipUnless(os.environ.get("ZMUXD_BIN") or shutil.which("zmuxd"), "needs zmuxd")
class LiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        cls.library = build(Path(cls.directory.name) / "engine.so")

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.path = f"{self.home.name}/s"
        self.client = ZmuxClient.connect(self.path, spawn_daemon=True)
        self.addCleanup(self.home.cleanup)
        self.addCleanup(self.stop)

    def stop(self):
        if not self.client.is_closed:
            self.client.shutdown()
            self.client.close()

    def pane(self, name, script):
        """Create a pane that runs `script` after go()."""
        self.client.create_session(name, command=f"stty -echo; read x; {script}")

    def go(self, *names):
        for name in names:
            self.client.send(name, "", enter=True)

    def settle(self, name):
        self.client.wait_pane(name, exit=True, timeout_ms=30000)

    def each(self):
        return [(self.library, "native"), (None, "python")]

    def test_matches_coloured_text_and_exit(self):
        for library, name in self.each():
            self.pane(name, r"printf 'Tests: \033[32m5 passed\033[0m\n'; exit 3")
            with Watch([name], ["Tests: 5 passed", "FAILED"], socket_path=self.path, library=library) as watch:
                self.go(name)
                events = watch.events(timeout=10)
                match, exited = next(events), next(events)
                self.assertIsInstance(match, Match)
                self.assertEqual((match.pattern, match.line), ("Tests: 5 passed", "Tests: 5 passed"))
                self.assertEqual(exited, Exited(name, 3, None))
                self.assertEqual(watch.verdict(name, "Tests: 5 passed").answer, "seen")
                self.assertEqual(watch.verdict(name, "FAILED").answer, "absent")

    def test_finds_text_printed_before_the_watch(self):
        for library, name in self.each():
            self.pane(name, f"echo EARLY; {FILL} 3000000; exit")
            self.go(name)
            self.settle(name)
            with Watch([name], ["EARLY", "NEVER"], socket_path=self.path, library=library) as watch:
                self.assertEqual(next(watch.events(timeout=10)).pattern, "EARLY")
                self.assertEqual(watch.verdict(name, "NEVER").answer, "absent")

    def test_flood_is_followed_live_and_released_on_the_next_burst(self):
        script = f"{FILL} 60000000; echo FIRST; sleep 2.5; echo SECOND; sleep 30"
        for library, name in self.each():
            self.pane(name, script)
            with Watch([name], ["FIRST", "SECOND"], socket_path=self.path, library=library) as watch:
                self.go(name)
                self.assertEqual(next(watch.events(timeout=20)).pattern, "FIRST")
                self.assertTrue(watch._states[0].live)
                self.assertEqual(next(watch.events(timeout=20)).pattern, "SECOND")
                self.assertFalse(watch._states[0].live)

    def test_an_idle_watch_holds_one_connection(self):
        for library, name in self.each():
            self.pane(name, "sleep 30")
            with Watch([name], ["X"], socket_path=self.path, library=library):
                time.sleep(3)
                self.assertEqual(self.client.ping().connections, 2)

    def test_since_now_ignores_old_output(self):
        for library, name in self.each():
            self.pane(name, "echo OLD; read x; echo NEW; sleep 30")
            self.go(name)
            self.client.wait_pane(name, pattern="OLD", timeout_ms=5000)
            with Watch([name], ["OLD", "NEW"], socket_path=self.path, since="now", library=library) as watch:
                self.go(name)
                self.assertEqual([e.pattern for e in watch.events(timeout=1)], ["NEW"])

    def test_output_zmuxd_discarded_is_unknown_not_absent(self):
        for library, name in self.each():
            self.client.create_session(name, command=f"echo GONE; {FILL} 2000000; exit", scrollback_bytes=100000)
            self.settle(name)
            with Watch([name], ["GONE"], socket_path=self.path, library=library) as watch:
                self.assertIsInstance(next(watch.events(timeout=10)), Lost)
                verdict = watch.verdict(name, "GONE")
                self.assertEqual((verdict.answer, verdict.lost[0].start), ("unknown", 0))

    def test_respawn_clears_old_answers(self):
        for library, name in self.each():
            self.client.create_session(name, command=f"test -e {self.home.name}/{name} && exit; "
                                                     f"touch {self.home.name}/{name}; echo FIRST; exit")
            self.settle(name)
            with Watch([name], ["FIRST"], socket_path=self.path, library=library) as watch:
                self.assertEqual(watch.verdict(name, "FIRST").answer, "seen")
                self.client.respawn_pane(name)
                self.settle(name)
                self.assertEqual(watch.verdict(name, "FIRST").answer, "absent")

    def test_a_removed_pane_does_not_end_the_watch(self):
        for library, name in self.each():
            self.pane(name, "sleep 30")
            with Watch([name], ["X"], socket_path=self.path, library=library) as watch:
                self.client.terminate_session(name)
                self.assertTrue(all(isinstance(e, (Exited, Lost)) for e in watch.events(timeout=1)))

    def test_a_dead_daemon_raises(self):
        self.pane("a", "sleep 30")
        self.pane("b", "sleep 30")
        native = Watch(["a"], ["X"], socket_path=self.path, library=self.library)
        python = Watch(["b"], ["X"], socket_path=self.path)
        self.stop()
        for watch in (native, python):
            with watch, self.assertRaises(ZmuxConnectionError):
                list(watch.events(timeout=10))

    def test_watching_does_not_resize_or_stay_attached(self):
        for library, name in self.each():
            self.client.create_session(name, command=f"{FILL} 600000; sleep 30", rows=40, cols=120)
            with Watch([name], ["X"], socket_path=self.path, library=library) as watch:
                self.client.wait_pane(name, idle_ms=300, timeout_ms=10000)
                self.assertEqual(watch.verdict(name, "X").answer, "absent")
                screen = self.client.screen(name)
                self.assertEqual((screen.rows, screen.cols, self.client.list_clients()), (40, 120, []))

    def test_busy_caller_misses_nothing_where_wait_for_does(self):
        script = f"{FILL} 2000000; echo MIDDLE; {FILL} 2000000; exit"
        self.pane("old", script)
        with self.client.attach("old") as attached:
            self.go("old")
            time.sleep(1)  # the caller is busy: a model call, a compile, a request
            try:
                found = attached.wait_for(pattern="MIDDLE", timeout=3).matched
            except ZmuxTimeoutError:
                found = False
            self.assertFalse(found, "baseline no longer loses output: revisit the README decision")
        for library, name in self.each():
            self.pane(name, script)
            with Watch([name], ["MIDDLE", "NEVER"], socket_path=self.path, library=library) as watch:
                self.go(name)
                time.sleep(1)
                self.assertEqual(watch.verdict(name, "MIDDLE").answer, "seen")
                self.assertEqual(watch.verdict(name, "NEVER").answer, "absent")


if __name__ == "__main__":
    unittest.main()
