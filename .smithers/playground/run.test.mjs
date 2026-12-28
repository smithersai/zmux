import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { executePlaygroundRequest, simulateRingBuffer, simulateSessionTrace } from "./run.mjs"

const here = dirname(fileURLToPath(import.meta.url))

test("daemon.ping returns protocol version 0.5.3", () => {
  const out = executePlaygroundRequest({
    mode: "rpc",
    frame: '{"jsonrpc":"2.0","id":1,"method":"daemon.ping"}'
  })
  assert.equal(out.ok, true)
  assert.equal(out.response.result.version, "0.5.3")
})

test("v0.5.0 agent-native methods validate cleanly", () => {
  for (const method of ["session.screen", "pane.wait", "pane.exec", "pane.signal", "pane.record", "client.setMode"]) {
    const out = executePlaygroundRequest({
      mode: "rpc",
      frame: JSON.stringify({ jsonrpc: "2.0", id: 99, method, params: { paneId: "pane-1" } })
    })
    assert.equal(out.ok, true, `expected ${method} to validate`)
  }
})

test("malformed JSON returns -32700 parse error", () => {
  const out = executePlaygroundRequest({
    mode: "rpc",
    frame: '{"jsonrpc":"2.0","id":1,"method":'
  })
  assert.equal(out.ok, false)
  assert.equal(out.response.error.code, -32700)
  assert.equal(out.response.error.data.kind, "parse")
})

test("DuplicateSessionName maps to -32000 conflict", () => {
  const out = executePlaygroundRequest({
    mode: "rpc",
    frame: '{"jsonrpc":"2.0","id":7,"method":"session.create","params":{"id":"duplicate"}}'
  })
  assert.equal(out.ok, false)
  assert.equal(out.response.error.code, -32000)
  assert.equal(out.response.error.data.kind, "conflict")
})

test("events.subscribe returns pane_output notification with offset and generation", () => {
  const out = executePlaygroundRequest({
    mode: "rpc",
    frame: '{"jsonrpc":"2.0","id":4,"method":"events.subscribe","params":{"panes":["*"]}}'
  })
  assert.equal(out.ok, true)
  assert.equal(out.notifications.length, 1)
  assert.equal(out.notifications[0].method, "pane_output")
  assert.equal(out.notifications[0].params.generation, 1)
})

test("ring buffer evicts oldest bytes beyond capacity", () => {
  const res = simulateRingBuffer({ capacity: 10, chunks: ["123456", "7890abcd"] })
  assert.equal(res.totalBytesWritten, 14)
  assert.equal(res.retainedBytes, 10)
  assert.equal(res.evictedBytes, 4)
  assert.equal(res.replayText, "567890abcd")
})

test("index.html CSP script-src and style-src SHA-256 hashes match inline blocks exactly", () => {
  const html = readFileSync(join(here, "index.html"), "utf8")
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/)
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(styleMatch, "missing <style> block")
  assert.ok(scriptMatch, "missing <script> block")

  const styleHash = createHash("sha256").update(styleMatch[1], "utf8").digest("base64")
  const scriptHash = createHash("sha256").update(scriptMatch[1], "utf8").digest("base64")

  assert.ok(html.includes(`style-src 'sha256-${styleHash}'`), `CSP style-src hash mismatch; expected sha256-${styleHash}`)
  assert.ok(html.includes(`script-src 'sha256-${scriptHash}'`), `CSP script-src hash mismatch; expected sha256-${scriptHash}`)
  assert.ok(!/\sstyle=/.test(html), "inline style= attributes violate strict style-src hash CSP")
})

test("simulateSessionTrace runs 6-step lifecycle with monotonic offsets and generation bump", () => {
  const trace = simulateSessionTrace({ sessionId: "demo", command: "/bin/sh", input: "echo zmux-ok" })
  assert.equal(trace.steps.length, 6)
  assert.equal(trace.steps[0].method, "session.create")
  assert.equal(trace.steps[1].method, "client.attach")
  assert.equal(trace.steps[2].method, "session.send")
  assert.equal(trace.steps[3].method, "session.capture")
  assert.equal(trace.steps[4].method, "pane.respawn")
  assert.equal(trace.steps[5].method, "session.terminate")
  assert.equal(trace.notifications[0].params.offset, trace.replayEndOffset)
  assert.equal(trace.notifications[0].params.generation, 1)
  assert.equal(trace.notifications[1].params.generation, 2)
  assert.equal(trace.finalGeneration, 2)
})

test("executePlaygroundRequest supports session_trace mode with D1-D6 notes", () => {
  const out = executePlaygroundRequest({ mode: "session_trace", sessionId: "work", input: "echo hi" })
  assert.equal(out.ok, true)
  assert.equal(out.mode, "session_trace")
  assert.equal(out.notifications.length, 3)
  assert.ok(out.notes.length >= 3)
})

