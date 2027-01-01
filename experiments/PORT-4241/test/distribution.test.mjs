// ZMUX_RELEASE_DIR=<dir with SHA256SUMS and zmux-*.tar.gz> [YARN4_JS=...] node --test test/distribution.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { buildPackages, executableTarget } from "../build-packages.mjs";
import { install, isolatedEnv, managers, mcpTask, run, scratch } from "../harness.mjs";
import { startRegistry } from "../registry.mjs";
import { readTarGz, writeTarGz } from "../tar.mjs";

const releaseDir = process.env.ZMUX_RELEASE_DIR;
if (!releaseDir) throw new Error("set ZMUX_RELEASE_DIR to a directory of zmux release assets");
const DEAD = "http://127.0.0.1:9";
const VERSION = "0.5.0";
const built = Object.fromEntries(["original", "native"].map((arm) => {
  const outDir = scratch("k");
  buildPackages({ releaseDir, outDir, arm });
  return [arm, outDir];
}));

async function withApp({ arm = "native", manager = "npm", args, mutate }, fn) {
  const registry = await startRegistry({ packages: built[arm], releaseDir });
  try {
    const app = await install({ manager, registry: registry.origin, version: VERSION, args });
    assert.equal(app.result.code, 0, app.result.stderr + app.result.stdout);
    mutate?.(app);
    return await fn({ ...app, registry, offline: { ...app.env, ZMUX_RELEASE_BASE_URL: DEAD } });
  } finally {
    await registry.close();
  }
}

/** Start `zmux events` and return the wrapper process and the native PID. */
async function startEvents(app) {
  const socket = path.join(scratch("s"), "s.sock");
  const child = spawn(app.argv[0], ["--socket", socket, "events"], { env: app.env, stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let pid;
  for (let i = 0; i < 100 && !pid; i++) {
    await sleep(50);
    pid = fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p)).find((p) => {
      try {
        const argv = fs.readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0");
        return argv.includes(socket) && argv.includes("events") && /\/zmux$/.test(fs.readlinkSync(`/proc/${p}/exe`));
      } catch { return false; }
    });
  }
  assert.ok(pid, "native zmux did not start");
  const stop = () => run(app.argv[0], ["--socket", socket, "shutdown"], { env: app.env });
  return { child, exited, pid: Number(pid), stop };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

for (const manager of Object.keys(managers())) {
  test(`${manager}: MCP task works with the release host unreachable`, () => withApp({ manager }, async (app) => {
    const bin = path.join(app.cwd, "node_modules/.bin");
    const env = { ...app.offline, PATH: `${bin}:${app.env.PATH}` };
    const task = await mcpTask(app.argv, { cwd: app.cwd, env });
    assert.ok(task.ok, task.stderr);
    assert.equal(task.tools, 9);
  }));
}

test("control: the current package cannot run offline after a successful install", () =>
  withApp({ arm: "original" }, async (app) => {
    const out = await run(app.argv[0], ["--version"], { env: app.offline });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /fetch failed/);
  }));

test("runs with neither node nor bun on PATH", () => withApp({}, async (app) => {
  const tools = scratch("t");
  for (const name of ["uname", "readlink"]) fs.symlinkSync(`/usr/bin/${name}`, path.join(tools, name));
  const out = await run(app.argv[0], ["--version"], { env: { ...app.offline, PATH: tools } });
  assert.equal(out.stdout, `zmux ${VERSION}\n`, out.stderr);
}));

test("control: the current package needs node on PATH", () => withApp({ arm: "original" }, async (app) => {
  const out = await run(app.argv[0], ["--version"], { env: { ...app.env, PATH: scratch("t") } });
  assert.notEqual(out.code, 0);
}));

test("running the entry point with node still works", () => withApp({}, async (app) => {
  const out = await run("node", [app.argv[0], "--version"], { env: app.offline });
  assert.equal(out.stdout, `zmux ${VERSION}\n`, out.stderr);
}));

test("installed binaries are byte-identical to the checksummed release", () => withApp({}, async (app) => {
  const target = executableTarget(fs.readFileSync(process.execPath));
  const release = readTarGz(fs.readFileSync(path.join(releaseDir, `zmux-${target}.tar.gz`)));
  for (const name of ["zmux", "zmuxd", "zmux-connect"]) {
    const file = path.join(app.cwd, `node_modules/@smithers/zmux-cli-${target}/v${VERSION}/${name}`);
    assert.ok(fs.readFileSync(file).equals(release.get(name)), name);
  }
}));

