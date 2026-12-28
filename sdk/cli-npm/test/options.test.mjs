import assert from "node:assert/strict";
import { ChildProcess, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PACKAGE_JSON_PATH, ensureBinary, getCacheDir, normalizeVersion,
  parseSha256Sums, runCli, spawnBinary,
} from "@smithers/zmux-cli";

const noFetch = async (url) => assert.fail(`unexpected fetch: ${url}`);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-unit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function addFile(filePath, mode = 0o755) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\n", { mode });
  return filePath;
}

// Replaces process creation, so no subprocess ever starts.
function stubSpawn(t, code, signal = null) {
  const calls = [];
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    calls.push(options);
    setImmediate(() => this.emit("close", code, signal));
    return 0;
  });
  return calls;
}

test("normalizeVersion accepts tags and prereleases but rejects empty versions", () => {
  assert.equal(normalizeVersion("0.5.2"), "0.5.2");
  assert.equal(normalizeVersion(" v1.2.3-dev.1\n"), "1.2.3-dev.1");
  for (const empty of [undefined, null, "", "  ", "v"]) {
    assert.throws(() => normalizeVersion(empty), /version must not be empty/);
  }
});

test("explicit version overrides the supplied environment, then package version", async (t) => {
  const root = tempDir(t);
  const { version } = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  const packaged = addFile(path.join(root, "bin", version, "zmux"));
  const selected = addFile(path.join(root, "bin", "9.8.7", "zmux"));
  const pinned = addFile(path.join(root, "bin", "1.2.3", "zmux"));
  const options = {
    env: { ZMUX_CACHE_DIR: root, ZMUX_VERSION: "v9.8.7" },
    platform: "linux", arch: "x64", fetchImpl: noFetch,
  };
  assert.equal((await ensureBinary(options)).binaryPath, selected);
  assert.equal((await ensureBinary({ ...options, version: "1.2.3" })).binaryPath, pinned);
  const saved = process.env.ZMUX_VERSION;
  t.after(() => {
    if (saved === undefined) delete process.env.ZMUX_VERSION;
    else process.env.ZMUX_VERSION = saved;
  });
  process.env.ZMUX_VERSION = "1.2.3";
  assert.equal((await ensureBinary({ ...options, env: { ZMUX_CACHE_DIR: root } })).binaryPath, packaged);
});

test("getCacheDir falls back to env HOME when ZMUX_CACHE_DIR is blank", () => {
  assert.equal(
    getCacheDir("1.2.3", { env: { HOME: "/home/bob", ZMUX_CACHE_DIR: "  " } }),
    path.join("/home/bob", ".cache", "zmux", "bin", "1.2.3"),
  );
});

test("parseSha256Sums reads common checksum formats by archive basename", () => {
  const text = `# release\r\n\r\n${"A".repeat(64)}  ./dist/one.tar.gz\r\n${"b".repeat(64)} *two.tar.gz\n`;
  assert.deepEqual([...parseSha256Sums(text)], [
    ["one.tar.gz", "a".repeat(64)],
    ["two.tar.gz", "b".repeat(64)],
  ]);
});

test("parseSha256Sums errors identify the offending input", () => {
  assert.throws(() => parseSha256Sums("lonely-token"), /malformed.*lonely-token/);
  assert.throws(() => parseSha256Sums("abc123  zmux.tar.gz"), /invalid SHA-256.*abc123/);
});

test("ZMUX_BIN beats PATH, and an unusable override fails without fallback", async (t) => {
  const root = tempDir(t);
  const override = addFile(path.join(root, "custom", "my-zmux"));
  const plain = addFile(path.join(root, "custom", "plain"), 0o644);
  const PATH = path.dirname(addFile(path.join(root, "path", "zmux")));
  const found = await ensureBinary({ env: { ZMUX_BIN: ` ${override} `, PATH }, fetchImpl: noFetch });
  assert.deepEqual(found, { binaryPath: override, source: "env" });
  for (const bad of [plain, path.join(root, "missing")]) {
    await assert.rejects(ensureBinary({ env: { ZMUX_BIN: bad, PATH }, fetchImpl: noFetch }), (err) =>
      err.message.includes("ZMUX_BIN") && err.message.includes(bad));
  }
});

