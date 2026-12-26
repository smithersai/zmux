/**
 * Screen state, diffs and rendering helpers for PORT-4244.
 *
 * zmuxd already owns the authoritative VT grid, so nothing here emulates a
 * terminal. A row is a self-contained string of SGR sequences and text, taken
 * from the daemon's canonical `ansiRestore` output. Rows are the diff unit.
 * This module has no Node or browser dependencies.
 */

export type Cursor = [row: number, col: number, visible: 0 | 1];

export interface Screen {
  rows: number;
  cols: number;
  lines: string[];
  cursor: Cursor;
  /** Input-relevant DEC private modes, for example "?1h?2004h" (sorted, set modes only). */
  modes: string;
  alt: boolean;
  title: string;
}

/** One pane update. Absent fields are unchanged since the previous update. */
export interface Update {
  /** Pane id. */
  p: string;
  /** Pane revision this update applies to; 0 means "replace everything". */
  b: number;
  /** Pane revision after applying. */
  v: number;
  /** New size, present on full updates. */
  n?: [rows: number, cols: number];
  /** Lines the previous screen scrolled up before `r` is applied. */
  k?: number;
  r?: Array<[row: number, line: string]>;
  c?: Cursor;
  m?: string;
  a?: boolean;
  t?: string;
  /** Pane is gone. */
  x?: boolean;
}

export interface ScreenSource {
  rows: number;
  cols: number;
  cursor: { row: number; col: number; visible: boolean };
  altScreen: boolean;
  title: string;
  ansiRestore?: string;
}

const BOLD = 1, DIM = 2, ITALIC = 4, UNDERLINE = 8, BLINK = 16, INVERSE = 32, HIDDEN = 64, STRIKE = 128;
const ATTR_ON: Record<number, number> = {
  1: BOLD, 2: DIM, 3: ITALIC, 4: UNDERLINE, 5: BLINK, 7: INVERSE, 8: HIDDEN, 9: STRIKE,
};
const ATTR_OFF: Record<number, number> = {
  22: BOLD | DIM, 23: ITALIC, 24: UNDERLINE, 25: BLINK, 27: INVERSE, 28: HIDDEN, 29: STRIKE,
};
const ATTR_CODES = Object.keys(ATTR_ON).map(Number);

export interface Style {
  attrs: number;
  /** SGR parameters selecting the colour, or "" for the default. */
  fg: string;
  bg: string;
}

export function applySgr(style: Style, params: string): Style {
  let { attrs, fg, bg } = style;
  const p = params === "" ? [0] : params.split(";").map(Number);
  for (let i = 0; i < p.length; i += 1) {
    const code = p[i]!;
    if (code === 0) { attrs = 0; fg = ""; bg = ""; }
    else if (code in ATTR_ON) attrs |= ATTR_ON[code]!;
    else if (code in ATTR_OFF) attrs &= ~ATTR_OFF[code]!;
    else if (code === 39) fg = "";
    else if (code === 49) bg = "";
    else if (code === 38 || code === 48) {
      const n = p[i + 1] === 2 ? 5 : 3;
      const colour = p.slice(i, i + n).join(";");
      if (code === 38) fg = colour; else bg = colour;
      i += n - 1;
    }
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = String(code);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) bg = String(code);
  }
  return { attrs, fg, bg };
}

function sgr(style: Style): string {
  let out = "0";
  for (const code of ATTR_CODES) if (style.attrs & ATTR_ON[code]!) out += `;${code}`;
  if (style.fg) out += `;${style.fg}`;
  if (style.bg) out += `;${style.bg}`;
  return out;
}

