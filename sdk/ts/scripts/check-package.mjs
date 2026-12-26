import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cwd = mkdtempSync(join(tmpdir(), "zmux-consumer-"));
const run = (command, args) => execFileSync(command, args, { cwd, stdio: "inherit" });
try {
  const archive = process.argv[2] ? resolve(process.argv[2]) : join(cwd,
    execFileSync("npm", ["pack", "--silent", "--pack-destination", cwd],
      { cwd: join(import.meta.dirname, ".."), encoding: "utf8" }).trim());
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", archive]);
  copyFileSync(join(import.meta.dirname, "consumer.mjs"), join(cwd, "consumer.mjs"));
  run(process.execPath, ["--test", "consumer.mjs"]);

  writeFileSync(join(cwd, "consumer.ts"), `
    import { ZmuxClient, type ZmuxClientOptions } from "@smithers/zmux";
    import { ZmuxBridge } from "@smithers/zmux/bridge";
    import { attachXterm, type XtermLike } from "@smithers/zmux/xterm";
    declare const terminal: XtermLike;
    const bridge = new ZmuxBridge({ port: 0 });
    const options: ZmuxClientOptions = { socketPath: bridge.socketPath };
    const client: Promise<ZmuxClient> = ZmuxClient.connect(options);
    attachXterm(terminal, { url: bridge.wsUrl, token: bridge.token, target: "pane" });
  `);
  const modules = join(import.meta.dirname, "..", "node_modules");
  run(process.execPath, [join(modules, "typescript/bin/tsc"), "--strict", "--noEmit", "--module",
    "nodenext", "--typeRoots", join(modules, "@types"), "--types", "node", "consumer.ts"]);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
