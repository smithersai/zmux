// Terminal programs used by the benchmark. Every line or frame carries `@@<epoch ms>@@`,
// so a viewer's staleness is readable straight off its screen.
import crypto from "node:crypto";

const [kind, arg = "0", rate = "0"] = process.argv.slice(2);
const seconds = Number(arg);
const out = (s) => process.stdout.write(s);
const stamp = () => `@@${Date.now()}@@`;
let n = 0;
let stopped = false;
const finish = (why) => {
  if (stopped) return;
  stopped = true;
  clearInterval(timer);
  // The last lines are fixed, so every viewer has a known final screen to reach.
  out(`\x1b[0m\r\n${why} after ${n} ${stamp()}\r\n`);
  setInterval(() => {}, 1 << 30); // Keep the pane alive for comparison.
};
process.on("SIGINT", () => finish("STOPPED"));
if (seconds > 0) setTimeout(() => finish("FINISHED"), seconds * 1000);

const words = "compile link test cache fetch resolve bundle emit check lint pass warn retry worker shard".split(" ");
const pick = (i) => words[(i * 2654435761 >>> 7) % words.length];
let timer;
if (kind === "log") {
  // Build log at `rate` lines per second, in 10 ms bursts.
  const per = Math.max(1, Math.round(Number(rate) / 100));
  timer = setInterval(() => {
    if (process.stdout.writableLength > 65536) return;
    let s = "";
    for (let i = 0; i < per; i++, n++) {
      s += `\x1b[2m${stamp()}\x1b[0m \x1b[3${1 + (n % 6)}m${pick(n)}\x1b[0m src/${pick(n * 7)}/${pick(n * 13)}-${n}.ts ${(n * 7919 % 997)}ms\r\n`;
    }
    out(s);
  }, 10);
} else if (kind === "digest") {
  // Lines dominated by hashes, as in image pulls and lockfile installs. Barely compressible.
  const per = Math.max(1, Math.round(Number(rate) / 20));
  timer = setInterval(() => {
    if (process.stdout.writableLength > 65536) return;
    let s = "";
    for (let i = 0; i < per; i++, n++) s += `${stamp()} sha256:${crypto.randomBytes(24).toString("hex")}\r\n`;
    out(s);
  }, 50);
} else if (kind === "tui") {
  // Agent-style full-screen repaint at `rate` frames per second.
  out("\x1b[?1049h\x1b[?25l");
  timer = setInterval(() => {
    if (process.stdout.writableLength > 65536) return;
    let s = "\x1b[H";
    const spin = "|/-\\"[n % 4];
    for (let r = 0; r < 23; r++) {
      const busy = (n + r) % 5 === 0;
      s += `\x1b[${r + 1};1H\x1b[48;5;${234 + (r % 3)}m\x1b[38;5;${busy ? 214 : 250}m ${busy ? spin : "*"} ${pick(r * 31)} task-${r} ${"#".repeat(busy ? (n + r) % 40 : r)}\x1b[K`;
    }
    s += `\x1b[0m\x1b[24;1H\x1b[7m frame ${n++} ${stamp()} \x1b[0m\x1b[K`;
    out(s);
  }, 1000 / Number(rate));
} else {
  // Echo: raw keystroke round trip, no output of its own.
  process.stdin.setRawMode?.(true);
  process.stdin.on("data", (d) => { out(d); });
  out(`ready ${stamp()}\r\n`);
}
