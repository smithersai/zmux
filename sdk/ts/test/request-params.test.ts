import { expect, test } from "bun:test";
import { ZmuxClient, type RpcCallOptions } from "../src/client.ts";

// Capture the exact request at the transport boundary without starting a daemon.
const options = { timeoutMs: 0, signal: new AbortController().signal };
function request(method: string, expected: object, invoke: (client: ZmuxClient) => Promise<unknown>) {
  test(method + " " + JSON.stringify(expected), async () => {
    const client: ZmuxClient = Object.create(ZmuxClient.prototype);
    const calls: unknown[] = [];
    client.call = async <T>(name: string, params?: Record<string, unknown>, opts?: RpcCallOptions) => {
      calls.push([name, params, opts]);
      return {} as T;
    };
    await invoke(client);
    expect(calls).toEqual([[method, expected, options]]);
  });
}

const key = { sessionId: "s1", key: "C-a" };
request("session.sendKey", key, c => c.sendKey(key, options));
request("events.subscribe", { panes: [] }, c => c.subscribeEvents([], options));
const selection = { panes: ["p2", "p1"] };
request("events.subscribe", selection, c => c.subscribeEvents(selection, options));
const binding = { key: "x", table: "prefix", repeat: false, cmd: "kill-pane" };
request("key.bind", binding, c => c.bindKey(binding, options));
const dispatch = { key: "x", targetPaneId: "p1", table: "prefix" };
request("key.dispatch", dispatch, c => c.dispatchKey(dispatch, options));
const command = { target: "p1", command: "echo ok", timeoutMs: 0, captureOutput: false };
request("pane.exec", command, c => c.execPane(command, options));
const numeric = { paneId: "p1", signal: 0, group: false };
request("pane.signal", numeric, c => c.signalPane(numeric, options));
const named = { id: "p2", signal: "SIGUSR1", group: true };
request("pane.signal", named, c => c.signalPane(named, options));
const start = { target: "p1", action: "start", format: "asciicast-v2", path: "a.cast", maxBytes: 4096 } as const;
request("pane.record", start, c => c.recordPane(start, options));
const stop = { paneId: "p1", action: "stop" } as const;
request("pane.record", stop, c => c.recordPane(stop, options));
