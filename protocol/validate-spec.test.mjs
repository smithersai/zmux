import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  extractErrorKinds,
  extractProtocolNotifications,
  extractServerMethods,
  resolveJsonPointer,
  validateSpec,
} from "./validate-spec.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const realSpecPath = path.join(here, "openrpc.json");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zmux-openrpc-test-"));
}

test("canonical protocol/openrpc.json validates cleanly against Zig server sources", () => {
  const result = validateSpec({ repoRoot, specPath: realSpecPath });
  assert.equal(result.ok, true, `unexpected validation errors:\n${result.errors.join("\n")}`);
  assert.ok(result.stats.methods >= 39);
  assert.ok(result.stats.notifications >= 13);
  assert.equal(result.stats.serverMethodsChecked, 39);
  assert.equal(result.stats.sourceNotificationsChecked, 13);
  assert.equal(result.stats.sourceErrorKindsChecked, 11);
});

test("extractServerMethods discovers modularized src/server/*.zig dispatch files", () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, "src", "server"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "server", "dispatch.zig"),
      `
      pub fn dispatch(req: anytype) !void {
          if (std.mem.eql(u8, req.method, "daemon.ping")) return;
          if (std.mem.eql(u8, req.method, "session.screen")) return;
      }
      test "ignores test methods" {
          if (std.mem.eql(u8, req.method, "bogus.testMethod")) return;
      }
      `,
    );
    const methods = extractServerMethods(tmp);
    assert.deepEqual(methods, ["daemon.ping", "session.screen"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateSpec fails when Zig server dispatches an undocumented method", () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, "src", "server"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "server", "dispatch.zig"),
      `
      pub fn dispatch(req: anytype) !void {
          if (std.mem.eql(u8, req.method, "daemon.ping")) return;
          if (std.mem.eql(u8, req.method, "pane.undocumentedFutureRpc")) return;
      }
      `,
    );
    fs.writeFileSync(
      path.join(tmp, "src", "protocol.zig"),
      fs.readFileSync(path.join(repoRoot, "src", "protocol.zig"), "utf8"),
    );

    const result = validateSpec({ repoRoot: tmp, specPath: realSpecPath });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.includes("pane.undocumentedFutureRpc")),
      `expected missing method error, got: ${result.errors.join("; ")}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateSpec fails on broken $ref pointers", () => {
  const tmp = makeTempDir();
  try {
    const spec = JSON.parse(fs.readFileSync(realSpecPath, "utf8"));
    spec.methods[0].result.schema = { $ref: "#/components/schemas/DoesNotExist" };
    const brokenPath = path.join(tmp, "openrpc.json");
    fs.writeFileSync(brokenPath, JSON.stringify(spec, null, 2));

    const result = validateSpec({ repoRoot, specPath: brokenPath });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("DoesNotExist")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateSpec fails when a required v0.4.0 method or error kind is removed", () => {
  const tmp = makeTempDir();
  try {
    const spec = JSON.parse(fs.readFileSync(realSpecPath, "utf8"));
    spec.methods = spec.methods.filter((m) => m.name !== "command.exec");
    spec.components.schemas.ErrorKind.enum = spec.components.schemas.ErrorKind.enum.filter(
      (k) => k !== "conflict",
    );
    const brokenPath = path.join(tmp, "openrpc.json");
    fs.writeFileSync(brokenPath, JSON.stringify(spec, null, 2));

    const result = validateSpec({ repoRoot, specPath: brokenPath });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("command.exec")));
    assert.ok(result.errors.some((e) => e.includes("conflict")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractProtocolNotifications and extractErrorKinds read real Zig sources accurately", () => {
  const notifs = extractProtocolNotifications(repoRoot);
  assert.ok(notifs.includes("pane_output"));
  assert.ok(notifs.includes("client_switched"));
  assert.ok(notifs.includes("pane_title_changed"));
  assert.equal(notifs.length, 13);

  const kinds = extractErrorKinds(repoRoot);
  assert.ok(kinds.includes("not_found"));
  assert.ok(kinds.includes("spawn_failed"));
  assert.equal(kinds.length, 11);
});

test("resolveJsonPointer rejects external and malformed refs", () => {
  const doc = { components: { schemas: { Ok: { type: "object" } } } };
  assert.equal(resolveJsonPointer(doc, "#/components/schemas/Ok").ok, true);
  assert.equal(resolveJsonPointer(doc, "#/components/schemas/Missing").ok, false);
  assert.equal(resolveJsonPointer(doc, "https://example.com/schema.json").ok, false);
});

test("closed OpenRPC shapes accept screen, capture, resume and recording wire fixtures", () => {
  const doc = JSON.parse(fs.readFileSync(realSpecPath, "utf8"));
  const resolve = (s) => s.$ref ? resolveJsonPointer(doc, s.$ref).value : s;
  // Check the vocabulary used by these fixtures, including nested closed objects.
  function accepts(schema, value) {
    const s = resolve(schema);
    if (s.oneOf) return s.oneOf.filter((option) => accepts(option, value)).length === 1;
    const type = value === null ? "null" : Array.isArray(value) ? "array" :
      Number.isInteger(value) ? "integer" : typeof value;
    if (s.type && ![s.type].flat().includes(type)) return false;
    if (s.enum && !s.enum.includes(value)) return false;
    if ("const" in s && value !== s.const) return false;
    if (type === "integer" && (value < s.minimum || value > s.maximum)) return false;
    if (type === "array") return value.every((item) => accepts(s.items, item));
    if (type !== "object") return true;
    if (s.required?.some((key) => !Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(([key, v]) => s.properties[key] ?
      accepts(s.properties[key], v) : s.additionalProperties !== false);
  }
  function result(name, value) {
    const method = doc.methods.find((m) => m.name === name);
    assert.ok(accepts(method.result.schema, value), name);
    assert.ok(!accepts(method.result.schema, { ...value, undeclared: true }), name);
  }
  const paneId = "pane-1";
  const cells = [[{ char: "A", width: 1, fg: null, bg: { kind: "indexed", index: 4 } }]];
  result("session.capture", { sessionId: paneId, text: "A", textBase64: "QQ==", cells });
  result("session.capture", { sessionId: paneId, text: "", textBase64: "" });
  result("client.attach", {
    clientId: "client-1", sessionId: "session-1", windowId: "win-1", paneId, rows: 24, cols: 80,
    created: false, exited: false, exitCode: null, signal: null, generation: 1,
    replayBase64: "QQ==", replayStartOffset: 10, replayEndOffset: 11, replayMode: "raw",
    readOnly: true, resumed: true, truncated: true,
  });
  result("session.screen", {
    paneId, generation: 1, semanticStatus: "running", rows: 1, cols: 1,
    cursor: { row: 0, col: 0, visible: true }, altScreen: false, title: "", cwd: null,
    promptState: "running", lastCommandExitCode: null, commandSeq: 1, agentStatus: "unknown",
    modes: {
      decckm: false, origin: false, autowrap: true, cursorVisible: true, altScreen: false,
      mouseMode: "none", mouseSgr: false, focusEvents: false, bracketedPaste: false,
      syncOutput: false, insertMode: false, linefeedMode: false, kittyKeyboardFlags: 0,
    },
    text: "A", lines: ["A"], cells, ansiRestore: "A",
  });
  result("pane.record", { paneId, format: "asciicast-v2", asciicast: '{"version":2}\n' });
  result("pane.record", {
    paneId, format: "asciicast-v2", recording: false, fileState: "full",
    path: "/tmp/session.cast", bytesWritten: 128, startedAtMs: 123,
  });
  for (const [name, params] of [
    ["session.info", { targetPaneId: paneId }],
    ["session.screen", { paneId, includeScrollback: 2, includeCells: true, includeAnsiRestore: true }],
    ["session.capture", { sessionId: paneId, lines: 0, format: "cells" }],
    ["client.attach", { target: "work", replayMode: "vt", resizePolicy: "fixed" }],
    ["pane.wait", { paneId, commandDone: true, foregroundReturn: true, timeoutMs: 900000 }],
    ["session.resize", { paneId, clientId: "client-1", rows: 24, cols: 512 }],
    ["pane.record", { paneId, action: "export" }],
  ]) {
    const descriptors = doc.methods.find((m) => m.name === name).params.map(resolve);
    for (const [key, value] of Object.entries(params)) {
      assert.ok(accepts(descriptors.find((p) => p.name === key).schema, value), name + "." + key);
    }
  }
});
