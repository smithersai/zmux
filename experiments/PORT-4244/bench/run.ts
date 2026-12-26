/**
 * Side-by-side benchmark. Usage, from this directory:
 *   ZMUXD=/path/to/zmuxd bun bench/run.ts [--runs 3] [--only regex] [--json out.json]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZmuxBridge } from "../../../sdk/ts/src/bridge.ts";
import { ZmuxClient } from "../../../sdk/ts/src/client.ts";
import { ScreenGateway } from "../src/gateway.ts";
import { Link } from "./link.ts";
import { candidate, improved, today, type Fleet } from "./viewers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const argOf = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1]!;
};
const RUNS = Number(argOf("--runs", "3"));
const ONLY = new RegExp(argOf("--only", ""));
const JSON_OUT = argOf("--json", "");
const ZMUXD = process.env.ZMUXD ?? path.resolve(here, "../../../zig-out/bin/zmuxd");
const NODE = process.env.NODE_BIN ?? "node";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const median = (xs: number[]) => quantile(xs, 0.5);

interface Scenario {
  name: string;
  mbps: number;
  rttMs: number;
  panes: number;
  work: string[];
  seconds?: number;
  /** Press Ctrl-C after this many seconds instead of letting the program finish. */
  interruptAt?: number;
  stall?: { at: number; ms: number };
  echo?: number;
}

