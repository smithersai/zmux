/**
 * Screen-state gateway for zmuxd.
 *
 * Pane output is only a "this pane changed" signal. When a viewer has room on
 * its link, the gateway reads the newest screen from zmuxd and sends the rows
 * that differ from what that viewer last received. Work queued for a slow
 * viewer is therefore bounded by one screen per pane, whatever the pane prints.
 */
import crypto from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import zlib from "node:zlib";

import { isOriginAllowed, verifyBearerToken } from "../../../sdk/ts/src/bridge.ts";
import { ZmuxClient } from "../../../sdk/ts/src/client.ts";
import {
  WS_CLOSE_CODE, WS_OPCODE, WsFrameDecoder, computeWebSocketAccept, encodeWsCloseFrame, encodeWsFrame,
} from "../../../sdk/ts/src/ws-framing.ts";
import { diffScreen, parseScreen, plainText, type Screen, type ScreenSource, type Update } from "./screen.ts";

export interface GatewayOptions {
  socketPath: string;
  token?: string;
  allowOrigins?: string[];
  maxViewers?: number;
  /** Shortest gap between updates of the focused pane (default 16 ms). */
  focusIntervalMs?: number;
  /** Shortest gap between updates of any other pane (default 33 ms). */
  backgroundIntervalMs?: number;
  /** Serves plain HTTP requests, for example the demo page. */
  onRequest?: http.RequestListener;
}

/** Longest time a pane may hold back a frame with DEC mode 2026. */
const MAX_SYNC_HOLD_MS = 150;
const TOKEN_PREFIX = "zmux-token.";
const PROTOCOL = "zmux-screen-v0";

/** Latest known screen of one pane, shared by every viewer. */
class PaneSource {
  screen: Screen | null = null;
  /** Increments whenever the visible screen changes. */
  version = 0;
  dirty = true;
  gone = false;
  private reading: Promise<void> | null = null;
  private syncSince = 0;
  private readonly rpc: ZmuxClient;
  readonly id: string;
  constructor(rpc: ZmuxClient, id: string) {
    this.rpc = rpc;
    this.id = id;
  }

  refresh(): Promise<void> {
    if (!this.dirty || this.gone) return Promise.resolve();
    this.reading ??= this.read().finally(() => { this.reading = null; });
    return this.reading;
  }

  private async read(): Promise<void> {
    this.dirty = false; // Output during the read sets it again.
    let raw: ScreenSource & { modes?: { syncOutput?: boolean } };
    try {
      raw = await this.rpc.call("session.screen", { sessionId: this.id, includeAnsiRestore: true });
    } catch {
      this.gone = true;
      return;
    }
    if (raw.modes?.syncOutput) {
      const now = performance.now();
      this.syncSince ||= now;
      if (now - this.syncSince < MAX_SYNC_HOLD_MS && this.screen) {
        this.dirty = true; // The application is mid-frame: keep the last whole one.
        return;
      }
    } else this.syncSince = 0;
    const next = parseScreen(raw);
    if (this.screen && diffScreen(this.id, this.screen, next, 1, 1) === null) return;
    this.screen = next;
    this.version += 1;
  }
}

interface Seen { screen: Screen | null; source: number; version: number; sentAt: number }
interface Sent { q: number; bytes: number; at: number; limited: boolean }

export interface ViewerStats { batches: number; bytes: number; window: number; minRttMs: number }

class Viewer {
  readonly stats: ViewerStats = { batches: 0, bytes: 0, window: 16 * 1024, minRttMs: Infinity };
  private readonly panes = new Map<string, Seen>();
  private focus = "";
  private readonly deflate = zlib.createDeflateRaw({ level: 6 });
  private readonly out: Buffer[] = [];
  private readonly inflight: Sent[] = [];
  private inflightBytes = 0;
  private seq = 0;
  private lastCut = 0;
  private minRttAt = 0;
  private busy = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private readonly gateway: ScreenGateway;
  private readonly socket: Duplex;

  constructor(gateway: ScreenGateway, socket: Duplex) {
    this.gateway = gateway;
    this.socket = socket;
    this.deflate.on("data", (chunk: Buffer) => this.out.push(chunk));
    this.deflate.on("error", () => this.close(WS_CLOSE_CODE.INTERNAL_ERROR));
  }

  watches(pane: string): boolean {
    return this.panes.has(pane);
  }

  message(text: string): void {
    const msg = JSON.parse(text) as Record<string, unknown>;
    if (msg.t === "ack") this.ack(Number(msg.q));
    else if (msg.t === "in" && typeof msg.p === "string" && typeof msg.d === "string") {
      this.gateway.input(msg.p, msg.d);
    } else if (msg.t === "watch" && Array.isArray(msg.panes)) {
      const want = new Set(msg.panes.map(String));
      for (const id of this.panes.keys()) if (!want.has(id)) this.panes.delete(id);
      for (const id of want) {
        if (!this.panes.has(id)) this.panes.set(id, { screen: null, source: -1, version: 0, sentAt: 0 });
      }
      this.focus = typeof msg.focus === "string" ? msg.focus : "";
      this.wake();
    } else if (msg.t === "hist" && typeof msg.p === "string") {
      void this.history(msg.p, Math.min(2000, Math.max(1, Number(msg.n) || 200)));
    }
  }

