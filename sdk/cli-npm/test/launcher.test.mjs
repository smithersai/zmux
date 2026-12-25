import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  PACKAGE_VERSION,
  ensureBinary,
  findOnPath,
  getCacheDir,
  isExecutableFile,
  resolveTarget,
  runCli,
  sha256File,
  spawnBinary,
} from "../lib/launcher.mjs";

function makeExecutableScript(filePath, body) {
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, "utf8");
  fs.chmodSync(filePath, 0o755);
}

async function withStaticServer(rootDir, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    requests.push(reqPath);
    const fullPath = path.join(rootDir, path.posix.basename(reqPath));
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404, { Connection: "close" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { Connection: "close" });
    fs.createReadStream(fullPath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn({ baseUrl, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("resolveTarget maps all 4 host targets and rejects unsupported ones", () => {
  assert.equal(resolveTarget("linux", "x64"), "linux-x64");
  assert.equal(resolveTarget("linux", "arm64"), "linux-arm64");
  assert.equal(resolveTarget("darwin", "arm64"), "macos-arm64");
  assert.equal(resolveTarget("darwin", "x64"), "macos-x64");

  assert.throws(() => resolveTarget("win32", "x64"), /unsupported zmux platform/);
  assert.throws(() => resolveTarget("linux", "ia32"), /unsupported zmux platform/);
});

test("getCacheDir uses ~/.cache/zmux/bin/<version> and respects ZMUX_CACHE_DIR", () => {
  assert.equal(
    getCacheDir("v0.5.0", { homeDir: "/home/alice", env: {} }),
    path.join("/home/alice", ".cache", "zmux", "bin", "0.5.0"),
  );
  assert.equal(
    getCacheDir("0.5.0", {
      homeDir: "/home/alice",
      env: { ZMUX_CACHE_DIR: "/var/cache/custom-zmux" },
    }),
    path.join("/var/cache/custom-zmux", "bin", "0.5.0"),
  );
});

test("findOnPath locates native zmux and skips self wrapper symlinks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-path-"));
  try {
    const dirA = path.join(tmpDir, "a");
    const dirB = path.join(tmpDir, "b");
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);

    const selfTarget = path.join(tmpDir, "self-zmux.mjs");
    makeExecutableScript(selfTarget, "echo self");
    const selfLink = path.join(dirA, "zmux");
    fs.symlinkSync(selfTarget, selfLink);

    const realBin = path.join(dirB, "zmux");
    makeExecutableScript(realBin, "echo native");

    const found = findOnPath("zmux", {
      env: { PATH: `${dirA}${path.delimiter}${dirB}` },
      selfRealPaths: [selfTarget],
    });
    assert.equal(found, realBin);

    const onlySelf = findOnPath("zmux", {
      env: { PATH: dirA },
      selfRealPaths: [selfTarget],
    });
    assert.equal(onlySelf, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("launcher never re-enters itself through another wrapper on PATH", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-reentry-"));
  try {
    const pkgDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "..",
    );
    const binEntry = path.join(pkgDir, "bin", "zmux.mjs");
    const launches = path.join(tmpDir, "launches");
    const cacheRoot = path.join(tmpDir, "cache");
    const cacheBin = getCacheDir(PACKAGE_VERSION, {
      env: { ZMUX_CACHE_DIR: cacheRoot },
    });
    fs.mkdirSync(cacheBin, { recursive: true });
    makeExecutableScript(
      path.join(cacheBin, "zmux"),
      'echo "cached:$1:${ZMUX_LAUNCHER_ACTIVE-unset}"',
    );

    // pnpm-style shell shim. It refuses a 5th launch so a regression fails
    // instead of spawning forever.
    const shimDir = path.join(tmpDir, "shim");
    fs.mkdirSync(shimDir);
    makeExecutableScript(
      path.join(shimDir, "zmux"),
      `echo x >> "${launches}"\n[ "$(wc -l < "${launches}")" -lt 5 ] || exit 99\nexec "${process.execPath}" "${binEntry}" "$@"`,
    );

    // A second installed copy of this package (npx next to a global install).
    const copyDir = path.join(tmpDir, "copy");
    fs.mkdirSync(copyDir);
    for (const name of ["bin", "lib", "package.json"]) {
      fs.cpSync(path.join(pkgDir, name), path.join(copyDir, name), {
        recursive: true,
      });
    }
    const linkDir = path.join(tmpDir, "link");
    fs.mkdirSync(linkDir);
    fs.chmodSync(path.join(copyDir, "bin", "zmux.mjs"), 0o755);
    fs.symlinkSync(
      path.join(copyDir, "bin", "zmux.mjs"),
      path.join(linkDir, "zmux"),
    );

    const env = { ...process.env, ZMUX_CACHE_DIR: cacheRoot };
    delete env.ZMUX_BIN;
    delete env.ZMUX_VERSION;
    delete env.ZMUX_LAUNCHER_ACTIVE;
    const systemPath = `/usr/bin${path.delimiter}/bin`;
    const nodeDir = path.dirname(process.execPath);
    for (const dirs of [[shimDir], [linkDir, shimDir]]) {
      fs.writeFileSync(launches, "");
      const out = execFileSync(process.execPath, [binEntry, "ls"], {
        env: { ...env, PATH: [...dirs, systemPath, nodeDir].join(path.delimiter) },
        encoding: "utf8",
        timeout: 20000,
      });
      assert.equal(out.trim(), "cached:ls:unset");
      const count = fs.readFileSync(launches, "utf8").split("x").length - 1;
      assert.ok(count <= 1, `shim launched ${count} times`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findOnPath nativeOnly skips scripts but keeps binaries", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-native-"));
  try {
    const scriptDir = path.join(tmpDir, "script");
    const nativeDir = path.join(tmpDir, "native");
    fs.mkdirSync(scriptDir);
    fs.mkdirSync(nativeDir);
    makeExecutableScript(path.join(scriptDir, "zmux"), "echo wrapper");
    const native = path.join(nativeDir, "zmux");
    fs.symlinkSync(process.execPath, native);
    const env = { PATH: `${scriptDir}${path.delimiter}${nativeDir}` };
    assert.equal(
      findOnPath("zmux", { env, nativeOnly: true }),
      native,
    );
    assert.equal(
      findOnPath("zmux", { env }),
      path.join(scriptDir, "zmux"),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("an install interrupted between binaries is not a cache hit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-partial-"));
  try {
    const stageDir = path.join(tmpDir, "stage");
    const releaseDir = path.join(tmpDir, "release");
    const cacheDir = path.join(tmpDir, "cache-bin");
    fs.mkdirSync(stageDir);
    fs.mkdirSync(releaseDir);
    const names = ["zmux", "zmuxd", "zmux-connect"];
    for (const name of names) {
      makeExecutableScript(path.join(stageDir, name), `echo ${name}`);
    }
    const archiveName = `zmux-${resolveTarget()}.tar.gz`;
    const archivePath = path.join(releaseDir, archiveName);
    execFileSync("tar", ["-czf", archivePath, "-C", stageDir, ...names], {
      stdio: "pipe",
    });
    fs.writeFileSync(
      path.join(releaseDir, "SHA256SUMS"),
      `${sha256File(archivePath)}  ${archiveName}\n`,
      "utf8",
    );

    // A directory in the way of a sibling stops the install part way.
    const blocker = path.join(cacheDir, "zmuxd");
    fs.mkdirSync(blocker, { recursive: true });
    await withStaticServer(releaseDir, async ({ baseUrl }) => {
      const options = { baseUrl, cacheDir, env: {}, skipPathLookup: true };
      await assert.rejects(() => ensureBinary(options));
      fs.rmdirSync(blocker);
      const retried = await ensureBinary(options);
      assert.equal(retried.source, "download");
      for (const name of names) {
        assert.ok(isExecutableFile(path.join(cacheDir, name)), name);
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureBinary downloads, SHA-256 verifies, caches siblings, and reuses cache on second run", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-dl-test-"));
  try {
    const hostTarget = resolveTarget();
    const stageDir = path.join(tmpDir, "stage");
    const releaseDir = path.join(tmpDir, "release");
    const cacheRoot = path.join(tmpDir, "cache");
    fs.mkdirSync(stageDir);
    fs.mkdirSync(releaseDir);

    makeExecutableScript(path.join(stageDir, "zmux"), 'echo "zmux 0.5.0 ($*)"');
    makeExecutableScript(path.join(stageDir, "zmuxd"), 'echo "zmuxd 0.5.0"');
    makeExecutableScript(
      path.join(stageDir, "zmux-connect"),
      'echo "zmux-connect 0.5.0"',
    );

    const archiveName = `zmux-${hostTarget}.tar.gz`;
    const archivePath = path.join(releaseDir, archiveName);
    execFileSync(
      "tar",
      ["-czf", archivePath, "-C", stageDir, "zmux", "zmuxd", "zmux-connect"],
      { stdio: "pipe" },
    );
    const digest = sha256File(archivePath);
    fs.writeFileSync(
      path.join(releaseDir, "SHA256SUMS"),
      `${digest}  ${archiveName}\n`,
      "utf8",
    );

    await withStaticServer(releaseDir, async ({ baseUrl, requests }) => {
      const first = await ensureBinary({
        version: "0.5.0",
        baseUrl,
        env: { ZMUX_CACHE_DIR: cacheRoot },
        skipPathLookup: true,
      });
      assert.equal(first.source, "download");
      assert.equal(first.target, hostTarget);
      assert.ok(fs.existsSync(first.binaryPath));
      assert.ok(fs.existsSync(path.join(first.cacheDir, "zmuxd")));
      assert.ok(fs.existsSync(path.join(first.cacheDir, "zmux-connect")));
      assert.deepEqual(requests, ["/SHA256SUMS", `/${archiveName}`]);

      // Execute the downloaded binary via runCli and confirm args/exit code.
      const out = execFileSync(first.binaryPath, ["--version"], {
        encoding: "utf8",
      }).trim();
      assert.equal(out, "zmux 0.5.0 (--version)");

      // Second call hits cache with zero network requests.
      const beforeCount = requests.length;
      const second = await ensureBinary({
        version: "0.5.0",
        baseUrl,
        env: { ZMUX_CACHE_DIR: cacheRoot },
        skipPathLookup: true,
      });
      assert.equal(second.source, "cache");
      assert.equal(second.binaryPath, first.binaryPath);
      assert.equal(requests.length, beforeCount);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureBinary fails loudly on corrupted SHA-256 and leaves cache clean", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-bad-hash-"));
  try {
    const hostTarget = resolveTarget();
    const stageDir = path.join(tmpDir, "stage");
    const releaseDir = path.join(tmpDir, "release");
    const cacheDir = path.join(tmpDir, "cache-bin");
    fs.mkdirSync(stageDir);
    fs.mkdirSync(releaseDir);

    makeExecutableScript(path.join(stageDir, "zmux"), "echo tampered");
    const archiveName = `zmux-${hostTarget}.tar.gz`;
    execFileSync(
      "tar",
      ["-czf", path.join(releaseDir, archiveName), "-C", stageDir, "zmux"],
      { stdio: "pipe" },
    );
    fs.writeFileSync(
      path.join(releaseDir, "SHA256SUMS"),
      `${"0".repeat(64)}  ${archiveName}\n`,
      "utf8",
    );

    await withStaticServer(releaseDir, async ({ baseUrl }) => {
      await assert.rejects(
        () =>
          ensureBinary({
            version: "0.5.0",
            baseUrl,
            cacheDir,
            env: {},
            skipPathLookup: true,
          }),
        /SHA-256 checksum mismatch/,
      );
      assert.equal(fs.existsSync(cacheDir), false);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runCli and spawnBinary propagate exit codes and forward signals cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-cli-spawn-"));
  try {
    const okBin = path.join(tmpDir, "ok-zmux");
    makeExecutableScript(okBin, "exit 0");
    assert.equal(
      await runCli([], { env: { ZMUX_BIN: okBin }, stdio: "ignore" }),
      0,
    );

    const exit42Bin = path.join(tmpDir, "exit42-zmux");
    makeExecutableScript(exit42Bin, "exit 42");
    assert.equal(
      await runCli(["--bad"], { env: { ZMUX_BIN: exit42Bin }, stdio: "ignore" }),
      42,
    );

    // Verify signal forwarding via a child Node process invoking bin/zmux.mjs.
    const markerFile = path.join(tmpDir, "sigterm-received");
    const sigBin = path.join(tmpDir, "sig-zmux");
    makeExecutableScript(
      sigBin,
      `trap 'echo got-term > "${markerFile}"; exit 0' TERM\necho READY\nwhile true; do sleep 0.05; done`,
    );

    const binEntry = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "../bin/zmux.mjs",
    );
    const launcherProc = spawn(process.execPath, [binEntry], {
      env: { ...process.env, ZMUX_BIN: sigBin },
      stdio: ["ignore", "pipe", "pipe"],
    });
    launcherProc.stderr.resume();
    const closePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        launcherProc.kill("SIGKILL");
        reject(new Error("timed out waiting for launcherProc to exit after SIGTERM"));
      }, 10000);
      launcherProc.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      launcherProc.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timed out waiting for child READY")),
        5000,
      );
      let buf = "";
      launcherProc.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
      launcherProc.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    launcherProc.kill("SIGTERM");
    const closeCode = await closePromise;
    assert.equal(closeCode, 0);
    assert.equal(fs.readFileSync(markerFile, "utf8").trim(), "got-term");

    // Direct spawnBinary smoke check
    const res = await spawnBinary(okBin, [], { stdio: "ignore" });
    assert.equal(res.exitCode, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
