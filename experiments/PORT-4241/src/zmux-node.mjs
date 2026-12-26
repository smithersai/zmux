#!/usr/bin/env node
// Comparison arm only: the best the Node entry point can do. Same native
// packages, but replaces the Node process where process.execve exists.
import { createRequire } from "node:module";
import path from "node:path";

import { PACKAGE_VERSION, resolveTarget, spawnBinary } from "../lib/launcher.mjs";

const manifest = createRequire(import.meta.url).resolve(
  `@smithers/zmux-cli-${resolveTarget()}/package.json`,
);
const bin = path.join(path.dirname(manifest), `v${PACKAGE_VERSION}`, "zmux");
const argv = process.argv.slice(2);
if (typeof process.execve === "function") {
  process.removeAllListeners("warning");
  process.on("warning", () => {});
  process.execve(bin, [bin, ...argv], process.env);
}
process.exit((await spawnBinary(bin, argv)).exitCode);
