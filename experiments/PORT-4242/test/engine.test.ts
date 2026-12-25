import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { judge, sleep, startDaemon, startPane, startProxy, type Daemon } from "../bench/harness.ts"
import { LineSplitter } from "../src/bytes.ts"
import { unixConnector } from "../src/connectors.ts"
import { follow, make } from "../src/effect.ts"
import { PaneLog, PaneLogError, placeCapture, type LogRecord } from "../src/log.ts"

let daemon: Daemon
before(async () => {
  daemon = await startDaemon()
})
after(() => daemon.stop())

async function drain(records: AsyncIterable<LogRecord>, until?: (r: LogRecord) => boolean) {
  const parts: Uint8Array[] = []
  const other: Exclude<LogRecord, { kind: "bytes" }>[] = []
  let at = -1
  for await (const r of records) {
    if (r.kind === "bytes") {
      if (at >= 0) assert.equal(r.offset, at, "offsets are contiguous")
      at = r.next.offset
      parts.push(r.bytes)
    } else {
      at = r.next.offset
      other.push(r)
    }
    if (until?.(r)) break
  }
  return { bytes: Buffer.concat(parts), other }
}

const mib = 1024 * 1024

test("line splitter: every split point of a multibyte frame gives the same lines", () => {
  const input = Buffer.from('{"a":"caf\u00e9 \u{1F680}"}\n\n{"b":1}\n')
  for (let i = 0; i <= input.length; i += 1) {
    const lines: string[] = []
    const splitter = new LineSplitter()
    splitter.push(input.subarray(0, i), (l) => lines.push(l))
    splitter.push(input.subarray(i), (l) => lines.push(l))
    assert.deepEqual(lines, ['{"a":"caf\u00e9 \u{1F680}"}', '{"b":1}'])
  }
  assert.throws(() => new LineSplitter(4).push(Buffer.from("12345"), () => undefined))
})

test("capture placement: unique, agreeing, ambiguous, out of reach", () => {
  const truth = Buffer.from("abcdefghijklmnopqrstuvwxyz")
  const place = (from: number, to: number, hi: number) =>
    placeCapture(truth.subarray(from, to), truth.subarray(15, 20), 15, hi, 2)
  assert.deepEqual(place(4, 22, 24), { offset: 4, bytes: truth.subarray(4, 15) })
  assert.equal(place(17, 22, 24), "unavailable")

  // Every placement says "z", so the unknown shift does not matter.
  const same = Buffer.alloc(40, "z")
  const agree = placeCapture(same.subarray(0, 28), same.subarray(0, 5), 20, 30, 5)
  assert.ok(typeof agree === "object" && Buffer.from(agree.bytes).equals(Buffer.alloc(15, "z")))
  // Only the part that every surviving placement covers is claimed.
  const partial = placeCapture(same.subarray(0, 28), same.subarray(0, 5), 20, 30, 1)
  assert.ok(typeof partial === "object" && partial.offset === 2 && partial.bytes.length === 18)

  // The tail is periodic and the hole is not, so a guess could be wrong.
  const mixed = Buffer.from("0123456789" + "z".repeat(20))
  const tail = Buffer.alloc(5, "z")
  assert.equal(placeCapture(mixed.subarray(4), tail, 20, 30, 2), "ambiguous")
  // The same bytes with a known end are fine.
  const pinned = placeCapture(mixed.subarray(4, 25), tail, 20, 25, 5)
  assert.ok(typeof pinned === "object" && Buffer.from(pinned.bytes).equals(mixed.subarray(5, 20)))

  assert.equal(placeCapture(truth.subarray(4, 22), Buffer.alloc(5, "?"), 15, 24, 2), "ambiguous")
})

test("capture placement: a wide window and a ruler at the anchor do not cause a gap", () => {
  const lines = Array.from({ length: 40_000 }, (_, n) => `${n} ${"#".repeat(n % 40)}\n`)
  const text = Buffer.from(lines.join(""))
  const ruler = text.indexOf("#".repeat(39), 300_000)
  const anchor = text.subarray(ruler, ruler + 262_144)
  const end = ruler + anchor.length
  // The pane printed 600 kB more while the capture was being answered.
  const placed = placeCapture(text.subarray(0, end + 9_000), anchor, ruler, end + 600_000, 4096)
  assert.ok(typeof placed === "object")
  assert.equal(placed.offset, 4096)
  assert.ok(Buffer.from(placed.bytes).equals(text.subarray(4096, ruler)))
})

