/** Viewer side of the PORT-4244 screen protocol. Runs in browsers, Node and Bun. */
import { applyUpdate, type Screen, type Update } from "./screen.ts";

export interface SyncClientOptions {
  /** Send one JSON control message to the gateway. */
  send(message: string): void;
  onUpdate?(pane: string, next: Screen, prev: Screen | null, update: Update): void;
  onExit?(pane: string): void;
  onHistory?(pane: string, lines: string[]): void;
  onError?(error: Error): void;
}

interface Batch { q: number; u: Update[]; h?: { p: string; lines: string[] } }

export class SyncClient {
  readonly screens = new Map<string, Screen>();
  private readonly versions = new Map<string, number>();
  private readonly options: SyncClientOptions;
  private readonly inflate = new DecompressionStream("deflate-raw");
  private readonly writer = this.inflate.writable.getWriter();
  private failed = false;

  constructor(options: SyncClientOptions) {
    this.options = options;
    void this.read();
  }

  /** Feed one binary WebSocket message. */
  receive(data: Uint8Array): void {
    if (this.failed) return;
    this.writer.write(data as Uint8Array<ArrayBuffer>).catch((e) => this.fail(e));
  }

  watch(panes: string[], focus?: string): void {
    this.options.send(JSON.stringify({ t: "watch", panes, focus }));
  }

  input(pane: string, text: string): void {
    this.options.send(JSON.stringify({ t: "in", p: pane, d: text }));
  }

  /** Ask for scrollback. State sync never sends history that nobody asked for. */
  history(pane: string, lines: number): void {
    this.options.send(JSON.stringify({ t: "hist", p: pane, n: lines }));
  }

  close(): void {
    this.failed = true;
    this.writer.abort().catch(() => {});
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  private async read(): Promise<void> {
    const reader = this.inflate.readable.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) this.apply(JSON.parse(line) as Batch);
      }
    } catch (e) {
      this.fail(e);
    }
  }

  private apply(batch: Batch): void {
    for (const u of batch.u) {
      if (u.x) {
        this.screens.delete(u.p);
        this.versions.delete(u.p);
        this.options.onExit?.(u.p);
        continue;
      }
      const prev = this.screens.get(u.p) ?? null;
      const next = applyUpdate(prev, this.versions.get(u.p) ?? 0, u);
      this.screens.set(u.p, next);
      this.versions.set(u.p, u.v);
      this.options.onUpdate?.(u.p, next, prev, u);
    }
    if (batch.h) this.options.onHistory?.(batch.h.p, batch.h.lines);
    this.options.send(JSON.stringify({ t: "ack", q: batch.q }));
  }
}