// Exercise the shipped inline script with just the DOM fields its rendering uses.
function playground() {
  const html = readFileSync(join(here, "index.html"), "utf8")
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
  const fields = {}
  const document = {
    documentElement: { dataset: {} },
    querySelectorAll: () => [],
    createElement: () => ({}),
    getElementById: id => fields[id] ??= { value: "", addEventListener() {}, replaceChildren() {}, appendChild() {} }
  }
  const window = {}
  const ui = { document, window, parent: window, TextEncoder, TextDecoder, atob, btoa }
  runInNewContext(script, ui)
  return { ui, fields }
}

test("local and runner replay retain the same byte suffix even across split UTF-8 characters", () => {
  const { ui } = playground()
  for (const chunks of [[], ["ééééé"], ["🍇", "1234567"], ["a", "b", "🌕🌕🌕"], ["\ufeff", "abc"]]) {
    for (const capacity of [8, 9, 10]) {
      const input = { mode: "ringbuffer", capacity, chunks }
      const bytes = Buffer.from(chunks.join(""))
      const tail = bytes.subarray(-capacity)
      const local = ui.localExec(input)
      const runner = simulateRingBuffer(input)
      for (const replay of [local.response, runner]) {
        assert.equal(replay.totalBytesWritten, bytes.length)
        assert.equal(replay.replayEndOffset, bytes.length)
        assert.equal(replay.retainedBytes, tail.length)
        assert.equal(replay.evictedBytes, bytes.length - tail.length)
        assert.equal(replay.replayText, tail.toString("utf8"))
        assert.equal(replay.replayBase64, tail.toString("base64"))
      }
      assert.deepEqual(JSON.parse(JSON.stringify(local.notifications)), runner.notifications)
    }
  }
})

test("replay separates nonempty lines without adding bytes and rejects more than 64 chunks", () => {
  const { ui, fields } = playground()
  fields.mode.value = "ringbuffer"
  fields.capacity.value = "10"
  fields.chunks.value = "123456\n\n7890abcd\n"
  ui.executeCurrent()
  assert.equal(fields["replay-out"].textContent, "567890abcd")
  assert.equal(JSON.parse(fields["notif-out"].textContent)[1].params.offset, 6)
  fields.chunks.value = "x\n".repeat(64)
  ui.executeCurrent()
  assert.equal(JSON.parse(fields["response-out"].textContent).totalBytesWritten, 64)
  fields.chunks.value += "y"
  ui.executeCurrent()
  assert.equal(fields["result-card"].hidden, true)
  assert.match(fields.status.textContent, /64/)
})

test("notifications display no response, while requests retain their IDs and conflict frames", () => {
  const { ui, fields } = playground()
  for (const method of ["daemon.ping", "session.create", "pane.respawn", "unknown"]) {
    for (const id of [undefined, null, 0]) {
      const frame = JSON.stringify({ jsonrpc: "2.0", method, params: { id: "duplicate" }, id })
      const local = ui.localExec({ frame })
      const runner = executePlaygroundRequest({ frame })
      assert.equal(local.ok, runner.ok)
      ui.paint(local)
      if (id === undefined) {
        assert.equal(local.response, null)
        assert.match(fields["response-out"].textContent, /^No response/)
      } else {
        assert.equal(local.response.id, id)
        assert.equal(local.response.error?.message, runner.response.error?.message)
      }
    }
  }
})

test("only the latest pending playground reply is displayed, exactly once", () => {
  const { ui, fields } = playground()
  const sent = []
  const port = { postMessage: request => sent.push(request) }
  ui.connectPort(port)
  fields.mode.value = "rpc"
  fields.frame.value = '{"jsonrpc":"2.0","id":1,"method":"daemon.ping"}'
  ui.executeCurrent()
  fields.mode.value = "ringbuffer"
  fields.chunks.value = "hello"
  ui.executeCurrent()
  const reply = ({ id, params }) => port.onmessage({ data: { id, result: executePlaygroundRequest(params) } })
  reply(sent[0])
  assert.equal(fields["result-card"].hidden, true)
  reply(sent[1])
  reply(sent[0])
  assert.equal(fields["replay-out"].textContent, "hello")
  assert.equal(JSON.parse(fields["notif-out"].textContent).length, 1)
  reply({ ...sent[0], id: sent[1].id })
  assert.equal(fields["replay-out"].textContent, "hello")
  ui.executeCurrent()
  fields.chunks.value = "x\n".repeat(65)
  ui.executeCurrent()
  reply(sent[2])
  assert.equal(sent.length, 3)
  assert.equal(fields["result-card"].hidden, true)
  assert.match(fields.status.textContent, /64/)
})