  private async history(pane: string, lines: number): Promise<void> {
    try {
      const screen = await this.gateway.readScreen(pane, lines);
      await this.send([], { p: pane, lines: screen.map(plainText) });
    } catch { /* The pane exited; its own update reports that. */ }
  }

  /** Run the send loop now, or once more if it is already running. */
  wake(): void {
    if (this.closed) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    void this.pump().catch(() => this.close(WS_CLOSE_CODE.INTERNAL_ERROR)).finally(() => {
      this.busy = false;
      if (this.again) { this.again = false; this.wake(); }
    });
  }

  private async pump(): Promise<void> {
    while (!this.closed) {
      const room = this.stats.window - this.inflightBytes;
      if (room <= 0) return; // The next ack wakes us, and we read the newest screen then.
      const now = performance.now();
      let nextAt = Infinity;
      const ready: Array<[string, Seen]> = [];
      for (const entry of this.panes) {
        const [id, seen] = entry;
        const source = this.gateway.source(id);
        if (!source.dirty && seen.source === source.version && !source.gone) continue;
        const gap = id === this.focus ? this.gateway.focusIntervalMs : this.gateway.backgroundIntervalMs;
        const at = seen.sentAt + gap;
        if (at <= now) ready.push(entry);
        else nextAt = Math.min(nextAt, at);
      }
      if (ready.length === 0) {
        if (nextAt < Infinity) this.wakeAt(nextAt - now);
        return;
      }
      ready.sort((a, b) =>
        Number(b[0] === this.focus) - Number(a[0] === this.focus) || a[1].sentAt - b[1].sentAt);
      // Background panes may fill half the window, so the focused pane never waits behind them.
      let budget = room;
      if (ready[0]![0] !== this.focus) budget = Math.floor(this.stats.window / 2) - this.inflightBytes;
      if (budget <= 0) return;
      await Promise.all(ready.map(([id]) => this.gateway.source(id).refresh()));
      const updates: Update[] = [];
      for (const [id, seen] of ready) {
        if (budget <= 0) break;
        const source = this.gateway.source(id);
        if (this.panes.get(id) !== seen) continue; // Unwatched during the read.
        seen.sentAt = now;
        if (source.gone) {
          updates.push({ p: id, b: 0, v: 0, x: true });
          this.panes.delete(id);
          continue;
        }
        if (!source.screen || seen.source === source.version) continue;
        const update = diffScreen(id, seen.screen, source.screen, seen.version, seen.version + 1);
        seen.source = source.version;
        if (!update) continue;
        seen.screen = source.screen;
        seen.version = update.v;
        updates.push(update);
        budget -= JSON.stringify(update).length >> 2; // Typical deflate ratio; acks correct it.
      }
      if (updates.length > 0) await this.send(updates);
    }
  }

  private wakeAt(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.wake(); }, Math.max(1, ms));
  }

  private async send(u: Update[], h?: { p: string; lines: string[] }): Promise<void> {
    const q = ++this.seq;
    this.deflate.write(`${JSON.stringify({ q, u, h })}\n`);
    await new Promise<void>((resolve) => this.deflate.flush(zlib.constants.Z_SYNC_FLUSH, resolve));
    if (this.closed || this.out.length === 0) return;
    const frame = encodeWsFrame(WS_OPCODE.BINARY, Buffer.concat(this.out.splice(0)));
    this.inflightBytes += frame.byteLength;
    this.inflight.push({
      q, bytes: frame.byteLength, at: performance.now(), limited: this.inflightBytes * 2 >= this.stats.window,
    });
    this.stats.batches += 1;
    this.stats.bytes += frame.byteLength;
    this.socket.write(frame);
  }

  /** Delay-based window: grow while acks return near the best RTT, shrink when they queue. */
  private ack(q: number): void {
    const now = performance.now();
    while (this.inflight.length > 0 && this.inflight[0]!.q <= q) {
      const sent = this.inflight.shift()!;
      this.inflightBytes -= sent.bytes;
      const rtt = now - sent.at;
      if (rtt <= this.stats.minRttMs || now - this.minRttAt > 10_000) {
        this.stats.minRttMs = rtt;
        this.minRttAt = now;
      }
      const target = this.stats.minRttMs * 1.25 + 10;
      if (rtt <= target) {
        if (sent.limited) this.stats.window = Math.min(512 * 1024, this.stats.window + sent.bytes);
      } else if (now - this.lastCut > rtt) {
        this.stats.window = Math.max(2048, this.stats.window * Math.max(0.5, target / rtt));
        this.lastCut = now;
      }
    }
    this.wake();
  }

  close(code: number = WS_CLOSE_CODE.NORMAL): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.deflate.close();
    this.gateway.drop(this);
    if (this.socket.writable) this.socket.end(encodeWsCloseFrame(code, ""));
    this.socket.destroy();
  }
}

