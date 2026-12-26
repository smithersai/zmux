// Shared by the tests and the benchmark: isolated installs plus the user's task.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Directories are left in the OS temp dir for inspection. */
export const scratch = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `z${label}-`));

const which = (name) =>
  (process.env.PATH ?? "").split(":").map((dir) => path.join(dir, name)).find((file) => fs.existsSync(file));

/** Installed package managers. Yarn 4 is used when YARN4_JS points at yarn.js. */
export function managers() {
  const all = {
    npm: { cmd: ["npm", "install", "--no-audit", "--no-fund"], bin: "npm" },
    pnpm: { cmd: ["pnpm", "install"], bin: "pnpm" },
    bun: { cmd: ["bun", "install"], bin: "bun" },
    yarn1: { cmd: ["yarn", "install", "--non-interactive"], bin: "yarn" },
    "yarn4-node-modules": { cmd: ["node", process.env.YARN4_JS, "install"], linker: "node-modules" },
    "yarn4-pnp": { cmd: ["node", process.env.YARN4_JS, "install"], linker: "pnp" },
  };
  return Object.fromEntries(Object.entries(all).filter(([, m]) => (m.linker ? process.env.YARN4_JS : which(m.bin))));
}

/** Environment with private caches and no inherited zmux or npm settings. */
export function isolatedEnv(root, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: path.join(root, "h"), TMPDIR: root };
  fs.mkdirSync(env.HOME, { recursive: true });
  return Object.assign(env, {
    npm_config_cache: path.join(root, "npm"),
    npm_config_update_notifier: "false",
    npm_config_store_dir: path.join(root, "pnpm"),
    XDG_CACHE_HOME: path.join(root, "xdg"),
    XDG_DATA_HOME: path.join(root, "data"),
    BUN_INSTALL_CACHE_DIR: path.join(root, "bun"),
    YARN_CACHE_FOLDER: path.join(root, "yarn"),
    YARN_GLOBAL_FOLDER: path.join(root, "yarn4"),
    COREPACK_ENABLE_STRICT: "0",
  }, extra);
}

/** Async so that a registry in this process can answer while the child runs. */
export function run(cmd, args, { cwd, env, input, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }, timeout);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    child.on("error", (err) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: String(err) }); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr, timedOut }); });
  });
}

/** Create a project depending on the CLI and install it with one manager. */
export async function install({ manager, registry, version, root = scratch("p"), env = isolatedEnv(root), args = [] }) {
  const cwd = path.join(root, "app");
  fs.mkdirSync(cwd, { recursive: true });
  const spec = managers()[manager];
  if (!fs.existsSync(path.join(cwd, "package.json"))) {
    fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({
      name: "consumer", version: "1.0.0", private: true, dependencies: { "@smithers/zmux-cli": version },
    }));
    fs.writeFileSync(path.join(cwd, ".npmrc"), `registry=${registry}/\n@smithers:registry=${registry}/\n`);
    fs.writeFileSync(path.join(cwd, "bunfig.toml"), `[install]\nregistry = "${registry}/"\n`);
    if (spec.linker) {
      fs.writeFileSync(path.join(cwd, "yarn.lock"), "");
      fs.writeFileSync(path.join(cwd, ".yarnrc.yml"),
        `npmRegistryServer: "${registry}"\nunsafeHttpWhitelist: ["127.0.0.1"]\nnodeLinker: ${spec.linker}\n` +
        "enableGlobalCache: false\nenableTelemetry: false\nenableImmutableInstalls: false\n");
    }
  }
  const [cmd, ...rest] = spec.cmd;
  const result = await run(cmd, [...rest, ...args], { cwd, env });
  // Run through the manager for PnP, otherwise through the shim it created.
  const argv = spec.linker === "pnp"
    ? ["node", process.env.YARN4_JS, "exec", "zmux"]
    : [path.join(cwd, "node_modules/.bin/zmux")];
  return { cwd, env, root, argv, result };
}

const line = (id, method, params) => `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

/** The user's task: an MCP host starts zmux and lists its tools and sessions. */
export async function mcpTask(argv, { cwd, env, timeout = 20000 }) {
  // A private socket per run: a daemon that is still shutting down on a shared
  // socket resets new connections, with the native binary alone as well.
  const global = ["--socket", path.join(scratch("s"), "s.sock")];
  const input = line(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }) +
    line(2, "tools/list", {}) + line(3, "tools/call", { name: "zmux_list_sessions", arguments: {} });
  const out = await run(argv[0], [...argv.slice(1), ...global, "mcp"], { cwd, env, input, timeout });
  const replies = out.stdout.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  const tools = replies.find((r) => r.id === 2)?.result?.tools?.length ?? 0;
  const listed = replies.find((r) => r.id === 3)?.result;
  await run(argv[0], [...argv.slice(1), ...global, "shutdown"], { cwd, env, timeout });
  return { ...out, server: replies.find((r) => r.id === 1)?.result?.serverInfo, tools, ok: out.code === 0 && tools > 0 && !!listed && !listed.isError };
}

/** Sum proportional memory of a process and its descendants, in KiB (Linux). */
export function treePssKiB(pid) {
  const rows = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const parent of tree) for (const [child, ppid] of rows) if (ppid === parent) tree.push(child);
  const pss = tree.map((p) => Number(/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))?.[1] ?? 0));
  return { processes: tree.length, kib: pss.reduce((a, b) => a + b, 0) };
}
