/**
 * In-process model of one bottleneck link shared by many connections.
 *
 * Kernel socket buffers on loopback hide a slow link and flatter nobody, so the
 * servers under test write to a Duplex whose `writableLength` is exactly the
 * bytes the link has not yet carried. That is the best case for a byte stream:
 * the model adds no bufferbloat of its own.
 */
import crypto from "node:crypto";
import { Duplex } from "node:stream";
import type http from "node:http";
import zlib from "node:zlib";

import { WsFrameDecoder, encodeWsFrame, WS_OPCODE } from "../../../sdk/ts/src/ws-framing.ts";

const SEGMENT = 1460;
interface Chunk { data: Buffer; done: () => void }

export class Link {
  carried = 0;
  private readonly flows: LinkSocket[] = [];
  private readonly arriving: Array<{ at: number; run: () => void }> = [];
  private freeAt = 0;
  private stalledUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  readonly bitsPerSecond: number;
  readonly oneWayMs: number;
  constructor(bitsPerSecond: number, oneWayMs: number) {
    this.bitsPerSecond = bitsPerSecond;
    this.oneWayMs = oneWayMs;
  }

  /** Carry nothing for `ms`, like a train in a tunnel. */
  stall(ms: number): void {
    this.stalledUntil = performance.now() + ms;
  }

  /** Deliver in order, one propagation delay from now. */
  after(run: () => void): void {
    this.arriving.push({ at: performance.now() + this.oneWayMs, run });
    if (this.arriving.length === 1) this.deliver();
  }

  private deliver = (): void => {
    const now = performance.now();
    while (this.arriving.length > 0 && this.arriving[0]!.at <= now) this.arriving.shift()!.run();
    if (this.arriving.length > 0) setTimeout(this.deliver, Math.max(1, this.arriving[0]!.at - now));
  };

  add(flow: LinkSocket): void {
    this.flows.push(flow);
  }

  run = (): void => {
    if (this.timer) return;
    const now = performance.now();
    this.freeAt = Math.max(this.freeAt, this.stalledUntil, now - 2);
    while (this.freeAt <= now) {
      const i = this.flows.findIndex((f) => f.queue.length > 0);
      if (i < 0) return;
      const [flow] = this.flows.splice(i, 1);
      this.flows.push(flow!); // Round robin, one segment per turn.
      const sent = flow!.carry(SEGMENT);
      this.carried += sent;
      this.freeAt += (sent * 8000) / this.bitsPerSecond;
    }
    this.timer = setTimeout(() => { this.timer = null; this.run(); }, Math.max(1, this.freeAt - now));
  };
}

/** Server side of one connection. Client-side bytes arrive at `onBytes`. */
export class LinkSocket extends Duplex {
  queue: Chunk[] = [];
  onBytes: (data: Buffer) => void = () => {};
  onGone: () => void = () => {};
  private readonly link: Link;
  private readonly deflate: zlib.DeflateRaw | null = null;
  private readonly inflate: zlib.InflateRaw | null = null;

  constructor(link: Link, compress: boolean) {
    super();
    this.link = link;
    if (compress) {
      this.deflate = zlib.createDeflateRaw({ level: 6 });
      this.inflate = zlib.createInflateRaw();
      this.inflate.on("data", (d: Buffer) => this.onBytes(d));
    }
    link.add(this);
  }

  override _write(chunk: Buffer, _enc: string, cb: () => void): void {
    if (!this.deflate) return this.enqueue(chunk, cb);
    const parts: Buffer[] = [];
    const collect = (d: Buffer) => parts.push(d);
    this.deflate.on("data", collect);
    this.deflate.write(chunk);
    this.deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
      this.deflate!.off("data", collect);
      this.enqueue(Buffer.concat(parts), cb);
    });
  }

  private enqueue(data: Buffer, done: () => void): void {
    this.queue.push({ data, done });
    this.link.run();
  }

  carry(max: number): number {
    const head = this.queue[0]!;
    const part = head.data.subarray(0, max);
    head.data = head.data.subarray(part.length);
    this.link.after(() => { if (this.inflate) this.inflate.write(part); else this.onBytes(part); });
    if (head.data.length === 0) {
      this.queue.shift();
      setImmediate(head.done); // Asynchronous: the next write must not re-enter the send loop.
    }
    return part.length;
  }

  override _read(): void {}
  override _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    this.queue = [];
    this.onGone();
    cb(err);
  }

  /** Client to server. The uplink adds delay only: keystrokes are tiny. */
  up(data: Uint8Array): void {
    this.link.after(() => { if (!this.destroyed) this.push(Buffer.from(data)); });
  }
}

/** Browser-shaped WebSocket over a LinkSocket, talking to an unmodified http upgrade handler. */
export class LinkWebSocket {
  readyState = 0;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onclose: ((e: { code?: number; reason?: string }) => void) | null = null;
  private readonly socket: LinkSocket;
  private readonly frames = new WsFrameDecoder({ maxPayloadBytes: 64 * 1024 * 1024, requireMasked: false });
  private head = Buffer.alloc(0);

  constructor(server: http.Server, link: Link, path: string, protocols: string[], compress = false) {
    this.socket = new LinkSocket(link, compress);
    this.socket.onBytes = (d) => this.bytes(d);
    this.socket.onGone = () => this.gone();
    const req = {
      url: path,
      method: "GET",
      headers: {
        host: "localhost", upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13",
        "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        "sec-websocket-protocol": protocols.join(", "),
      },
    };
    setTimeout(() => server.emit("upgrade", req, this.socket, Buffer.alloc(0)), link.oneWayMs);
  }

  private gone(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" });
  }

  private bytes(data: Buffer): void {
    if (this.readyState === 0) {
      this.head = Buffer.concat([this.head, data]);
      const end = this.head.indexOf("\r\n\r\n");
      if (end < 0) return;
      const status = this.head.subarray(0, end).toString();
      if (!status.startsWith("HTTP/1.1 101")) throw new Error(status);
      data = this.head.subarray(end + 4);
      this.readyState = 1;
      this.onopen?.({});
    }
    if (data.length === 0 || this.readyState !== 1) return;
    for (const m of this.frames.push(data)) {
      if (m.opcode === WS_OPCODE.TEXT) this.onmessage?.({ data: Buffer.from(m.payload).toString() });
      else if (m.opcode === WS_OPCODE.BINARY) this.onmessage?.({ data: m.payload });
      else if (m.opcode === WS_OPCODE.CLOSE) this.close();
    }
  }

  send(text: string): void {
    this.socket.up(encodeWsFrame(WS_OPCODE.TEXT, Buffer.from(text), { mask: crypto.randomBytes(4) }));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.socket.destroy();
  }
}
