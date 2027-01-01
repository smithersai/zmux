/** Timing cases a real daemon only produces by luck, against a scripted one. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { PaneLog, PaneLogError, type Connector, type PaneLogOptions } from "../src/log.ts"

const truth = Buffer.from("abcdefghijklmnopqrstuvwxyz")

function scripted(options: PaneLogOptions = {}) {
  let push: (message: object) => void = () => undefined
  const attaches: Record<string, unknown>[] = []
  const state = { end: 10, attaches, sent: (_: object) => undefined as void }
  const connector: Connector = async (events) => {
    push = (message) => events.data(Buffer.from(`${JSON.stringify(message)}\n`))
    return {
      close: () => undefined,
      send(line) {
        const { id, method, params } = JSON.parse(line)
        const reply = (result: object) => queueMicrotask(() => push({ id, result }))
        if (method === "session.info") reply({ id: "p" })
        else if (method === "client.attach") {
          attaches.push(params)
          const start = Math.min(params.resumeFromOffset, state.end)
          reply({
            clientId: `c${attaches.length}`,
            paneId: "p",
            generation: 1,
            replayStartOffset: start,
            replayEndOffset: state.end,
            replayBase64: truth.subarray(start, state.end).toString("base64"),
            exited: false,
            exitCode: null,
            signal: null
          })
        } else reply({ ok: true })
      }
    }
  }
  const log = new PaneLog(connector, { heartbeatMs: 0, idleVerifyMs: 0, ...options })
  const output = (from: number, to: number) =>
    push({
      method: "pane_output",
      params: { pane_id: "p", generation: 1, offset: from, data_base64: truth.subarray(from, to).toString("base64") }
    })
  const read = async (records: AsyncIterator<unknown>, to: number) => {
    let text = ""
    while (text.length < to) {
      const { value } = (await records.next()) as { value: { bytes: Uint8Array } }
      text += Buffer.from(value.bytes).toString()
    }
    return text
  }
  return { log, output, read, state, notify: (m: object) => push(m) }
}

test("output overlapping the replay is trimmed, repeats are dropped", async () => {
  const { log, output, read } = scripted()
  const records = log.follow("p")
  assert.equal(await read(records, 10), "abcdefghij")
  output(4, 9)
  output(7, 14)
  output(7, 14)
  output(14, 16)
  assert.equal(await read(records, 6), "klmnop")
  log.close()
})

test("a hole is filled from the daemon before later bytes are delivered", async () => {
  const { log, output, read, state } = scripted()
  const records = log.follow("p")
  await read(records, 10)
  state.end = 20
  output(15, 20)
  assert.equal(await read(records, 10), "klmnopqrst")
  assert.equal(state.attaches.at(-1)!.resumeFromOffset, 10)
  assert.equal(log.stats.holes, 1)
  log.close()
})

test("a tail dropped just before the pane goes quiet is found, with or without a notice", async () => {
  for (const announced of [true, false]) {
    const { log, output, read, state, notify } = scripted({ idleVerifyMs: announced ? 0 : 30 })
    const records = log.follow("p")
    await read(records, 10)
    output(10, 12)
    assert.equal(await read(records, 2), "kl")
    state.end = 26
    const params = { pane_id: "p", generation: 1, dropped_bytes: 14, resume_offset: 26 }
    if (announced) notify({ method: "pane_output_dropped", params })
    assert.equal(await read(records, 14), "mnopqrstuvwxyz")
    log.close()
  }
})

test("a cursor the daemon has never reached is refused", async () => {
  const { log } = scripted()
  const records = log.follow("p", { from: { generation: 1, offset: 99 } })
  await assert.rejects(records.next(), (e) => e instanceof PaneLogError && e.kind === "protocol")
})
