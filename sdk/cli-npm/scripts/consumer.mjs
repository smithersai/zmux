import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const MODULES = path.resolve("node_modules");
const BIN = path.join(MODULES, ".bin", "zmux");
const { version: VERSION } = JSON.parse(
  fs.readFileSync(path.join(MODULES, "@smithers/zmux-cli/package.json"), "utf8"),
);
const TARGET = `${process.platform === "darwin" ? "macos" : "linux"}-${process.arch}`;
const LIMIT = { timeout: 30_000 };
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const NATIVE = `const [label, ...args] = process.argv.slice(2);
if (args[0] === "echo") {
  process.exitCode = 7;
  process.stderr.write("diagnostic\\n");
  process.stdin.pipe(process.stdout);
} else if (args[0] === "die") {
  process.kill(process.pid, "SIGKILL");
  setTimeout(() => {}, 5000);
} else {
  console.log(JSON.stringify({ label, args, cwd: process.cwd(), token: process.env.FIXTURE_TOKEN }));
}
`;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zmux-e2e-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  for (const dir of ["home", "tmp", "tools"]) fs.mkdirSync(at(dir));
  fs.writeFileSync(at("native.mjs"), NATIVE);
  const script = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return file;
  };
  // Expose only tar on PATH, so a zmux installed on the host cannot be selected.
  script(at("tools", "tar"), 'PATH=/usr/bin:/bin; export PATH; exec tar "$@"');
  const native = (file, label) =>
    script(file, `exec ${quote(process.execPath)} ${quote(at("native.mjs"))} ${quote(label)} "$@"`);
  const archive = (name, members) => {
    const stage = at(`stage-${name}`);
    for (const member of members) native(path.join(stage, member), `release-${member}`);
    const file = at(`${name}.tar.gz`);
    execFileSync("tar", ["-czf", file, "-C", stage, ...members], {
      env: { ...process.env, COPYFILE_DISABLE: "1" }, timeout: 10_000,
    });
    return fs.readFileSync(file);
  };
  const env = {
    PATH: at("tools"), HOME: at("home"), TMPDIR: at("tmp"),
    ZMUX_CACHE_DIR: at("cache root"), ZMUX_RELEASE_BASE_URL: "http://127.0.0.1:1",
  };
  return { at, script, native, archive, env, cached: at("cache root", "bin", VERSION) };
}

function run(args, { env, cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd, detached: true });
    const out = [], err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    }, 10_000);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error("launcher timed out"));
      resolve({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() });
    });
    child.stdin.end(input);
  });
}

function report(result) {
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout.toString());
}

async function serve(t, files) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    const body = files.get(req.url.slice(1));
    res.writeHead(body ? 200 : 404, { Connection: "close" });
    res.end(body);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const close = () => !server.listening ? Promise.resolve() : new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(close);
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close };
}

test("preserves argv, working directory, and environment", LIMIT, async (t) => {
  const box = sandbox(t);
  const env = { ...box.env, ZMUX_BIN: box.native(box.at("bin dir", "custom"), "env"), FIXTURE_TOKEN: "a b=c" };
  const args = ["new", "", "two words", "*", "$HOME", `"q" 'q'`, "line\nbreak", "日本語", "--", "--help"];
  assert.deepEqual(report(await run(args, { env, cwd: box.at("home") })), {
    label: "env", args, cwd: box.at("home"), token: "a b=c",
  });
});

test("streams binary stdin to stdout, separates stderr, and returns the exit code", LIMIT, async (t) => {
  const box = sandbox(t);
  const input = Buffer.from(Array.from({ length: 512 * 1024 }, (_, i) => (i * 31 + (i >> 8)) & 255));
  const env = { ...box.env, ZMUX_BIN: box.native(box.at("custom"), "env") };
  const result = await run(["echo"], { env, input });
  assert.equal(result.code, 7);
  assert.ok(result.stdout.equals(input), "stdout differs from stdin");
  assert.equal(result.stderr, "diagnostic\n");
});

test("maps native signal death to 128 plus the signal number", LIMIT, async (t) => {
  const box = sandbox(t);
  const result = await run(["die"], { env: { ...box.env, ZMUX_BIN: box.native(box.at("custom"), "env") } });
  assert.deepEqual([result.code, result.signal], [128 + os.constants.signals.SIGKILL, null]);
});

test("selects ZMUX_BIN, then PATH, then the cache", LIMIT, async (t) => {
  const box = sandbox(t);
  const override = box.native(box.at("custom"), "env");
  box.native(box.at("path", "zmux"), "path");
  box.native(path.join(box.cached, "zmux"), "cache");
  const env = { ...box.env, PATH: box.at("path") };
  assert.equal(report(await run([], { env: { ...env, ZMUX_BIN: override } })).label, "env");
  assert.equal(report(await run([], { env: { ...env, ZMUX_BIN: "  " } })).label, "path");
  assert.equal(report(await run([], { env: box.env })).label, "cache");
});

