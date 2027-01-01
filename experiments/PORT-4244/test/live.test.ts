/** Real zmuxd, real TCP WebSockets. Set ZMUXD, or build zig-out/bin/zmuxd first. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZmuxClient } from "../../../sdk/ts/src/client.ts";
import { SyncClient } from "../src/client.ts";
import { ScreenGateway } from "../src/gateway.ts";
import { parseScreen, plainText, type ScreenSource } from "../src/screen.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const zmuxd = process.env.ZMUXD ?? path.resolve(here, "../../../zig-out/bin/zmuxd");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let daemon: ChildProcess;
let admin: ZmuxClient;
let gateway: ScreenGateway;
let port = 0;

beforeAll(async () => {
  const socketPath = path.join(fs.mkdtempSync(path.join(process.env.BENCH_TMP ?? os.tmpdir(), "zt-")), "s");
  daemon = spawn(zmuxd, ["--socket", socketPath], { stdio: "ignore" });
  for (let i = 0; i < 100 && !fs.existsSync(socketPath); i += 1) await sleep(50);
  admin = await ZmuxClient.connect({ socketPath });
  gateway = await ScreenGateway.open({ socketPath });
  port = await gateway.listen(0);
});
afterAll(async () => { await gateway.close(); admin.close(); daemon.kill(); });

async function pane(command: string): Promise<string> {
  return ((await admin.createSession({ rows: 24, cols: 80, command } as never)) as { paneId: string }).paneId;
}

function connect(token = gateway.token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, ["zmux-screen-v0", `zmux-token.${token}`]);
  ws.binaryType = "arraybuffer";
  const state = { history: [] as string[], exits: [] as string[], errors: [] as Error[] };
  const client = new SyncClient({
    send: (m) => { if (ws.readyState === 1) ws.send(m); },
    onHistory: (_p, lines) => { state.history = lines; },
    onExit: (p) => state.exits.push(p),
    onError: (e) => state.errors.push(e),
  });
  ws.onmessage = (e) => client.receive(new Uint8Array(e.data as ArrayBuffer));
  const opened = new Promise<boolean>((r) => { ws.onopen = () => r(true); ws.onclose = () => r(false); });
  return { ws, client, state, opened };
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await sleep(10);
  }
}
const text = (c: SyncClient, p: string) => (c.screens.get(p)?.lines ?? []).map(plainText).join("\n");

test("styled output, input, and history match the daemon", async () => {
  const p = await pane("printf '\\033[1;32mgreen\\033[0m \\033[48;5;20mbg\\033[0m\\n'; seq 1 200; exec cat");
  const { ws, client, state, opened } = connect();
  expect(await opened).toBe(true);
  client.watch([p], p);
  await until(() => text(client, p).includes("200"));
  client.input(p, "hello from the viewer\r");
  await until(() => text(client, p).split("hello from the viewer").length === 3);
  await sleep(400);
  const raw = await admin.call<ScreenSource>("session.screen", { sessionId: p, includeAnsiRestore: true });
  expect(client.screens.get(p)).toEqual(parseScreen(raw));
  client.history(p, 500);
  await until(() => state.history.length > 0);
  expect(state.history[0]).toBe("green bg");
  expect(state.history).toContain("57");
  expect(state.errors).toEqual([]);
  ws.close();
});

test("two viewers of one pane converge while it floods", async () => {
  const p = await pane("seq 1 300000; echo all-done; exec cat");
  const viewers = [connect(), connect()];
  for (const v of viewers) { await v.opened; v.client.watch([p], p); }
  for (const v of viewers) await until(() => text(v.client, p).includes("all-done"), 20_000);
  await sleep(400);
  const [a, b] = viewers.map((v) => v.client.screens.get(p));
  expect(a).toEqual(b!);
  expect(plainText(a!.lines[22]!)).toBe("all-done");
  for (const v of viewers) { expect(v.state.errors).toEqual([]); v.ws.close(); }
}, 30_000);

test("a wrong token is refused and a damaged stream is reported (negative controls)", async () => {
  expect(await connect("wrong").opened).toBe(false);
  let failure: Error | null = null;
  const client = new SyncClient({ send: () => {}, onError: (e) => { failure = e; } });
  client.receive(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  await until(() => failure !== null);
  client.close();
});
