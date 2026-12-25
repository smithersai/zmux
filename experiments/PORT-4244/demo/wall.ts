/** DOM renderer: real text rows, so find-in-page, selection and screen readers work. */
import { SyncClient } from "../src/client.ts";
import { rowRuns, type Run, type Screen, type Update } from "../src/screen.ts";

const token = location.hash.slice(1);
const status = document.getElementById("status")!;
const wall = document.getElementById("wall")!;
const tiles = new Map<string, { section: HTMLElement; title: HTMLElement; rows: HTMLElement[]; pre: HTMLElement }>();

const BASE = ["#1b1f24", "#e5534b", "#57ab5a", "#c69026", "#539bf5", "#b083f0", "#39c5cf", "#adbac7",
  "#636e7b", "#ff938a", "#6bc46d", "#daaa3f", "#6cb6ff", "#dcbdfb", "#56d4dd", "#ffffff"];

function indexed(n: number): string {
  if (n < 16) return BASE[n]!;
  if (n >= 232) { const g = 8 + (n - 232) * 10; return `rgb(${g},${g},${g})`; }
  const level = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  const i = n - 16;
  return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`;
}

function colour(params: string): string {
  if (params === "") return "";
  const p = params.split(";").map(Number);
  if (p[1] === 5) return indexed(p[2]!);
  if (p[1] === 2) return `rgb(${p[2]},${p[3]},${p[4]})`;
  const n = p[0]! % 10;
  return BASE[p[0]! >= 90 ? n + 8 : n]!;
}

function span(run: Run): HTMLElement {
  const el = document.createElement("span");
  el.textContent = run.text;
  let fg = colour(run.fg), bg = colour(run.bg);
  if (run.attrs & 32) [fg, bg] = [bg || "#15181d", fg || "#d6d9de"];
  if (fg) el.style.color = fg;
  if (bg) el.style.backgroundColor = bg;
  if (run.attrs & 1) el.style.fontWeight = "700";
  if (run.attrs & 2) el.style.opacity = "0.65";
  if (run.attrs & 4) el.style.fontStyle = "italic";
  if (run.attrs & 64) el.style.visibility = "hidden";
  const line = [run.attrs & 8 ? "underline" : "", run.attrs & 128 ? "line-through" : ""].join(" ").trim();
  if (line) el.style.textDecoration = line;
  return el;
}

function paint(pane: string, next: Screen, _prev: Screen | null, u: Update): void {
  const tile = tiles.get(pane)!;
  if (u.b === 0) {
    tile.rows = next.lines.map(() => document.createElement("div"));
    tile.pre.replaceChildren(...tile.rows);
  }
  if (u.k) {
    for (const row of tile.rows.splice(0, u.k)) {
      row.replaceChildren();
      tile.pre.append(row);
      tile.rows.push(row);
    }
  }
  for (const [i, line] of u.r ?? []) tile.rows[i]!.replaceChildren(...rowRuns(line).map(span));
  tile.pre.querySelector(".cursor")?.classList.remove("cursor");
  if (next.cursor[2]) tile.rows[next.cursor[0]]!.classList.add("cursor");
  tile.title.textContent = next.title || pane;
}

const KEYS: Record<string, string> = {
  Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b", Delete: "\x1b[3~",
  Home: "\x1b[H", End: "\x1b[F", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
};
const ARROWS: Record<string, string> = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D" };

function keyBytes(e: KeyboardEvent, modes: string): string | null {
  if (e.metaKey) return null;
  if (e.key in ARROWS) return (modes.includes("?1h") ? "\x1bO" : "\x1b[") + ARROWS[e.key];
  if (e.key in KEYS) return KEYS[e.key]!;
  if (e.key.length !== 1) return null;
  if (e.ctrlKey) return /^[a-z@[\\\]^_]$/i.test(e.key) ? String.fromCharCode(e.key.toUpperCase().charCodeAt(0) & 31) : null;
  return e.altKey ? `\x1b${e.key}` : e.key;
}

const response = await fetch("/panes", { headers: { Authorization: `Bearer ${token}` } });
const panes = ((await response.json()) as Array<{ id: string }>).map((p) => p.id);
const ws = new WebSocket(`ws://${location.host}/`, ["zmux-screen-v0", `zmux-token.${token}`]);
ws.binaryType = "arraybuffer";
const client = new SyncClient({
  send: (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(m); },
  onUpdate: paint,
  onExit: (pane) => tiles.get(pane)?.section.remove(),
  onError: (e) => { status.textContent = `stopped: ${e.message}`; ws.close(); },
});

for (const pane of panes) {
  const section = document.createElement("section");
  const title = document.createElement("h2");
  const pre = document.createElement("pre");
  section.tabIndex = 0;
  section.setAttribute("aria-label", `Terminal ${pane}`);
  section.append(title, pre);
  section.addEventListener("focus", () => client.watch(panes, pane));
  section.addEventListener("keydown", (e) => {
    const bytes = keyBytes(e, client.screens.get(pane)?.modes ?? "");
    if (bytes === null) return;
    e.preventDefault();
    client.input(pane, bytes);
  });
  section.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") ?? "";
    client.input(pane, client.screens.get(pane)?.modes.includes("?2004h") ? `\x1b[200~${text}\x1b[201~` : text);
  });
  wall.append(section);
  tiles.set(pane, { section, title, rows: [], pre });
}
ws.onmessage = (e) => client.receive(new Uint8Array(e.data as ArrayBuffer));
ws.onopen = () => { status.textContent = `${panes.length} panes on one connection`; client.watch(panes); };
ws.onclose = () => { status.textContent += " (disconnected)"; };