test("warm-cache npm ci restores a working CLI with the registry gone", () => withApp({}, async (app) => {
  await app.registry.close();
  const fresh = path.join(app.root, "fresh");
  fs.mkdirSync(fresh);
  for (const file of ["package.json", "package-lock.json", ".npmrc"]) {
    fs.copyFileSync(path.join(app.cwd, file), path.join(fresh, file));
  }
  const ci = await run("npm", ["ci", "--offline", "--no-audit", "--no-fund"], { cwd: fresh, env: app.offline });
  assert.equal(ci.code, 0, ci.stderr);
  const out = await run(path.join(fresh, "node_modules/.bin/zmux"), ["--version"], { env: app.offline });
  assert.equal(out.stdout, `zmux ${VERSION}\n`, out.stderr);
}));

test("a changed platform tarball is refused by the consumer's lockfile", () => withApp({}, async (app) => {
  for (const [name, data] of app.registry.tarballs) {
    if (name.includes("linux") || name.includes("macos")) {
      app.registry.tarballs.set(name, Buffer.concat([data, Buffer.from("x")]));
    }
  }
  const fresh = path.join(app.root, "fresh");
  fs.mkdirSync(fresh);
  for (const file of ["package.json", "package-lock.json", ".npmrc"]) {
    fs.copyFileSync(path.join(app.cwd, file), path.join(fresh, file));
  }
  const env = { ...app.offline, npm_config_cache: path.join(app.root, "npm2") };
  const ci = await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: fresh, env });
  assert.ok(app.registry.log.filter((e) => /tarball.*(linux|macos)/.test(e.url)).length > 1, "refetched");
  const scope = path.join(fresh, "node_modules/@smithers");
  // npm exits 0 for a refused optional package and may leave its last file.
  for (const name of fs.readdirSync(scope)) {
    assert.equal(fs.existsSync(path.join(scope, name, `v${VERSION}`, "zmux")), false, `npm ci exited ${ci.code}`);
  }
  const out = await run(path.join(fresh, "node_modules/.bin/zmux"), ["--version"], { env });
  assert.notEqual(out.code, 0, "a tampered binary must never run");
}));

test("SIGKILL and SIGTERM act on zmux itself", { skip: process.platform !== "linux" }, () =>
  withApp({}, async (app) => {
    for (const signal of ["SIGKILL", "SIGTERM"]) {
      const events = await startEvents(app);
      assert.equal(events.pid, events.child.pid, "launcher must become zmux");
      events.child.kill(signal);
      await events.exited;
      assert.equal(alive(events.pid), false);
      await events.stop();
    }
  }));

test("control: killing the current launcher orphans zmux", { skip: process.platform !== "linux" }, () =>
  withApp({ arm: "original" }, async (app) => {
    app.env.ZMUX_RELEASE_BASE_URL = `${app.registry.origin}/release`;
    const events = await startEvents(app);
    assert.notEqual(events.pid, events.child.pid);
    events.child.kill("SIGKILL");
    await events.exited;
    await sleep(500);
    assert.equal(alive(events.pid), true);
    process.kill(events.pid, "SIGKILL");
    await events.stop();
  }));

test("omitted optional packages fall back to the verified download", () =>
  withApp({ args: ["--omit=optional"] }, async (app) => {
    const dead = await run(app.argv[0], ["--version"], { env: app.offline });
    assert.equal(dead.code, 1);
    const live = { ...app.env, ZMUX_RELEASE_BASE_URL: `${app.registry.origin}/release` };
    const out = await run(app.argv[0], ["--version"], { env: live });
    assert.equal(out.stdout, `zmux ${VERSION}\n`, out.stderr);
    assert.ok(app.registry.log.some((entry) => entry.url === "/release/SHA256SUMS"));
  }));

test("pnpm exec does not re-enter the launcher on the fallback path", { skip: !managers().pnpm }, () =>
  withApp({ manager: "pnpm", args: ["--no-optional"] }, async (app) => {
    const env = { ...app.env, ZMUX_RELEASE_BASE_URL: `${app.registry.origin}/release` };
    const out = await run("pnpm", ["exec", "zmux", "--version"], { cwd: app.cwd, env, timeout: 15000 });
    assert.equal(out.timedOut, false);
    assert.match(out.stdout, /zmux 0\.5\.0/, out.stderr);
  }));

