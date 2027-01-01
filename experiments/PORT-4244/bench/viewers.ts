/** The three designs under comparison, behind one interface. */
import type http from "node:http";
import xterm from "@xterm/headless";

import { PaneStreamReconciler } from "../../../sdk/ts/src/attached-pane.ts";
import type { ZmuxBridge } from "../../../sdk/ts/src/bridge.ts";
import type { AttachResult, PaneOutputParams } from "../../../sdk/ts/src/types.ts";
import { attachXterm } from "../../../sdk/ts/src/xterm.ts";
import { SyncClient } from "../src/client.ts";
import type { ScreenGateway } from "../src/gateway.ts";
import { updateToAnsi } from "../src/screen.ts";
import { LinkWebSocket, type Link } from "./link.ts";

export interface PaneView {
  /** Text rows as this viewer's user sees them. */
  rows(): string[];
  type(text: string): void;
}
export interface Fleet { views: PaneView[]; notes(): Record<string, number>; close(): void }

const ROWS = 24, COLS = 80;
const newTerm = () => new xterm.Terminal({ rows: ROWS, cols: COLS, allowProposedApi: true, scrollback: 1000 });
type Term = ReturnType<typeof newTerm>;

function termRows(term: Term): string[] {
  const b = term.buffer.active;
  return Array.from({ length: ROWS }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) ?? "");
}

const serverOf = (b: ZmuxBridge) => (b as unknown as { server: http.Server }).server;
const auth = (token: string) => ["zmux-v1", `zmux-token.${token}`];

/** Today's design: unmodified ZmuxBridge and attachXterm, one connection per pane. */
export function today(bridge: ZmuxBridge, link: Link, panes: string[]): Fleet {
  let dropNotices = 0;
  const all = panes.map((pane) => {
    const term = newTerm();
    const handle = attachXterm(term, {
      url: "ws://localhost/ws", token: bridge.token, target: pane, replayMode: "ansi_restore",
      onDropped: () => { dropNotices += 1; },
      webSocketFactory: () => new LinkWebSocket(serverOf(bridge), link, "/ws", auth(bridge.token)),
    });
    return { term, handle };
  });
  return {
    views: all.map(({ term, handle }) => ({
      rows: () => termRows(term),
      type: (text) => { void handle.send(text).catch(() => {}); },
    })),
    notes: () => ({ dropNotices }),
    close: () => { for (const a of all) { a.handle.dispose(); a.term.dispose(); } },
  };
}

/**
 * Best improvement that keeps the byte stream: a small bridge buffer, a deflated
 * connection, and a client that notices offset gaps and re-attaches with
 * `replayMode: "ansi_restore"` to repair the screen. The bridge sheds output
 * without a notice, so the client also asks for the end offset once output goes
 * quiet; otherwise a lost tail would never be noticed.
 */
export function improved(bridge: ZmuxBridge, link: Link, panes: string[]): Fleet {
  let repairs = 0;
  const all = panes.map((pane) => {
    const term = newTerm();
    const ws = new LinkWebSocket(serverOf(bridge), link, "/ws", auth(bridge.token), true);
    let stream = new PaneStreamReconciler();
    let id = 0;
    let attachId = 0;
    let clientId = "";
    let live = false;
    let held: PaneOutputParams[] = [];
    let probeId = 0;
    let quiet: ReturnType<typeof setTimeout> | null = null;
    const probeWhenQuiet = () => {
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => {
        if (live && ws.readyState === 1) probeId = rpc("client.attach", { paneId: pane, replayMode: "none" });
      }, 250);
    };
    const rpc = (method: string, params: unknown) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }));
      return id;
    };
    const attach = () => {
      live = false;
      held = [];
      attachId = rpc("client.attach", { paneId: pane, rows: ROWS, cols: COLS, replayMode: "ansi_restore" });
    };
    const output = (p: PaneOutputParams) => {
      if (p.pane_id !== pane) return;
      if (stream.nextOffset !== null && p.offset > stream.nextOffset) {
        repairs += 1; // Bytes are missing: anything written now would corrupt the screen.
        attach();
        return;
      }
      const bytes = stream.applyOutput(p);
      if (bytes.byteLength > 0) term.write(bytes);
      probeWhenQuiet();
    };
    ws.onopen = attach;
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data as string);
      if (msg.id === attachId && msg.result) {
        const result = msg.result as AttachResult;
        if (clientId) rpc("client.detach", { clientId });
        clientId = result.clientId;
        stream = new PaneStreamReconciler();
        term.reset();
        term.write(stream.applyAttach(result).bytes);
        live = true;
        const queue = held;
        held = [];
        for (const p of queue) if (live) output(p);
        probeWhenQuiet();
      } else if (msg.id === probeId && msg.result) {
        rpc("client.detach", { clientId: msg.result.clientId });
        if (live && msg.result.replayEndOffset > (stream.nextOffset ?? 0)) { repairs += 1; attach(); }
      } else if (msg.method === "pane_output") {
        if (live) output(msg.params); else held.push(msg.params);
      } else if (msg.method === "pane_output_dropped" && live) {
        repairs += 1;
        attach();
      }
    };
    return { term, ws, rpc, pane };
  });
  return {
    views: all.map(({ term, rpc, pane }) => ({
      rows: () => termRows(term),
      type: (text) => { rpc("session.send", { sessionId: pane, text }); },
    })),
    notes: () => ({ repairs }),
    close: () => { for (const a of all) { a.ws.close(); a.term.dispose(); } },
  };
}

/** Candidate: one connection for every pane, screens instead of bytes, painted on the same xterm.js. */
export function candidate(gateway: ScreenGateway, link: Link, panes: string[]): Fleet {
  const ws = new LinkWebSocket(gateway.server, link, "/", ["zmux-screen-v0", `zmux-token.${gateway.token}`]);
  const terms = new Map(panes.map((p) => [p, newTerm()] as const));
  let errors = 0;
  const client = new SyncClient({
    send: (m) => { if (ws.readyState === 1) ws.send(m); },
    onUpdate: (pane, next, prev, u) => terms.get(pane)!.write(updateToAnsi(prev, next, u)),
    onError: (e) => { errors += 1; console.error("sync client:", e.message); },
  });
  ws.onopen = () => client.watch(panes, panes[0]);
  ws.onmessage = (e) => client.receive(e.data as Uint8Array);
  return {
    views: panes.map((pane) => ({
      rows: () => termRows(terms.get(pane)!),
      type: (text) => client.input(pane, text),
    })),
    notes: () => {
      const s = [...gateway.viewers][0]?.stats;
      return { errors, batches: s?.batches ?? 0, windowBytes: Math.round(s?.window ?? 0) };
    },
    close: () => { client.close(); ws.close(); for (const t of terms.values()) t.dispose(); },
  };
}