test("PATH beats the cache unless skipPathLookup is set", async (t) => {
  const root = tempDir(t);
  const onPath = addFile(path.join(root, "path", "zmux"));
  const cached = addFile(path.join(root, "cache", "zmux"));
  const options = {
    version: "1.2.3", cacheDir: path.dirname(cached), env: { PATH: path.dirname(onPath) },
    platform: "linux", arch: "arm64", fetchImpl: noFetch,
  };
  const first = await ensureBinary(options);
  assert.deepEqual([first.source, first.binaryPath], ["path", onPath]);
  const second = await ensureBinary({ ...options, skipPathLookup: true });
  assert.deepEqual([second.source, second.binaryPath, second.target], ["cache", cached, "linux-arm64"]);
});

test("download failures report HTTP status and the default or mirror URL", async (t) => {
  const cacheDir = tempDir(t);
  const fetchImpl = async () => new Response("", { status: 503 });
  for (const [env, base] of [
    [{}, "https://github.com/smithersai/zmux/releases/download/v1.2.3"],
    [{ ZMUX_RELEASE_BASE_URL: "https://mirror.example/zmux/" }, "https://mirror.example/zmux"],
    [{ ZMUX_RELEASE_BASE_URL: "" }, "https://github.com/smithersai/zmux/releases/download/v1.2.3"],
    [{ ZMUX_RELEASE_BASE_URL: "  " }, "https://github.com/smithersai/zmux/releases/download/v1.2.3"],
  ]) {
    await assert.rejects(
      ensureBinary({ version: "v1.2.3", cacheDir, env, platform: "linux", arch: "x64", fetchImpl }),
      (err) => err.message.includes("503") && err.message.includes(`${base}/SHA256SUMS`),
    );
  }
});

test("a release without the selected host's archive names the missing target", async (t) => {
  const cacheDir = tempDir(t);
  const fetchImpl = async () => new Response(`${"a".repeat(64)}  zmux-linux-x64.tar.gz\n`);
  for (const [platform, arch, target] of [["darwin", "arm64", "macos-arm64"], ["linux", "arm64", "linux-arm64"]]) {
    await assert.rejects(ensureBinary({ version: "1.2.3", cacheDir, env: {}, platform, arch, fetchImpl }),
      (err) => err.message.includes("no release tarball") && err.message.includes(target));
  }
});

test("runCli passes arguments and env unchanged and signal exits map to 128+n", async (t) => {
  const native = addFile(path.join(tempDir(t), "zmux"));
  const args = ["new", "-s", "two words", "", "--", "$HOME"];
  const calls = stubSpawn(t, null, "SIGTERM");
  assert.equal(await runCli(args, { env: { ZMUX_BIN: native, MARKER: "a=b" }, stdio: "ignore" }), 143);
  assert.equal(calls[0].file, native);
  assert.deepEqual(calls[0].args.slice(1), args);
  assert.ok(calls[0].envPairs.includes("MARKER=a=b"));
  const result = await spawnBinary(native, [], { stdio: "ignore" });
  assert.deepEqual(result, { code: null, signal: "SIGTERM", exitCode: 143 });
});

test("launcher forwards --version to ZMUX_BIN and stops on a broken override", (t) => {
  const root = tempDir(t);
  const cli = path.resolve(path.dirname(PACKAGE_JSON_PATH), "bin/zmux.mjs");
  const binary = addFile(path.join(root, "native build", "zmux"));
  fs.writeFileSync(binary, '#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --version ] || exit 2\necho native-version\n');
  const run = (ZMUX_BIN) => spawnSync(process.execPath, [cli, "--version"], {
    env: { PATH: path.dirname(binary), ZMUX_BIN, HOME: root },
    encoding: "utf8",
    timeout: 5000,
  });
  const ok = run(binary);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "native-version");
  const missing = run(path.join(root, "missing"));
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /ZMUX_BIN is not an executable file/);
});
