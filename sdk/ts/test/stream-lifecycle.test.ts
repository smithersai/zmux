import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { AttachedPane, type DroppedOutputEvent, type ZmuxPaneTransport } from "../src/attached-pane.ts";
import { ZmuxBridge } from "../src/bridge.ts";
import { ZmuxClient } from "../src/client.ts";
import { ZmuxConnectionError, ZmuxRpcError } from "../src/errors.ts";
import { encodeBase64 } from "../src/framing.ts";
import type { AttachResult, ZmuxNotification } from "../src/types.ts";
import { attachXterm, type WebSocketLike } from "../src/xterm.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function attachResult(replay: Uint8Array): AttachResult {
  return {
    clientId: "c1",
    sessionId: "p",
    windowId: "w1",
    paneId: "p",
    rows: 24,
    cols: 80,
    created: false,
    exited: false,
    exitCode: null,
    signal: null,
    generation: 1,
    replayBase64: encodeBase64(replay),
    replayStartOffset: 0,
    replayEndOffset: replay.byteLength,
  };
}

function output(data: Uint8Array, offset: number, paneId = "p"): ZmuxNotification {
  return {
    method: "pane_output",
    params: { pane_id: paneId, data_base64: encodeBase64(data), offset, generation: 1 },
  };
}

function fakeTransport(replay: Uint8Array, duringAttach: ZmuxNotification[] = []) {
  const listeners = new Set<(notification: ZmuxNotification) => void>();
  const emit = (notification: ZmuxNotification) => {
    for (const listener of listeners) listener(notification);
  };
  const transport: ZmuxPaneTransport = {
    async attach() {
      for (const notification of duringAttach) emit(notification);
      return attachResult(replay);
    },
    detach: async () => ({ ok: true }),
    send: async () => ({ ok: true }),
    sendKey: async () => ({ ok: true }),
    resizeSession: async () => ({ ok: true }),
    onNotification(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { transport, emit };
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zmux-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fakeDaemon(
  reply: (request: { id: number; method: string }) => unknown[],
): Promise<{ socketPath: string; sockets: net.Socket[] }> {
  const socketPath = path.join(tempDir(), "d.sock");
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const frames = reply(JSON.parse(chunk.toString()));
      // One write keeps the response and its events in the same chunk.
      socket.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { socketPath, sockets };
}

test("output received during attach follows the replay", async () => {
  const { transport } = fakeTransport(bytes("A"), [output(bytes("B"), 1)]);
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  await pane.detach();

  let text = "";
  for await (const chunk of pane.output()) text += new TextDecoder().decode(chunk);
  expect(text).toBe("AB");
  expect(pane.bufferedText).toBe("AB");
});

test("SSE delivers events that share a chunk with the subscribe response", async () => {
  const daemon = await fakeDaemon(({ id }) => [
    { jsonrpc: "2.0", ...output(bytes("stray"), 0, "other") },
    { jsonrpc: "2.0", id, result: { ok: true, all: false, panes: ["p"] } },
    { jsonrpc: "2.0", ...output(bytes("B"), 0) },
  ]);
  const bridge = new ZmuxBridge({
    socketPath: daemon.socketPath,
    port: 0,
    token: "t",
    sseHeartbeatMs: 50,
  });
  const { httpUrl } = await bridge.start();
  const abort = new AbortController();
  cleanups.push(() => {
    abort.abort();
    void bridge.close();
  });

  const res = await fetch(`${httpUrl}/events?panes=p`, {
    headers: { Authorization: "Bearer t" },
    signal: abort.signal,
  });
  const reader = res.body!.getReader();
  let text = "";
  while (!text.includes(": keepalive")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  expect(text).toContain('"pane_id":"p"');
  expect(text).not.toContain('"pane_id":"other"');
});

test("a jump in live output offsets emits dropped", async () => {
  const { transport, emit } = fakeTransport(bytes("A"));
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  const drops: DroppedOutputEvent[] = [];
  pane.on("dropped", (event) => drops.push(event));

  emit(output(bytes("B"), 1));
  expect(drops).toEqual([]);
  emit(output(bytes("C"), 52));
  expect(drops).toEqual([{ paneId: "p", droppedBytes: 50, resumeOffset: 52, generation: 1 }]);
  expect(pane.nextOffset).toBe(53);
});

test("the xterm adapter reports a jump in live output offsets", async () => {
  const sent: Array<{ id: number }> = [];
  const drops: DroppedOutputEvent[] = [];
  const ws: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (frame) => void sent.push(JSON.parse(frame)),
    close: () => {},
  };
  const handle = attachXterm(
    { rows: 24, cols: 80, write: () => {}, onData: () => () => {} },
    {
      url: "ws://localhost/ws",
      token: "t",
      target: "p",
      webSocketFactory: () => ws,
      onDropped: (event) => drops.push(event),
    },
  );
  cleanups.push(() => handle.dispose());

  ws.onopen!({});
  ws.onmessage!({
    data: JSON.stringify({ jsonrpc: "2.0", id: sent[0]!.id, result: attachResult(bytes("A")) }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ws.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", ...output(bytes("C"), 51) }) });
  expect(drops.map((event) => event.droppedBytes)).toEqual([50]);
});

test("a closed daemon connection rejects waits and ends output", async () => {
  const daemon = await fakeDaemon(({ id }) => [
    { jsonrpc: "2.0", id, result: attachResult(new Uint8Array(0)) },
  ]);
  const client = await ZmuxClient.connect({ socketPath: daemon.socketPath });
  cleanups.push(() => client.close());
  const pane = await client.attachPane("p");
  const next = pane.output()[Symbol.asyncIterator]().next();
  const waiting = pane.waitFor({ pattern: "never", timeoutMs: 1000 }).catch((err: unknown) => err);

  for (const socket of daemon.sockets) socket.destroy();
  expect(await waiting).toBeInstanceOf(ZmuxConnectionError);
  expect((await next).done).toBe(true);
  const later = pane.waitFor({ pattern: "never", timeoutMs: 1000 }).catch((err: unknown) => err);
  expect(await later).toBeInstanceOf(ZmuxConnectionError);
});

test("local detach rejects a pending wait", async () => {
  const { transport } = fakeTransport(new Uint8Array(0));
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  const waiting = pane.waitFor({ pattern: "never", timeoutMs: 500 }).catch((err: unknown) => err);
  await pane.detach();
  expect(String(await waiting)).toContain("detached");
});

test("waitFor matches a character split across its start", async () => {
  const { transport, emit } = fakeTransport(new Uint8Array([0xc3]));
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  const waiting = pane.waitFor({ pattern: "é", timeoutMs: 500 });
  emit(output(new Uint8Array([0xa9]), 1));
  expect((await waiting).match).toBe("é");
});

test("a daemon that cannot be executed rejects connect", async () => {
  const dir = tempDir();
  const daemonBinary = path.join(dir, "zmuxd");
  fs.writeFileSync(daemonBinary, "#!/nonexistent/zmux-interpreter\n", { mode: 0o755 });
  const err = await ZmuxClient.connect({
    socketPath: path.join(dir, "d.sock"),
    spawnDaemon: true,
    daemonBinary,
    connectTimeoutMs: 1000,
  }).catch((reason: unknown) => reason);
  expect(err).toBeInstanceOf(ZmuxConnectionError);
  expect(String(err)).toContain("Failed to spawn zmuxd");
});

test("bridge URLs bracket IPv6 hosts", () => {
  const bridge = new ZmuxBridge({ host: "::1", socketPath: "/tmp/zmux-test.sock" });
  expect(new URL(bridge.httpUrl).hostname).toBe("[::1]");
  expect(new URL(bridge.wsUrl).hostname).toBe("[::1]");
});

test("a byte gap does not join unrelated UTF-8 fragments", async () => {
  const { transport, emit } = fakeTransport(new Uint8Array([0xc3]));
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  emit(output(new Uint8Array([0xa9]), 2));
  expect(pane.bufferedText).not.toContain("é");
  pane.dispose();
});

test("waiters see decoded data in order even when a data listener triggers more output", async () => {
  const { transport, emit } = fakeTransport(new Uint8Array(0));
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  pane.on("data", (chunk) => {
    if (chunk[0] === 65) emit(output(bytes("B"), 1));
  });
  const waiting = pane.waitFor({ pattern: "AB", fromNow: true, timeoutMs: 500 });
  emit(output(bytes("A"), 0));
  expect((await waiting).match).toBe("AB");
  pane.dispose();
});

test("reconnect cleanup unsubscribes when the legacy attach retry fails", async () => {
  const { transport } = fakeTransport(bytes("A"));
  let closes = 0;
  transport.onClose = () => {
    closes++;
    return () => { closes--; };
  };
  const pane = await AttachedPane.attach(transport, { paneId: "p" });
  transport.attach = async (params) => {
    if (params.resumeFromOffset !== undefined) {
      throw new ZmuxRpcError({
        code: -32602, kind: "invalid_params", rpcMessage: "InvalidParams", method: "client.attach",
      });
    }
    throw new Error("reattach failed");
  };
  const waiting = pane.waitFor({ pattern: "never", timeoutMs: 300 }).catch((err: unknown) => err);
  await expect(pane.reconnect()).rejects.toThrow("reattach failed");
  expect(closes).toBe(0);
  expect(String(await waiting)).toContain("reattach failed");
  pane.dispose();
});