test("ZMUX_BIN and ZMUX_VERSION keep their meaning", () => withApp({}, async (app) => {
  const fake = path.join(app.root, "fake");
  fs.writeFileSync(fake, "#!/bin/sh\necho override\n", { mode: 0o755 });
  const override = await run(app.argv[0], [], { env: { ...app.offline, ZMUX_BIN: fake } });
  assert.equal(override.stdout, "override\n");
  const bad = await run(app.argv[0], [], { env: { ...app.offline, ZMUX_BIN: "/nope" } });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /ZMUX_BIN is not an executable file/);
  const same = await run(app.argv[0], ["--version"], { env: { ...app.offline, ZMUX_VERSION: `v${VERSION}` } });
  assert.equal(same.stdout, `zmux ${VERSION}\n`);
  const other = await run(app.argv[0], ["--version"], { env: { ...app.offline, ZMUX_VERSION: "0.4.0" } });
  assert.equal(other.code, 1, "another version must not silently run the bundled one");
}));

test("arguments, exit codes and odd paths survive every available shell", async () => {
  const root = path.join(scratch("q"), "a b'$c");
  const target = executableTarget(fs.readFileSync(process.execPath));
  const scope = path.join(root, "node_modules/@smithers");
  const native = path.join(scope, `zmux-cli-${target}/v${VERSION}`);
  const bin = path.join(scope, "zmux-cli/bin");
  fs.mkdirSync(native, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules/.bin"));
  fs.writeFileSync(path.join(native, "zmux"), "#!/bin/sh\nprintf '<%s>' \"$@\"\nexit 42\n", { mode: 0o755 });
  const source = fs.readFileSync(fileURLToPath(new URL("../src/zmux.mjs", import.meta.url)), "utf8");
  fs.writeFileSync(path.join(bin, "zmux.mjs"), source.replaceAll("@VERSION@", VERSION), { mode: 0o755 });
  const markers = ["package.json", "LICENSE"].map((name) => path.join(scope, `zmux-cli-${target}`, name));
  for (const marker of markers) fs.writeFileSync(marker, "{}");
  const link = path.join(root, "node_modules/.bin/zmux");
  fs.symlinkSync("../@smithers/zmux-cli/bin/zmux.mjs", link);
  const args = ["", "a b", "*", "$HOME", "line\nbreak", "--", "-n", "'\""];
  const expected = args.map((arg) => `<${arg}>`).join("");
  const env = isolatedEnv(scratch("e"));
  const shells = [["/bin/dash"], ["/bin/bash", "--posix"], ["/bin/busybox", "sh"]].filter(([sh]) => fs.existsSync(sh));
  for (const [cmd, ...pre] of [[link], ...shells.map((sh) => [...sh, link])]) {
    const out = await run(cmd, [...pre, ...args], { env });
    assert.deepEqual([out.stdout, out.code], [expected, 42], cmd);
  }
  const relative = await run("/bin/sh", ["zmux.mjs", "x"], { cwd: bin, env });
  assert.deepEqual([relative.stdout, relative.code], ["<x>", 42]);
  for (const marker of markers) {
    fs.renameSync(marker, `${marker}.gone`);
    const partial = await run(link, ["x"], { env: { ...env, PATH: "/usr/bin/nonexistent" } });
    assert.equal(partial.stdout, "", "an incomplete package must not be executed");
    assert.notEqual(partial.code, 42);
    fs.renameSync(`${marker}.gone`, marker);
  }
});

test("builds are reproducible and reject bad release input", () => {
  const again = scratch("k");
  buildPackages({ releaseDir, outDir: again });
  for (const file of fs.readdirSync(again)) {
    assert.ok(fs.readFileSync(path.join(again, file)).equals(fs.readFileSync(path.join(built.native, file))), file);
  }
  const bad = scratch("b");
  for (const file of fs.readdirSync(releaseDir)) fs.copyFileSync(path.join(releaseDir, file), path.join(bad, file));
  const arm = path.join(bad, "zmux-linux-arm64.tar.gz");
  const x64 = readTarGz(fs.readFileSync(path.join(bad, "zmux-linux-x64.tar.gz")));
  fs.writeFileSync(arm, writeTarGz([...x64].map(([name, data]) => ({ name, data, mode: 0o755 }))));
  assert.throws(() => buildPackages({ releaseDir: bad, outDir: scratch("k") }), /SHA-256 mismatch/);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(arm)).digest("hex");
  const sums = path.join(bad, "SHA256SUMS");
  fs.writeFileSync(sums, fs.readFileSync(sums, "utf8").replace(/^\S+(\s+zmux-linux-arm64\.tar\.gz)$/m, `${digest}$1`));
  assert.throws(() => buildPackages({ releaseDir: bad, outDir: scratch("k") }), /not a linux-arm64 executable/);
});
