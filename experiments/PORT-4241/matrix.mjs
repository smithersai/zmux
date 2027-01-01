// Install every arm with every package manager, then run the MCP task with the
// release host unreachable (offline) and reachable (online).
//   node matrix.mjs --release DIR --packages DIR
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { install, managers, mcpTask, run, scratch } from "./harness.mjs";
import { startRegistry } from "./registry.mjs";

const { values } = parseArgs({ options: { release: { type: "string" }, packages: { type: "string" } } });
const guard = path.join(scratch("g"), "guard.cjs");
// Safety cap: stop a launcher that keeps starting itself.
fs.writeFileSync(guard, `if (/zmux/.test(process.argv[1] || "")) {
  const depth = Number(process.env.Z_DEPTH || 0) + 1; process.env.Z_DEPTH = String(depth);
  if (depth > 8) { console.error("SELF-RECURSION depth " + depth); process.exit(99); } }\n`);

for (const manager of Object.keys(managers())) {
  for (const arm of ["original", "node", "native"]) {
    const registry = await startRegistry({ packages: path.join(values.packages, arm), releaseDir: values.release });
    const app = await install({ manager, registry: registry.origin, version: "0.5.0" });
    const row = { manager, arm, install: app.result.code, installBytes: registry.log.reduce((n, r) => n + r.bytes, 0) };
    if (app.result.code !== 0) row.error = (app.result.stderr + app.result.stdout).slice(-300);
    for (const [label, url] of [["offline", "http://127.0.0.1:9"], ["online", `${registry.origin}/release`]]) {
      const before = registry.log.length;
      const bin = path.join(app.cwd, "node_modules/.bin");
      const env = { ...app.env, ZMUX_RELEASE_BASE_URL: url, NODE_OPTIONS: `--require=${guard}`, PATH: `${bin}:${app.env.PATH}` };
      const task = await mcpTask(app.argv, { cwd: app.cwd, env });
      row[label] = task.ok ? "ok" : `FAIL ${task.code}: ${task.stderr.trim().split("\n").pop().slice(0, 110)}`;
      row[`${label}Bytes`] = registry.log.slice(before).reduce((n, r) => n + r.bytes, 0);
    }
    console.log(JSON.stringify(row));
    await registry.close();
  }
}
