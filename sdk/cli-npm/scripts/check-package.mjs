import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), "zmux-cli-consumer-"));
try {
  const archive = process.argv[2] ? resolve(process.argv[2]) : join(cwd,
    execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", cwd],
      { cwd: dirname(scripts), encoding: "utf8" }).trim());
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true }));
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-package-lock", archive], { cwd, stdio: "inherit" });
  copyFileSync(join(scripts, "consumer.mjs"), join(cwd, "consumer.mjs"));
  execFileSync(process.execPath, ["--test", "consumer.mjs"], { cwd, stdio: "inherit" });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
