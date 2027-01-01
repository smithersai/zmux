import { describe, expect, test } from "bun:test";
import xterm from "@xterm/headless";

import {
  applyUpdate, diffScreen, parseScreen, plainText, rowRuns, updateToAnsi, type Screen, type ScreenSource,
} from "../src/screen.ts";

// Small seeded generator: failures reproduce from the seed in the test name.
function random(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

function source(rows: string[], extra: Partial<ScreenSource> = {}, prefix = ""): ScreenSource {
  return {
    rows: rows.length, cols: 20, cursor: { row: 0, col: 0, visible: true }, altScreen: false, title: "",
    ansiRestore: `\x1b[0m\x1b[?25l${prefix}\x1b[2J\x1b[H${rows.join("\r\n")}\x1b[?7h\x1b[1;1H\x1b[?25h`,
    ...extra,
  };
}

const blank = (rows = 6, cols = 20): Screen => ({
  rows, cols, lines: Array<string>(rows).fill(""), cursor: [0, 0, 1], modes: "", alt: false, title: "",
});

describe("parseScreen", () => {
  test("a style that spans rows is repeated on each row", () => {
    const s = parseScreen(source(["\x1b[1;31mred", "still\x1b[0m off"]));
    expect(s.lines).toEqual(["\x1b[0;1;31mred\x1b[0m", "\x1b[0;1;31mstill\x1b[0m off"]);
  });

  test("scrollback rows are dropped but their style carries forward", () => {
    const s = parseScreen({ ...source(["\x1b[32mold", "a", "b"]), rows: 2 });
    expect(s.lines).toEqual(["\x1b[0;32ma\x1b[0m", "\x1b[0;32mb\x1b[0m"]);
  });

  test("256 and RGB colours, attribute removal, and titles", () => {
    const s = parseScreen(source(
      ["\x1b[38;5;200;48;2;1;2;3mx\x1b[1;4my\x1b[22;39mz\x1b[0m"], { title: "t" },
      "\x1b]2;t\x1b\\\x1b]7;file://h/w\x1b\\\x1b[?1h\x1b[?1004l\x1b[?2004h"));
    expect(plainText(s.lines[0]!)).toBe("xyz");
    expect(rowRuns(s.lines[0]!)).toEqual([
      { attrs: 0, fg: "38;5;200", bg: "48;2;1;2;3", text: "x" },
      { attrs: 9, fg: "38;5;200", bg: "48;2;1;2;3", text: "y" },
      { attrs: 8, fg: "", bg: "48;2;1;2;3", text: "z" },
    ]);
    expect(s.modes).toBe("?1h?2004h");
  });

  test("a snapshot with too few rows is an error, not a short screen", () => {
    expect(() => parseScreen({ ...source(["a"]), rows: 3 })).toThrow("expected 3");
  });
});

describe("diff and apply", () => {
  test("a scrolling log sends only the new row", () => {
    const a = { ...blank(), lines: ["1", "2", "3", "4", "5", "6"] };
    const b = { ...blank(), lines: ["2", "3", "4", "5", "6", "7"] };
    const u = diffScreen("p", a, b, 1, 2)!;
    expect(u.k).toBe(1);
    expect(u.r).toEqual([[5, "7"]]);
  });

  test("an identical screen sends nothing", () => {
    expect(diffScreen("p", blank(), blank(), 1, 2)).toBeNull();
  });

  test("an update on the wrong base is refused (negative control)", () => {
    const next = { ...blank(), lines: ["x", "", "", "", "", ""] };
    const u = diffScreen("p", blank(), next, 4, 5)!;
    expect(() => applyUpdate(blank(), 3, u)).toThrow("expects revision 4");
    expect(() => applyUpdate(null, 0, u)).toThrow("have none");
    expect(applyUpdate(blank(), 4, u)).toEqual(next);
  });

  for (const seed of [1, 2, 3, 4]) {
    test(`random edits, scrolls and resizes converge, also on xterm.js (seed ${seed})`, async () => {
      const rnd = random(seed);
      let rows = 6;
      let truth = blank(rows);
      let mine: Screen | null = null;
      let version = 0;
      const term = new xterm.Terminal({ rows, cols: 20, allowProposedApi: true });
      for (let step = 0; step < 300; step += 1) {
        let lines = truth.lines.slice();
        const roll = rnd(10);
        if (roll === 0) {
          rows = 3 + rnd(8);
          lines = Array.from({ length: rows }, (_, i) => lines[i] ?? "");
        } else if (roll < 5) {
          const k = 1 + rnd(rows - 1);
          lines = [...lines.slice(k), ...Array.from({ length: k }, () => `new ${rnd(1e6)}`)];
        } else {
          lines[rnd(rows)] = rnd(3) === 0 ? "" : `\x1b[0;3${rnd(8)}mc${rnd(99)}\x1b[0m wide \u4f60`;
        }
        const next: Screen = {
          ...blank(rows), lines, cursor: [rnd(rows), rnd(20), rnd(2) as 0 | 1],
          alt: rnd(20) === 0 ? !truth.alt : truth.alt, modes: rnd(2) ? "?1h" : "",
        };
        const u = diffScreen("p", mine, next, version, version + 1);
        truth = next;
        if (!u) continue;
        const wire = JSON.parse(JSON.stringify(u));
        const prev: Screen | null = mine;
        mine = applyUpdate(prev, version, wire);
        version = u.v;
        expect(mine).toEqual(next);
        if (u.n) term.resize(20, u.n[0]);
        await new Promise<void>((r) => term.write(updateToAnsi(prev, mine!, wire), r));
        const b = term.buffer.active;
        const shown = Array.from({ length: rows }, (_, i) => b.getLine(b.baseY + i)!.translateToString(true));
        expect(shown).toEqual(next.lines.map(plainText));
        expect([b.cursorY, b.cursorX]).toEqual([next.cursor[0], next.cursor[1]]);
      }
    });
  }
});
