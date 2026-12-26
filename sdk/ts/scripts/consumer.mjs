// Executed in a clean npm installation, outside the SDK checkout.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { ZmuxClient, NdjsonFrameParser, encodeBase64, decodeBase64 } from "@smithers/zmux";
import { ZmuxBridge } from "@smithers/zmux/bridge";
import { attachXterm } from "@smithers/zmux/xterm";

test("Node imports the ESM client", () => {
  assert.equal(typeof ZmuxClient.connect, "function");
  assert.match(import.meta.resolve("@smithers/zmux"), /\.js$/);
});

test("xterm adapter loads without installing a terminal implementation", () => {
  assert.equal(typeof attachXterm, "function");
});

test("CommonJS resolves the SDK when Node supports require(esm)", { skip: !process.features.require_module }, () => {
  const result = execFileSync(process.execPath, ["--input-type=commonjs", "-e",
    'console.log(typeof require("@smithers/zmux").ZmuxClient.connect)']);
  assert.equal(result.toString().trim(), "function");
});

test("binary payloads survive a sliced Buffer", () => {
  const bytes = Buffer.from([7, 0, 255, 128, 123, 9]).subarray(1, 5);
  assert.deepEqual(Buffer.from(decodeBase64(encodeBase64(bytes))), bytes);
});

test("streamed JSON survives every split including inside UTF-8 code points", () => {
  const wire = Buffer.from('{"data":"🦊"}\r\n{"done":true}\n');
  for (let i = 0; i <= wire.length; i++) {
    const parser = new NdjsonFrameParser();
    const lines = [...parser.push(wire.subarray(0, i)), ...parser.push(wire.subarray(i))];
    assert.deepEqual(lines.map(line => JSON.parse(line)), [{ data: "🦊" }, { done: true }]);
    assert.equal(parser.pendingBytes, 0);
  }
});

const bin = "./node_modules/.bin/zmux-ws";
test("npm bin launches with its shebang", () => {
  assert.match(execFileSync(bin, ["--help"], { encoding: "utf8" }), /zmux-ws \[options\]/);
});

test("npm bin rejects an invalid port before listening", () => {
  const result = spawnSync(bin, ["--port", "65536"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid --port value/);
});

async function bridgeFor(t) {
  const bridge = new ZmuxBridge({ port: 0, serveDemo: true, socketPath: "/tmp/zmux-absent-" + process.pid });
  await bridge.start();
  t.after(() => bridge.close());
  return bridge;
}

test("packaged bridge health distinguishes a missing daemon", async t => {
  const bridge = await bridgeFor(t);
  const res = await fetch(bridge.httpUrl + "/healthz");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, daemonReachable: false, activeWsClients: 0, activeSseClients: 0 });
});

test("packaged demo is served relative to the built module", async t => {
  const bridge = await bridgeFor(t);
  const res = await fetch(bridge.httpUrl + "/demo");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<html/i);
});

test("repeated startup returns the same reachable endpoint", async t => {
  const bridge = await bridgeFor(t);
  const original = bridge.httpUrl;
  const again = await bridge.start();
  assert.equal(again.httpUrl, original);
  assert.equal((await fetch(original + "/")).status, 200);
});