test("clean run is byte exact and ends with the exit code", async () => {
  const pane = await startPane(daemon, { bytes: mib, rate: 0, seed: 1 })
  const log = new PaneLog(unixConnector(daemon.socketPath))
  const result = drain(log.follow(pane.id))
  await sleep(50)
  await pane.go()
  const { bytes, other } = await result
  assert.ok(judge(bytes, pane.expected).correct)
  assert.deepEqual(other.map((r) => r.kind), ["end"])
  assert.equal(other[0]?.kind === "end" && other[0].exitCode, 7)
  log.close()
})

test("two followers of one pane, one abandoned early", async () => {
  const pane = await startPane(daemon, { bytes: mib, rate: 4 * mib, seed: 2 })
  const log = new PaneLog(unixConnector(daemon.socketPath))
  const early = drain(log.follow(pane.id), () => true)
  const full = drain(log.follow(pane.id))
  await pane.go()
  await early
  assert.ok(judge((await full).bytes, pane.expected).correct)
  await sleep(100)
  assert.deepEqual(await daemon.control.request("client.list"), [])
  log.close()
})

test("connection cut repeatedly: nothing lost, nothing repeated", async () => {
  const pane = await startPane(daemon, { bytes: 4 * mib, rate: 4 * mib, seed: 3 })
  const proxy = await startProxy(daemon, "cuts")
  const log = new PaneLog(unixConnector(proxy.path))
  const cutting = setInterval(() => proxy.cut(), 60)
  const result = drain(log.follow(pane.id))
  await pane.go()
  const { bytes, other } = await result
  clearInterval(cutting)
  assert.ok(proxy.cuts > 5)
  assert.ok(judge(bytes, pane.expected).correct)
  assert.deepEqual(other.map((r) => r.kind), ["end"])
  log.close()
  proxy.close()
})

test("outage longer than the attach replay is filled through capture", async () => {
  const pane = await startPane(daemon, { bytes: 3 * mib, rate: 8 * mib, seed: 4 })
  const proxy = await startProxy(daemon, "deep")
  const log = new PaneLog(unixConnector(proxy.path))
  const result = drain(log.follow(pane.id))
  await sleep(50)
  proxy.refuse = true
  proxy.cut()
  await pane.go()
  await sleep(1_000)
  proxy.refuse = false
  const { bytes, other } = await result
  assert.ok(log.stats.deepRecoveries >= 1)
  assert.ok(judge(bytes, pane.expected).correct)
  assert.deepEqual(other.map((r) => r.kind), ["end"])
  log.close()
  proxy.close()
})

test("control: with capture recovery off the same outage is an explicit gap", async () => {
  const pane = await startPane(daemon, { bytes: 3 * mib, rate: 0, seed: 5 })
  await pane.go()
  await sleep(700)
  const log = new PaneLog(unixConnector(daemon.socketPath), { deepRecovery: false })
  const { bytes, other } = await drain(log.follow(pane.id))
  const gap = other[0]
  assert.ok(gap?.kind === "gap" && gap.reason === "evicted" && gap.from === 0)
  assert.ok(bytes.equals(pane.expected.subarray(gap.to!)))
  log.close()
})

test("control: bytes evicted from the ring are reported, never papered over", async () => {
  const pane = await startPane(daemon, { bytes: 2 * mib, rate: 0, seed: 6, scrollbackBytes: 300_000 })
  await pane.go()
  await sleep(500)
  const log = new PaneLog(unixConnector(daemon.socketPath))
  const { bytes, other } = await drain(log.follow(pane.id))
  const gap = other[0]
  assert.ok(gap?.kind === "gap" && gap.to !== null)
  assert.equal(gap.to! - gap.from + bytes.length, pane.expected.length)
  assert.ok(bytes.length > 256 * 1024 && bytes.equals(pane.expected.subarray(gap.to!)))
  log.close()
})

test("a slow consumer stays inside its buffer and still gets every byte", async () => {
  const pane = await startPane(daemon, { bytes: 3 * mib, rate: 6 * mib, seed: 7 })
  const log = new PaneLog(unixConnector(daemon.socketPath), { maxBufferedBytes: 128 * 1024 })
  const records = log.follow(pane.id)
  await pane.go()
  const parts: Uint8Array[] = []
  for await (const r of records) {
    assert.notEqual(r.kind, "gap")
    if (r.kind === "bytes") parts.push(r.bytes)
    if (parts.length < 20) await sleep(30)
  }
  assert.ok(log.stats.overflows > 0)
  assert.ok(judge(Buffer.concat(parts), pane.expected).correct)
  log.close()
})