const scenarios: Scenario[] = [
  { name: "quiet-echo, 100 Mbps 2 ms (control)", mbps: 100, rttMs: 2, panes: 1, work: ["echo"], echo: 40 },
  { name: "quiet-echo, 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["echo"], echo: 25 },
  { name: "tui 20 fps, 100 Mbps 2 ms (control)", mbps: 100, rttMs: 2, panes: 1, work: ["tui", "4", "20"], seconds: 4 },
  { name: "tui 20 fps, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["tui", "6", "20"], seconds: 6 },
  { name: "build log 20k lines/s, 10 Mbps 60 ms", mbps: 10, rttMs: 60, panes: 1, work: ["log", "6", "20000"], seconds: 6 },
  { name: "build log 5k lines/s, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["log", "6", "5000"], seconds: 6 },
  { name: "Ctrl-C into 5k lines/s, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["log", "0", "5000"], interruptAt: 4 },
  { name: "tui 20 fps, slow 1 Mbps 120 ms, 3 s outage", mbps: 1, rttMs: 120, panes: 1, work: ["tui", "6", "20"], seconds: 6, stall: { at: 1.5, ms: 3000 } },
  { name: "wall of 32 TUIs 10 fps, 5 Mbps 80 ms", mbps: 5, rttMs: 80, panes: 32, work: ["tui", "6", "10"], seconds: 6 },
  { name: "digest log 2k lines/s, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["digest", "6", "2000"], seconds: 6 },
  { name: "digest log 8k lines/s, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["digest", "6", "8000"], seconds: 6 },
  { name: "Ctrl-C into digest log 2k lines/s, slow 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 1, work: ["digest", "0", "2000"], interruptAt: 4 },
  { name: "wall of 32 digest logs 100 lines/s, 1 Mbps 120 ms", mbps: 1, rttMs: 120, panes: 32, work: ["digest", "6", "100"], seconds: 6 },
];

const designs = ["today", "improved", "candidate"] as const;
type Design = (typeof designs)[number];

interface Result {
  staleP50?: number; staleP95?: number; settleMs?: number; wrongRows?: number;
  ctrlCMs?: number; echoP50?: number; echoP95?: number;
  linkKB: number; cpuMs: number; notes: Record<string, number>;
}

/** Later than this counts as never. */
const CUTOFF_MS = 20_000;
const newest = (rows: string[]) => {
  let best = 0;
  for (const m of rows.join("\n").matchAll(/@@(\d{13})@@/g)) best = Math.max(best, Number(m[1]));
  return best;
};

async function runOne(s: Scenario, design: Design, socketPath: string): Promise<Result> {
  const admin = await ZmuxClient.connect({ socketPath });
  const link = new Link(s.mbps * 1e6, s.rttMs / 2);
  const command = `exec ${NODE} ${path.join(here, "workload.mjs")} ${s.work.join(" ")}`;
  const panes: string[] = [];
  for (let i = 0; i < s.panes; i += 1) {
    const h = await admin.createSession({ rows: 24, cols: 80, command } as never);
    panes.push((h as { paneId: string }).paneId);
  }
  const bridge = new ZmuxBridge({
    socketPath, port: 0,
    ...(design === "improved" ? { maxClientBackpressureBytes: 32 * 1024 } : {}),
  });
  const gateway = design === "candidate" ? await ScreenGateway.open({ socketPath }) : null;
  const cpu0 = process.cpuUsage();
  const fleet: Fleet = design === "today" ? today(bridge, link, panes)
    : design === "improved" ? improved(bridge, link, panes)
    : candidate(gateway!, link, panes);
  const started = Date.now();
  const result: Result = { linkKB: 0, cpuMs: 0, notes: {} };
  const view = fleet.views[0]!;
  const visible = async (needle: string, from: number, all = false) => {
    const views = all ? fleet.views : [view];
    while (Date.now() - from < CUTOFF_MS) {
      if (views.every((v) => v.rows().some((r) => r.includes(needle)))) return Date.now() - from;
      await sleep(4);
    }
    return Infinity;
  };

  if (s.echo) {
    await visible("ready", started);
    const times: number[] = [];
    for (let i = 0; i < s.echo; i += 1) {
      const expect = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, i + 1);
      const t0 = performance.now();
      view.type(expect.at(-1)!);
      while (!view.rows().some((r) => r.startsWith(expect))) await sleep(1);
      times.push(performance.now() - t0);
      await sleep(60);
    }
    result.echoP50 = median(times);
    result.echoP95 = quantile(times, 0.95);
  } else {
    const stale: number[] = [];
    const until = started + (s.interruptAt ?? s.seconds!) * 1000 - 300;
    if (s.stall) setTimeout(() => link.stall(s.stall!.ms), s.stall.at * 1000);
    await sleep(1000);
    while (Date.now() < until) {
      for (const v of fleet.views) {
        const t = newest(v.rows());
        stale.push(Date.now() - (t || started));
      }
      await sleep(50);
    }
    result.staleP50 = median(stale);
    result.staleP95 = quantile(stale, 0.95);
    if (s.interruptAt) {
      view.type("\x03");
      result.ctrlCMs = await visible("STOPPED", Date.now());
    } else {
      // Settle time counts from the stamp the program printed as it finished.
      await visible("FINISHED", Date.now(), true);
      const line = view.rows().find((r) => r.includes("FINISHED")) ?? "";
      result.settleMs = line ? Date.now() - newest([line]) : Infinity;
    }
    await sleep(Math.max(500, s.rttMs * 4));
    result.wrongRows = 0;
    for (const [i, pane] of panes.entries()) {
      const truth = await admin.screen({ paneId: pane } as never);
      const seen = fleet.views[i]!.rows();
      truth.lines.forEach((l, r) => { if (l.trimEnd() !== (seen[r] ?? "").trimEnd()) result.wrongRows! += 1; });
    }
  }
  const cpu = process.cpuUsage(cpu0);
  result.cpuMs = (cpu.user + cpu.system) / 1000;
  result.linkKB = link.carried / 1024;
  result.notes = fleet.notes();
  fleet.close();
  await gateway?.close();
  await bridge.close();
  for (const pane of panes) await admin.terminateSession(pane).catch(() => {});
  admin.close();
  return result;
}

const dir = fs.mkdtempSync(path.join(process.env.BENCH_TMP ?? os.tmpdir(), "zs-"));
const socketPath = path.join(dir, "s");
const daemon = spawn(ZMUXD, ["--socket", socketPath], { stdio: "ignore" });
process.on("exit", () => daemon.kill());
process.on("uncaughtException", (e) => { console.error(e); process.exit(1); });
for (let i = 0; i < 100 && !fs.existsSync(socketPath); i += 1) await sleep(50);

const fmt = (x: number | undefined) =>
  x === undefined ? "-" : x === Infinity ? "never" : x >= 100 ? x.toFixed(0) : x.toFixed(1);
const report: unknown[] = [];
for (const s of scenarios.filter((x) => ONLY.test(x.name))) {
  console.log(`\n${s.name}  (${RUNS} runs, median)`);
  console.log("design     stale p50  stale p95     settle     ctrl-c   echo p50   echo p95  wrong rows    link KB     cpu ms  notes");
  // Interleave designs so background noise lands on all of them.
  const results = new Map<Design, Result[]>(designs.map((d) => [d, []]));
  for (let run = 0; run < RUNS; run += 1) {
    for (const d of designs) results.get(d)!.push(await runOne(s, d, socketPath));
  }
  for (const d of designs) {
    const rs = results.get(d)!;
    const m = (k: keyof Result) => (rs[0]![k] === undefined ? undefined : median(rs.map((r) => r[k] as number)));
    const cells = [m("staleP50"), m("staleP95"), m("settleMs"), m("ctrlCMs"), m("echoP50"), m("echoP95"), m("wrongRows"), m("linkKB"), m("cpuMs")];
    const worst = Math.max(...rs.map((r) => r.wrongRows ?? 0));
    console.log(d.padEnd(10) + cells.map((c, i) => fmt(c).padStart(i === 6 ? 12 : 11)).join("").slice(1), "", JSON.stringify(rs[0]!.notes), `worst wrong rows ${worst}`);
    report.push({ scenario: s.name, design: d, runs: rs });
  }
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(report, null, 1));
}
daemon.kill();
process.exit(0);