test("rejects a non-executable ZMUX_BIN without falling back to PATH", LIMIT, async (t) => {
  const box = sandbox(t);
  const override = box.native(box.at("custom"), "env");
  fs.chmodSync(override, 0o644);
  box.native(box.at("path", "zmux"), "path");
  const result = await run([], { env: { ...box.env, PATH: box.at("path"), ZMUX_BIN: override } });
  assert.equal(result.code, 1);
  assert.equal(result.stdout.length, 0);
  assert.ok(result.stderr.includes(`zmux: ZMUX_BIN is not an executable file: ${override}`));
});

test("skips its installed .bin entry and unusable PATH candidates", LIMIT, async (t) => {
  const box = sandbox(t);
  fs.mkdirSync(box.at("directory", "zmux"), { recursive: true });
  fs.chmodSync(box.native(box.at("plain", "zmux"), "plain"), 0o644);
  box.native(box.at("good", "zmux"), "good");
  const PATH = [path.dirname(BIN), box.at("directory"), box.at("plain"), box.at("good")].join(path.delimiter);
  assert.equal(report(await run([], { env: { ...box.env, PATH } })).label, "good");
});

test("falls past package-manager shims to a native binary or the cache", LIMIT, async (t) => {
  const box = sandbox(t);
  box.script(box.at("shim", "zmux"), `[ -z "$VISITED_SHIM" ] || exit 45
export VISITED_SHIM=1
exec ${quote(process.execPath)} ${quote(BIN)} "$@"`);
  box.native(path.join(box.cached, "zmux"), "cache");
  box.native(box.at("good", "zmux"), "good");
  const PATH = [box.at("shim"), box.env.PATH].join(path.delimiter);
  assert.equal(report(await run([], { env: { ...box.env, PATH } })).label, "cache");
  assert.equal(report(await run([], { env: { ...box.env, PATH: `${PATH}${path.delimiter}${box.at("good")}` } })).label, "good");
});

test("installed copies on PATH do not relaunch each other", LIMIT, async (t) => {
  const box = sandbox(t);
  box.script(box.at("tools", "node"), `[ -z "$VISITED_NODE" ] || exit 46
export VISITED_NODE=1
exec ${quote(process.execPath)} "$@"`);
  fs.cpSync(path.join(MODULES, "@smithers/zmux-cli"), box.at("copy"), { recursive: true });
  fs.chmodSync(box.at("copy", "bin", "zmux.mjs"), 0o755);
  fs.mkdirSync(box.at("other"));
  fs.symlinkSync(box.at("copy", "bin", "zmux.mjs"), box.at("other", "zmux"));
  box.native(path.join(box.cached, "zmux"), "cache");
  const PATH = [path.dirname(BIN), box.at("other"), box.env.PATH].join(path.delimiter);
  assert.equal(report(await run([], { env: { ...box.env, PATH } })).label, "cache");
});

test("a command run by the native binary can still select it from PATH", LIMIT, async (t) => {
  const box = sandbox(t);
  const native = box.native(box.at("native"), "path");
  box.script(box.at("path", "zmux"), `if [ "$1" = nested ]; then
  ${quote(process.execPath)} ${quote(BIN)} inner
  exit $?
fi
exec ${quote(native)} "$@"`);
  const result = report(await run(["nested"], { env: { ...box.env, PATH: box.at("path") } }));
  assert.deepEqual([result.label, result.args], ["path", ["inner"]]);
});

test("runs the validated file for bare and relative paths", LIMIT, async (t) => {
  const box = sandbox(t);
  box.native(box.at("work", "my-zmux"), "override");
  box.native(box.at("work", "zmux"), "path");
  box.native(box.at("decoy", "my-zmux"), "decoy");
  const cwd = box.at("work");
  const override = { ...box.env, PATH: box.at("decoy"), ZMUX_BIN: "my-zmux" };
  assert.equal(report(await run([], { env: override, cwd })).label, "override");
  const relative = { ...box.env, PATH: [".", box.at("decoy")].join(path.delimiter) };
  assert.equal(report(await run([], { env: relative, cwd })).label, "path");
});

test("a failed helper install is retried on the next run", LIMIT, async (t) => {
  const box = sandbox(t);
  const names = ["zmux", "zmuxd", "zmux-connect"];
  const name = `zmux-${TARGET}`, body = box.archive(name, names);
  const files = new Map([["SHA256SUMS", `${sha256(body)}  ${name}.tar.gz\n`], [`${name}.tar.gz`, body]]);
  const env = { ...box.env, ZMUX_RELEASE_BASE_URL: (await serve(t, files)).url };
  fs.mkdirSync(path.join(box.cached, "zmuxd"), { recursive: true });
  assert.equal((await run([], { env })).code, 1);
  assert.equal(fs.existsSync(path.join(box.cached, "zmux")), false);
  fs.rmdirSync(path.join(box.cached, "zmuxd"));
  assert.equal(report(await run([], { env })).label, "release-zmux");
  assert.deepEqual(fs.readdirSync(box.cached).sort(), [...names].sort());
});