test("half-open link: heartbeat notices and the stream continues", async () => {
  const pane = await startPane(daemon, { bytes: 200_000, rate: 0, seed: 8, linger: true })
  const proxy = await startProxy(daemon, "hole")
  const log = new PaneLog(unixConnector(proxy.path), { heartbeatMs: 150, idleVerifyMs: 0 })
  const want = pane.expected.length
  const result = drain(log.follow(pane.id), (r) => r.next.offset === want)
  await sleep(50)
  proxy.blackhole = true
  await pane.go()
  assert.ok(judge((await result).bytes, pane.expected).correct)
  log.close()
  proxy.close()
})

test("a new process resumes from a saved cursor with no overlap", async () => {
  const pane = await startPane(daemon, { bytes: mib, rate: 2 * mib, seed: 9 })
  await pane.go()
  const first = new PaneLog(unixConnector(daemon.socketPath))
  let count = 0
  let cursor = { generation: 0, offset: 0 }
  const head = await drain(first.follow(pane.id), (r) => {
    cursor = r.next
    return (count += 1) === 10
  })
  first.close()
  const second = new PaneLog(unixConnector(daemon.socketPath))
  const rest = await drain(second.follow(pane.id, { from: cursor }))
  assert.ok(judge(Buffer.concat([head.bytes, rest.bytes]), pane.expected).correct)
  second.close()
})

test("respawn while away: the lost tail is a gap of unknown length", async () => {
  const pane = await startPane(daemon, { bytes: 1000, rate: 0, seed: 10 })
  const log = new PaneLog(unixConnector(daemon.socketPath))
  await pane.go()
  const cursor = { generation: 0, offset: 0 }
  for await (const r of log.follow(pane.id)) Object.assign(cursor, r.next)
  await daemon.control.request("pane.respawn", { paneId: pane.id })
  const stale = { generation: cursor.generation, offset: 10 }
  const { other } = await drain(log.follow(pane.id, { from: stale }), (r) => r.kind === "bytes")
  assert.deepEqual(other.map((r) => r.kind), ["gap", "respawn"])
  assert.ok(other[0]?.kind === "gap" && other[0].to === null)
  log.close()
})

test("being detached by someone else is an error, not a silent re-attach", async () => {
  const pane = await startPane(daemon, { bytes: 10, rate: 0, seed: 13, linger: true })
  const log = new PaneLog(unixConnector(daemon.socketPath))
  const result = drain(log.follow(pane.id))
  await sleep(100)
  const clients = (await daemon.control.request("client.list")) as { id: string }[]
  assert.equal(clients.length, 1)
  await daemon.control.request("client.detach", { clientId: clients[0]!.id })
  await assert.rejects(result, (e) => e instanceof PaneLogError && e.kind === "closed")
  log.close()
})

test("removed and unknown panes are distinct outcomes", async () => {
  const pane = await startPane(daemon, { bytes: 10, rate: 0, seed: 11 })
  const log = new PaneLog(unixConnector(daemon.socketPath), { idleVerifyMs: 100 })
  const result = drain(log.follow(pane.id))
  await sleep(50)
  await daemon.control.request("pane.close", { paneId: pane.id, force: true })
  const { other } = await result
  assert.equal(other.at(-1)?.kind, "end")
  await assert.rejects(
    log.follow("no-such-pane").next(),
    (e) => e instanceof PaneLogError && e.rpcKind === "not_found"
  )
  log.close()
})

test("an unreachable daemon is a typed failure, not a normal end", async () => {
  const log = new PaneLog(unixConnector("/tmp/pl-nowhere.sock"), { maxDowntimeMs: 200 })
  await assert.rejects(
    log.follow("x").next(),
    (e) => e instanceof PaneLogError && e.kind === "unreachable"
  )
})

test("Effect: take(n) interrupts a pending pull and detaches", async () => {
  const pane = await startPane(daemon, { bytes: 500_000, rate: mib, seed: 12, linger: true })
  await pane.go()
  const program = Effect.scoped(
    Effect.gen(function* () {
      const log = yield* make(unixConnector(daemon.socketPath))
      const some = yield* Stream.runCollect(Stream.take(follow(log, pane.id), 5))
      const quiet = follow(log, pane.id, { from: "now" })
      yield* Effect.timeoutOption(Stream.runDrain(quiet), 900)
      yield* Effect.sleep(100)
      return { some, clients: yield* Effect.promise(() => log.request("client.list")) }
    })
  )
  const { some, clients } = await Effect.runPromise(program)
  assert.equal(some.length, 5)
  assert.deepEqual(clients, [])
})

test("oracle control: one flipped byte or one missing byte fails the comparison", () => {
  const good = Buffer.from("hello world")
  const flipped = Buffer.from(good)
  flipped[3]! ^= 1
  assert.equal(judge(good, good).correct, true)
  assert.equal(judge(flipped, good).correct, false)
  assert.equal(judge(good.subarray(0, 10), good).correct, false)
})
