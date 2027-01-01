// Three-way comparison on identical input. Prints one JSON document.
//   node bench.mjs --release DIR [--runs 60]
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { buildPackages } from "./build-packages.mjs";
import { install, isolatedEnv, mcpTask, run, scratch, treePssKiB } from "./harness.mjs";
import { startRegistry } from "./registry.mjs";

const { values } = parseArgs({ options: { release: { type: "string" }, runs: { type: "string", default: "60" } } });
const runs = Number(values.runs);
const pick = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
const stats = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { median: +pick(sorted, 0.5).toFixed(2), p95: +pick(sorted, 0.95).toFixed(2), n: sorted.length };
};
const arms = {};
for (const arm of ["original", "node", "native"]) {
  const packages = scratch("k");
  buildPackages({ releaseDir: values.release, outDir: packages, arm });
  const registry = await startRegistry({ packages, releaseDir: values.release });
  const app = await install({ manager: "npm", registry: registry.origin, version: "0.5.0" });
  app.env.ZMUX_RELEASE_BASE_URL = `${registry.origin}/release`;
  arms[arm] = { registry, app, argv: app.argv, env: app.env };
}
const report = { host: { cpus: (await import("node:os")).cpus().length, node: process.version }, arms: {} };

// Bytes for one developer: install plus first successful run.
// Fleet: eight agents start at once from an empty launcher cache.
for (const [name, a] of Object.entries(arms)) {
  const first = await run(a.argv[0], ["--version"], { env: a.env });
  const bytes = a.registry.log.reduce((n, r) => n + r.bytes, 0);
  const before = a.registry.log.length;
  const env = { ...a.env, ZMUX_CACHE_DIR: scratch("c") };
  const start = performance.now();
  const fleet = await Promise.all(Array.from({ length: 8 }, () => run(a.argv[0], ["--version"], { env })));
  report.arms[name] = {
    firstRunOk: first.stdout === "zmux 0.5.0\n",
    installPlusFirstRunBytes: bytes,
    fleet8ColdMs: +(performance.now() - start).toFixed(1),
    fleet8ColdBytes: a.registry.log.slice(before).reduce((n, r) => n + r.bytes, 0),
    fleet8Ok: fleet.filter((r) => r.stdout === "zmux 0.5.0\n").length,
  };
}

// Reference: the same native binary with no launcher at all.
const nativeBin = path.join(arms.native.app.cwd, "node_modules/@smithers/zmux-cli-linux-x64/v0.5.0/zmux");
arms.direct = { argv: [nativeBin], env: isolatedEnv(scratch("d")) };
report.arms.direct = {};

// Interleaved so that load from other processes hits every arm alike.
const startup = Object.fromEntries(Object.keys(arms).map((name) => [name, []]));
const mcp = Object.fromEntries(Object.keys(arms).map((name) => [name, []]));
for (let i = -3; i < runs; i++) {
  for (const [name, a] of Object.entries(arms)) {
    const start = performance.now();
    const out = spawnSync(a.argv[0], ["--version"], { env: a.env, encoding: "utf8" });
    const ms = performance.now() - start;
    if (out.stdout !== "zmux 0.5.0\n") throw new Error(`${name}: ${out.stderr}`);
    if (i >= 0) startup[name].push(ms);
  }
}
const init = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "b", version: "1" } } })}\n`;
const openMcp = (a, socket) => new Promise((resolve, reject) => {
  const start = performance.now();
  const child = spawn(a.argv[0], ["--socket", socket, "mcp"], { env: a.env, stdio: ["pipe", "pipe", "ignore"] });
  child.on("error", reject);
  child.stdout.once("data", () => resolve({ child, ms: performance.now() - start }));
  child.stdin.write(init);
});
for (let i = -2; i < runs / 2; i++) {
  for (const [name, a] of Object.entries(arms)) {
    const { child, ms } = await openMcp(a, path.join(scratch("s"), "s.sock"));
    if (i >= 0) mcp[name].push(ms);
    child.stdin.end();
    await new Promise((resolve) => child.once("close", resolve));
  }
}
for (const [name, a] of Object.entries(arms)) {
  const { child } = await openMcp(a, path.join(scratch("s"), "s.sock"));
  await sleep(500);
  const idle = treePssKiB(child.pid);
  child.stdin.end();
  await new Promise((resolve) => child.once("close", resolve));
  const task = await mcpTask(a.argv, { cwd: scratch("w"), env: a.env });
  Object.assign(report.arms[name], {
    startupMs: stats(startup[name]), mcpFirstReplyMs: stats(mcp[name]), idleMcpProcesses: idle.processes, idleMcpPssKiB: idle.kib, taskOk: task.ok,
  });
}
console.log(JSON.stringify(report, null, 2));
for (const a of Object.values(arms)) await a.registry?.close();
