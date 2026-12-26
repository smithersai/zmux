"""Both engines against a byte-at-a-time reference, on a fake daemon socket."""

import base64
import json
import os
import random
import re
import socket
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))
from zmux_watch.engine import EOF, FRAME, GAP, MATCH, NativeEngine, PaneSpec, PythonEngine, build  # noqa: E402

DIRECTORY = tempfile.TemporaryDirectory()
LIBRARY = os.environ.get("ZMUX_WATCH_LIB") or build(Path(DIRECTORY.name) / "engine.so")
PATTERNS = [b"READY", b"EADY: ok", b"a", b"\xe2\x9c\x93 pass", b"ab\nab", b"aab"]
ENGINES = {
    "native": lambda patterns, panes: NativeEngine(LIBRARY, patterns, panes),
    "python": PythonEngine,
}


def frame(pane, offset, data, generation=0):
    params = {"pane_id": pane, "data_base64": base64.b64encode(data).decode(), "offset": offset, "generation": generation}
    return json.dumps({"jsonrpc": "2.0", "method": "pane_output", "params": params}, separators=(",", ":")).encode() + b"\n"


def run(name, wire, panes=(PaneSpec("p", 0),), patterns=PATTERNS, cut=None):
    """Send `wire`, close the socket, and return every event up to EOF."""
    ours, theirs = socket.socketpair()
    engine = ENGINES[name](patterns, panes)
    events = []
    try:
        engine.start(ours)
        for i in range(0, len(wire), cut or len(wire) or 1):
            theirs.sendall(wire[i : i + (cut or len(wire))])
        theirs.close()
        while (event := engine.next(5)) and event.kind != EOF:
            events.append(event)
        assert event is not None, "no EOF"
        return events, engine.position(0)[:2]
    finally:
        engine.close()


def reference(data, patterns=PATTERNS):
    """First matches computed the slow, obvious way for well-formed escapes."""
    visible, ends, i = bytearray(), [], 0
    escape = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]+[0-~]|[=>78cDEHMNOZ])")
    while i < len(data):
        if m := escape.match(data, i):
            i = m.end()
            continue
        i += 1
        if data[i - 1] >= 0x20 and data[i - 1] != 0x7F or data[i - 1] in b"\n\t":
            visible.append(data[i - 1])
            ends.append(i)
    found = [(ends[at + len(p) - 1], n) for n, p in enumerate(patterns) if (at := visible.find(p)) >= 0]
    return sorted(found)


class EngineTest(unittest.TestCase):
    def matches(self, events):
        return [(e.end, e.pattern) for e in events if e.kind == MATCH]

    def test_random_streams_agree_with_the_reference(self):
        pieces = [b"READY", b": ok", b"a", b"b", b"\n", b"\r", b"\x1b[32m", b"\x1b[0m", b"\x1b[?25l", b"\x1b]0;READY\x07",
                  b"\x1b]8;;http://a/\x1b\\", b"\x1b(B", b"\x1b7", "✓ pass".encode(), b"READ", b"Y", b"\x08", b"xyz" * 9]
        rng = random.Random(4243)
        for _ in range(400):
            data = b"".join(rng.choices(pieces, k=rng.randrange(1, 30)))
            wire, at = b"", 0
            while at < len(data):
                size = rng.choice([1, 2, 5, 40])
                wire += frame("p", at, data[at : at + size])
                at += size
            cut = rng.choice([7, 100, None])
            runs = [run(name, wire, cut=cut) for name in ENGINES]
            self.assertEqual(runs[0], runs[1])
            self.assertEqual(self.matches(runs[0][0]), reference(data), data)

    def test_engines_agree_on_malformed_escapes(self):
        rng = random.Random(7)
        for _ in range(1500):
            data = bytes(rng.choices(b"\x1b\x1b\x1b[]P(\\\x07ma0;b \n\xe2", k=rng.randrange(1, 40)))
            wire, at = b"", 0
            while at < len(data):
                size = rng.randrange(1, 9)
                wire += frame("p", at, data[at : at + size])
                at += size
            self.assertEqual(run("native", wire, patterns=[b"a", b"b0", b"m"]), run("python", wire, patterns=[b"a", b"b0", b"m"]), data)

    def test_match_reports_line_and_offset(self):
        for name in ENGINES:
            events, _ = run(name, frame("p", 0, b"one\r\n\x1b[1mbuild READY\x1b[0m\r\n"), patterns=[b"READY"])
            self.assertEqual([(e.end, e.data) for e in events], [(20, b"build READY")])

    def test_overlapping_and_foreign_frames_are_ignored(self):
        wire = frame("p", 0, b"REA") + frame("other", 0, b"READY") + frame("p", 1, b"EADY") + frame("p", 0, b"READY")
        for name in ENGINES:
            events, position = run(name, wire, patterns=[b"READY"])
            self.assertEqual((self.matches(events), position), ([(5, 0)], (0, 5)))

    def test_a_skipped_offset_is_a_gap_not_a_match(self):
        wire = frame("p", 0, b"REA") + frame("p", 9, b"DY") + frame("p", 11, b"READY")
        for name in ENGINES:
            events, position = run(name, wire, patterns=[b"READY"])
            self.assertEqual([(e.kind, e.start, e.end) for e in events], [(GAP, 3, 11)])
            self.assertEqual(position, (0, 3))

    def test_repair_closes_a_gap_and_reports_what_is_still_missing(self):
        for name in ENGINES:
            engine = ENGINES[name]([b"READY"], [PaneSpec("p", 0)])
            try:
                engine.repair(0, 0, 0, b"REA")
                engine.expect(0, 0, 12)
                self.assertEqual(engine.next(1)[:5], (GAP, 0, -1, 3, 12))
                engine.repair(0, 0, 3, b"DY")
                self.assertEqual([engine.next(1).kind for _ in range(2)], [MATCH, GAP])
                engine.repair(0, 0, 0, b"READY1234567")
                self.assertEqual((engine.position(0)[:2], engine.next(0)), ((0, 12), None))
            finally:
                engine.close()

    def test_lost_output_does_not_join_its_neighbours(self):
        for name in ENGINES:
            engine = ENGINES[name]([b"READY"], [PaneSpec("p", 0)])
            try:
                engine.repair(0, 0, 0, b"REA")
                engine.repair(0, 0, 100, b"DY", lost=True)
                self.assertEqual((engine.position(0)[:2], engine.next(0)), ((0, 102), None))
            finally:
                engine.close()

    def test_respawn_starts_over(self):
        wire = frame("p", 0, b"READY REA") + frame("p", 0, b"DY READY", 1) + frame("p", 9, b"DY")
        for name in ENGINES:
            events, position = run(name, wire, patterns=[b"READY"])
            self.assertEqual([(e.generation, e.end) for e in events], [(0, 5), (1, 8)])
            self.assertEqual(position, (1, 8))

    def test_other_frames_are_passed_through(self):
        reply = b'{"jsonrpc":"2.0","id":1,"result":{"ok":true,"panes":["a\\"b"]}}\n'
        for name in ENGINES:
            events, _ = run(name, reply + frame("p", 0, b"READY"), patterns=[b"READY"])
            self.assertEqual([e.kind for e in events], [FRAME, MATCH])
            self.assertEqual(json.loads(events[0].data), json.loads(reply))


if __name__ == "__main__":
    unittest.main()