const PLAIN: Style = { attrs: 0, fg: "", bg: "" };
const isPlain = (s: Style) => s.attrs === 0 && s.fg === "" && s.bg === "";
// Title and cwd restore strings, then any CSI. The daemon emits no other escapes.
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI = /\x1b\[([?>]?)([0-9;]*)([A-Za-z])/g;
// Modes that change what the client must send. Paint and sync modes stay server side.
const FORWARDED_MODES = new Set(["1", "1000", "1002", "1003", "1004", "1006", "2004"]);

/** Convert a `session.screen {includeAnsiRestore:true}` result into rows that each stand alone. */
export function parseScreen(src: ScreenSource): Screen {
  if (typeof src.ansiRestore !== "string") throw new Error("session.screen returned no ansiRestore");
  const all = src.ansiRestore.replace(OSC, "").split("\r\n");
  if (all.length < src.rows) throw new Error(`ansiRestore has ${all.length} lines, expected ${src.rows}`);
  const modes = new Set<string>();
  const first = all.length - src.rows; // Leading lines are scrollback; they only carry style forward.
  const lines: string[] = [];
  let style = PLAIN;

  for (let i = 0; i < all.length; i += 1) {
    const raw = all[i]!;
    let out = "";
    let emitted = PLAIN;
    let last = 0;
    const text = (chunk: string) => {
      if (chunk === "" || i < first) return;
      if (emitted.attrs !== style.attrs || emitted.fg !== style.fg || emitted.bg !== style.bg) {
        out += isPlain(style) ? "\x1b[0m" : `\x1b[${sgr(style)}m`;
        emitted = style;
      }
      out += chunk;
    };
    CSI.lastIndex = 0;
    for (let m = CSI.exec(raw); m; m = CSI.exec(raw)) {
      text(raw.slice(last, m.index));
      last = CSI.lastIndex;
      if (m[1] === "" && m[3] === "m") style = applySgr(style, m[2]!);
      else if (m[1] === "?" && FORWARDED_MODES.has(m[2]!)) {
        if (m[3] === "h") modes.add(m[2]!); else modes.delete(m[2]!);
      }
    }
    text(raw.slice(last));
    if (!isPlain(emitted)) out += "\x1b[0m";
    if (i >= first) lines.push(out);
  }

  return {
    rows: src.rows,
    cols: src.cols,
    lines,
    cursor: [src.cursor.row, src.cursor.col, src.cursor.visible ? 1 : 0],
    modes: [...modes].sort().map((m) => `?${m}h`).join(""),
    alt: src.altScreen,
    title: src.title,
  };
}

/** Best upward scroll that turns `prev` into `next`, or 0 when scrolling saves nothing. */
function findScroll(prev: string[], next: string[]): number {
  const n = next.length;
  const score = (k: number) => {
    let hits = 0;
    for (let i = 0; i + k < n; i += 1) if (next[i] !== "" && next[i] === prev[i + k]) hits += 1;
    return hits;
  };
  let best = 0;
  let bestHits = score(0) + 1; // A scroll must save at least two rows.
  for (let k = 1; k < n; k += 1) {
    if (n - k <= bestHits) break;
    const hits = score(k);
    if (hits > bestHits) { best = k; bestHits = hits; }
  }
  return best;
}

/** Smallest row update from `prev` to `next`, or null when nothing visible changed. */
export function diffScreen(
  pane: string, prev: Screen | null, next: Screen, base: number, version: number,
): Update | null {
  const full = !prev || prev.rows !== next.rows || prev.cols !== next.cols;
  if (full) {
    const r = next.lines.flatMap((line, i): Array<[number, string]> => (line === "" ? [] : [[i, line]]));
    return {
      p: pane, b: 0, v: version, n: [next.rows, next.cols], r,
      c: next.cursor, m: next.modes, a: next.alt, t: next.title,
    };
  }
  const u: Update = { p: pane, b: base, v: version };
  let changed = false;
  const k = findScroll(prev.lines, next.lines);
  if (k > 0) { u.k = k; changed = true; }
  const r: Array<[number, string]> = [];
  for (let i = 0; i < next.rows; i += 1) {
    const before = i + k < next.rows ? prev.lines[i + k]! : "";
    if (before !== next.lines[i]) r.push([i, next.lines[i]!]);
  }
  if (r.length > 0) { u.r = r; changed = true; }
  if (next.cursor.some((x, i) => x !== prev.cursor[i])) { u.c = next.cursor; changed = true; }
  if (next.modes !== prev.modes) { u.m = next.modes; changed = true; }
  if (next.alt !== prev.alt) { u.a = next.alt; changed = true; }
  if (next.title !== prev.title) { u.t = next.title; changed = true; }
  return changed ? u : null;
}

/** Apply an update. Throws rather than showing a screen built on the wrong base. */
export function applyUpdate(prev: Screen | null, prevVersion: number, u: Update): Screen {
  if (u.b === 0) {
    if (!u.n) throw new Error(`full update for ${u.p} has no size`);
    prev = {
      rows: u.n[0], cols: u.n[1], lines: new Array<string>(u.n[0]).fill(""),
      cursor: [0, 0, 1], modes: "", alt: false, title: "",
    };
  } else if (!prev || prevVersion !== u.b) {
    throw new Error(`update for ${u.p} expects revision ${u.b}, have ${prev ? prevVersion : "none"}`);
  }
  const lines = u.k
    ? [...prev.lines.slice(u.k), ...new Array<string>(u.k).fill("")]
    : prev.lines.slice();
  for (const [i, line] of u.r ?? []) {
    if (!(i >= 0 && i < prev.rows)) throw new Error(`row ${i} is outside ${prev.rows} rows`);
    lines[i] = line;
  }
  return {
    ...prev, lines,
    cursor: u.c ?? prev.cursor, modes: u.m ?? prev.modes, alt: u.a ?? prev.alt, title: u.t ?? prev.title,
  };
}

/** Escape sequence that paints `u` on an xterm.js-compatible terminal showing `prev`. */
export function updateToAnsi(prev: Screen | null, next: Screen, u: Update): string {
  // Synchronized update, no autowrap: a row can never spill or tear.
  let out = "\x1b[?2026h\x1b[?25l\x1b[?7l";
  if (u.a !== undefined && u.a !== (prev?.alt ?? false)) out += u.a ? "\x1b[?1049h" : "\x1b[?1049l";
  const repaint = u.b === 0 || u.a !== undefined;
  if (repaint) out += "\x1b[0m\x1b[2J";
  // LF at the bottom row scrolls old rows into xterm's own scrollback.
  else if (u.k) out += `\x1b[0m\x1b[${next.rows};1H${"\n".repeat(u.k)}`;
  const rows = repaint ? next.lines.map((l, i): [number, string] => [i, l]) : (u.r ?? []);
  for (const [i, line] of rows) out += `\x1b[${i + 1};1H\x1b[0m\x1b[2K${line}`;
  if (u.m !== undefined) {
    const old = u.b === 0 ? "" : (prev?.modes ?? "");
    out += old.replace(/\?(\d+)h/g, "\x1b[?$1l") + u.m.replace(/\?(\d+)h/g, "\x1b[?$1h");
  }
  out += `\x1b[${next.cursor[0] + 1};${next.cursor[1] + 1}H\x1b[?7h`;
  return `${out}${next.cursor[2] ? "\x1b[?25h" : ""}\x1b[?2026l`;
}

export interface Run extends Style { text: string }

/** Split a row into styled runs for a DOM renderer. */
export function rowRuns(line: string): Run[] {
  const runs: Run[] = [];
  let style = PLAIN;
  let last = 0;
  const push = (text: string) => { if (text) runs.push({ ...style, text }); };
  CSI.lastIndex = 0;
  for (let m = CSI.exec(line); m; m = CSI.exec(line)) {
    push(line.slice(last, m.index));
    last = CSI.lastIndex;
    style = applySgr(style, m[2]!);
  }
  push(line.slice(last));
  return runs;
}

export function plainText(line: string): string {
  return line.replace(CSI, "");
}