test("selects HOME cache entries by package version or ZMUX_VERSION", LIMIT, async (t) => {
  const box = sandbox(t);
  const { ZMUX_CACHE_DIR: _, ...env } = box.env;
  for (const v of [VERSION, "98.7.6"]) box.native(box.at("home", ".cache", "zmux", "bin", v, "zmux"), v);
  assert.equal(report(await run([], { env })).label, VERSION);
  assert.equal(report(await run([], { env: { ...env, ZMUX_VERSION: "v98.7.6" } })).label, "98.7.6");
});

test("installs split archives on first run, then runs offline", LIMIT, async (t) => {
  const box = sandbox(t);
  const names = [`zmuxd-${TARGET}`, `zmux-connect-${TARGET}`];
  const bodies = [box.archive(names[0], ["zmux", "zmuxd"]), box.archive(names[1], ["zmux-connect"])];
  const sums = names.map((n, i) => `${sha256(bodies[i]).toUpperCase()} *dist/${n}.tar.gz\r\n`).join("");
  const files = new Map([["SHA256SUMS", `# release\r\n\r\n${sums}`]]);
  names.forEach((n, i) => files.set(`${n}.tar.gz`, bodies[i]));
  const server = await serve(t, files);
  const env = { ...box.env, ZMUX_RELEASE_BASE_URL: `${server.url}//` };
  assert.deepEqual(report(await run(["first"], { env })).args, ["first"]);
  assert.deepEqual(server.requests, ["/SHA256SUMS", ...names.map((n) => `/${n}.tar.gz`)]);
  assert.deepEqual(fs.readdirSync(box.cached).sort(), ["zmux", "zmux-connect", "zmuxd"]);
  await server.close();
  assert.equal(report(await run(["second"], { env })).label, "release-zmux");
});

test("recovers on the next run after an archive download fails", LIMIT, async (t) => {
  const box = sandbox(t);
  const name = `zmux-${TARGET}`, body = box.archive(name, ["zmux"]);
  const files = new Map([["SHA256SUMS", `${sha256(body)}  ${name}.tar.gz\n`]]);
  const env = { ...box.env, ZMUX_RELEASE_BASE_URL: (await serve(t, files)).url };
  const failed = await run([], { env });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^zmux: HTTP 404 downloading /m);
  assert.equal(fs.existsSync(box.cached), false);
  files.set(`${name}.tar.gz`, body);
  assert.equal(report(await run([], { env })).label, "release-zmux");
});

test("rejects an archive without zmux and leaves no partial install", LIMIT, async (t) => {
  const box = sandbox(t);
  const name = `zmux-${TARGET}`, body = box.archive(name, ["zmuxd"]);
  const files = new Map([["SHA256SUMS", `${sha256(body)}  ${name}.tar.gz\n`], [`${name}.tar.gz`, body]]);
  const result = await run([], { env: { ...box.env, ZMUX_RELEASE_BASE_URL: (await serve(t, files)).url } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /did not contain expected binary "zmux" \(found: zmuxd\)/);
  assert.equal(fs.existsSync(box.cached), false);
  assert.deepEqual(fs.readdirSync(box.at("tmp")).filter((n) => n.startsWith("zmux-cli-dl-")), []);
});

test("a complete release works even if the optional split downloads are offline", LIMIT, async (t) => {
  const box = sandbox(t);
  const binaries = ["zmux", "zmuxd", "zmux-connect"];
  const names = binaries.map((bin) => `${bin}-${TARGET}.tar.gz`);
  const bodies = binaries.map((bin, i) => box.archive(bin, i === 0 ? binaries : [bin]));
  const sums = names.map((name, i) => `${sha256(bodies[i])}  ${name}\n`).join("");
  const files = new Map([["SHA256SUMS", sums], [names[0], bodies[0]]]);
  const server = await serve(t, files);
  const env = { ...box.env, ZMUX_RELEASE_BASE_URL: server.url };
  assert.equal(report(await run([], { env })).label, "release-zmux");
  assert.deepEqual(server.requests, ["/SHA256SUMS", `/${names[0]}`]);
  assert.deepEqual(fs.readdirSync(box.cached).sort(), [...binaries].sort());
});

test("a partial bundle still installs helpers from the split archives", LIMIT, async (t) => {
  const box = sandbox(t);
  const names = ["zmux", "zmuxd", "zmux-connect"];
  const files = new Map();
  const sums = names.map((bin) => {
    const name = `${bin}-${TARGET}.tar.gz`;
    const body = box.archive(bin, [bin]);
    files.set(name, body);
    return `${sha256(body)}  ${name}\n`;
  });
  files.set("SHA256SUMS", sums.join(""));
  const server = await serve(t, files);
  const env = { ...box.env, ZMUX_RELEASE_BASE_URL: server.url };
  assert.equal(report(await run([], { env })).label, "release-zmux");
  assert.deepEqual(fs.readdirSync(box.cached).sort(), [...names].sort());
});
