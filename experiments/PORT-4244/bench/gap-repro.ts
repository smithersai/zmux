/**
 * Reproduces silent output loss in the unmodified ZmuxBridge (sdk/ts/src/bridge.ts).
 * A reader that pauses for a moment misses bytes and is never told.
 *   ZMUXD=/path/to/zmuxd bun bench/gap-repro.ts
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZmuxBridge } from "../../../sdk/ts/src/bridge.ts";
import { ZmuxClient } from "../../../sdk/ts/src/client.ts";
import { Link, LinkWebSocket } from "./link.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const zmuxd = process.env.ZMUXD ?? path.resolve(here, "../../../zig-out/bin/zmuxd");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const socketPath = path.join(fs.mkdtempSync(path.join(process.env.BENCH_TMP ?? os.tmpdir(), "zg-")), "s");
const daemon = spawn(zmuxd, ["--socket", socketPath], { stdio: "ignore" });
process.on("exit", () => daemon.kill());
for (let i = 0; i < 100 && !fs.existsSync(socketPath); i += 1) await sleep(50);
const admin = await ZmuxClient.connect({ socketPath });

for (const stallMs of [0, 2500]) {
  const { paneId } = (await admin.createSession({
    rows: 24, cols: 80, command: "sleep 0.5; seq 1 400000; echo END; exec cat",
  } as never)) as { paneId: string };
  const bridge = new ZmuxBridge({ socketPath, port: 0 });
  const link = new Link(200e6, 5);
  const ws = new LinkWebSocket(
    (bridge as unknown as { server: never }).server, link, "/ws", ["zmux-v1", `zmux-token.${bridge.token}`]);
  let next: number | null = null;
  let gaps = 0, missing = 0, notices = 0, sawEnd = false;
  ws.onopen = () => ws.send(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "client.attach", params: { paneId, rows: 24, cols: 80 } }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data as string);
    if (m.id === 1) next = m.result.replayEndOffset;
    if (m.method === "pane_output_dropped") {
      notices += 1;
      next = m.params.resume_offset;
    }
    if (m.method !== "pane_output") return;
    const bytes = Buffer.from(m.params.data_base64, "base64");
    if (next !== null && m.params.offset > next) { gaps += 1; missing += m.params.offset - next; }
    next = Math.max(next ?? 0, m.params.offset + bytes.length);
    if (bytes.includes("END")) sawEnd = true;
  };
  await sleep(400);
  if (stallMs > 0) link.stall(stallMs);
  await sleep(stallMs + 3000);
  const end = ((await admin.call("client.attach", { paneId, replayMode: "none" })) as { replayEndOffset: number }).replayEndOffset;
  console.log(JSON.stringify({
    stallMs, unannouncedGaps: gaps, missingBytes: missing + Math.max(0, end - (next ?? 0)), dropNotices: notices, sawEnd,
  }));
  ws.close();
  await bridge.close();
  await admin.terminateSession(paneId).catch(() => {});
}
admin.close();
process.exit(0);
