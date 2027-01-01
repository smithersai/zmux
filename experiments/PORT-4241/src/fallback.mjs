// Slow path behind bin/zmux.mjs: module resolution for layouts a shell cannot see
// (Yarn PnP), then the existing verified-download launcher.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PACKAGE_VERSION,
  normalizeVersion,
  resolveTarget,
  runCli,
  spawnBinary,
} from "./launcher.mjs";

const REENTRY = "ZMUX_LAUNCHER_PID";

function bundledBinary() {
  if (process.env.ZMUX_BIN?.trim()) return null;
  const wanted = process.env.ZMUX_VERSION;
  if (wanted && normalizeVersion(wanted) !== PACKAGE_VERSION) return null;
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `@smithers/zmux-cli-${resolveTarget()}/package.json`,
    );
    const bin = path.join(path.dirname(manifest), `v${PACKAGE_VERSION}`, "zmux");
    fs.accessSync(path.join(path.dirname(manifest), "LICENSE")); // last archive entry
    fs.accessSync(bin, fs.constants.X_OK);
    return bin;
  } catch {
    return null;
  }
}

try {
  const argv = process.argv.slice(2);
  const bundled = bundledBinary();
  if (bundled) {
    process.exit((await spawnBinary(bundled, argv)).exitCode);
  }
  // Package managers may put a wrapper script, not a symlink, on PATH. Its real
  // path never equals ours, so detect re-entry by process identity instead.
  const reentered = process.env[REENTRY] === String(process.ppid);
  process.exit(
    await runCli(argv, {
      env: { ...process.env, [REENTRY]: String(process.pid) },
      selfRealPaths: [fileURLToPath(new URL("../bin/zmux.mjs", import.meta.url))],
      skipPathLookup: reentered,
    }),
  );
} catch (err) {
  console.error(`zmux: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