export class ScreenGateway {
  readonly token: string;
  readonly server: http.Server;
  readonly focusIntervalMs: number;
  readonly backgroundIntervalMs: number;
  readonly viewers = new Set<Viewer>();
  private readonly sources = new Map<string, PaneSource>();
  private readonly settle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly options: GatewayOptions;
  /** Screen reads and input. Kept apart from output so neither waits behind a flood. */
  private readonly rpc: ZmuxClient;
  private readonly events: ZmuxClient;

  private constructor(options: GatewayOptions, rpc: ZmuxClient, events: ZmuxClient) {
    this.options = options;
    this.rpc = rpc;
    this.events = events;
    this.token = options.token || crypto.randomBytes(32).toString("hex");
    this.focusIntervalMs = options.focusIntervalMs ?? 16;
    this.backgroundIntervalMs = options.backgroundIntervalMs ?? 33;
    this.server = http.createServer(options.onRequest ?? ((_req, res) => { res.writeHead(404).end(); }));
    this.server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
    events.onNotification((n) => {
      const params = n.params as { pane_id?: string; session_id?: string };
      const pane = params.pane_id ?? params.session_id;
      if (pane) this.touch(pane);
    });
    const lost = () => { for (const v of [...this.viewers]) v.close(WS_CLOSE_CODE.GOING_AWAY); };
    rpc.onClose(lost);
    events.onClose(lost);
  }

  static async open(options: GatewayOptions): Promise<ScreenGateway> {
    const rpc = await ZmuxClient.connect({ socketPath: options.socketPath });
    const events = await ZmuxClient.connect({ socketPath: options.socketPath });
    const gateway = new ScreenGateway(options, rpc, events);
    await events.subscribeEvents(["*"]);
    return gateway;
  }

  source(id: string): PaneSource {
    let source = this.sources.get(id);
    if (!source) this.sources.set(id, (source = new PaneSource(this.rpc, id)));
    return source;
  }

  async readScreen(pane: string, scrollback: number): Promise<string[]> {
    const r = await this.rpc.call<{ lines: string[] }>(
      "session.screen", { sessionId: pane, includeScrollback: scrollback });
    return r.lines;
  }

  input(pane: string, text: string): void {
    this.rpc.send({ sessionId: pane, text }).catch(() => {});
  }

  private touch(pane: string): void {
    const source = this.sources.get(pane);
    if (!source) return;
    source.gone = false; // A respawned pane is live again.
    source.dirty = true;
    for (const viewer of this.viewers) if (viewer.watches(pane)) viewer.wake();
    // One read after output stops, in case a notification overtook the grid.
    if (!this.settle.has(pane)) {
      this.settle.set(pane, setTimeout(() => { this.settle.delete(pane); this.recheck(pane); }, 200));
    }
  }

  private recheck(pane: string): void {
    this.source(pane).dirty = true;
    for (const viewer of this.viewers) if (viewer.watches(pane)) viewer.wake();
  }

  drop(viewer: Viewer): void {
    this.viewers.delete(viewer);
  }

  private upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const refuse = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    const key = req.headers["sec-websocket-key"];
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
    const token = offered.find((p) => p.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length);
    if (!isOriginAllowed(req.headers.origin, this.options.allowOrigins)) return refuse("403 Forbidden");
    if (!verifyBearerToken(token, this.token)) return refuse("401 Unauthorized");
    if (typeof key !== "string") return refuse("400 Bad Request");
    if (this.viewers.size >= (this.options.maxViewers ?? 64)) return refuse("503 Service Unavailable");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${computeWebSocketAccept(key)}\r\n` +
        (offered.includes(PROTOCOL) ? `Sec-WebSocket-Protocol: ${PROTOCOL}\r\n` : "") + "\r\n");

    const viewer = new Viewer(this, socket);
    this.viewers.add(viewer);
    const frames = new WsFrameDecoder({ maxPayloadBytes: 1024 * 1024, requireMasked: true });
    const onData = (chunk: Uint8Array) => {
      try {
        for (const msg of frames.push(chunk)) {
          if (msg.opcode === WS_OPCODE.CLOSE) return viewer.close();
          if (msg.opcode === WS_OPCODE.PING) socket.write(encodeWsFrame(WS_OPCODE.PONG, msg.payload));
          if (msg.opcode === WS_OPCODE.TEXT) viewer.message(new TextDecoder().decode(msg.payload));
        }
      } catch {
        viewer.close(WS_CLOSE_CODE.PROTOCOL_ERROR);
      }
    };
    socket.on("data", onData);
    socket.on("close", () => viewer.close());
    socket.on("error", () => viewer.close());
    if (head.byteLength > 0) onData(head);
  }

  async listen(port: number, host = "127.0.0.1"): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, resolve);
    });
    return (this.server.address() as { port: number }).port;
  }

  async close(): Promise<void> {
    for (const v of [...this.viewers]) v.close(WS_CLOSE_CODE.GOING_AWAY);
    for (const t of this.settle.values()) clearTimeout(t);
    this.rpc.close();
    this.events.close();
    if (this.server.listening) await new Promise<void>((r) => this.server.close(() => r()));
  }
}
