/**
 * Durable pane log: pane output addressed by (generation, offset), not by the
 * lifetime of a connection.
 *
 * `follow(pane, cursor)` yields records that are, in order, either exact bytes,
 * an explicit gap, a respawn, or a verified end. A lost connection, a daemon
 * drop notice, an unannounced hole and a restarted consumer all take the same
 * path: go back to the daemon with the last cursor.
 *
 * No runtime dependencies and no `node:*` imports.
 */

import { FrameTooLarge, LineSplitter, bytesEqual, decodeBase64 } from "./bytes.ts"

export interface Cursor {
  readonly generation: number
  readonly offset: number
}

export type LogRecord =
  | {
      readonly kind: "bytes"
      readonly paneId: string
      readonly generation: number
      /** Offset of `bytes[0]`. */
      readonly offset: number
      readonly bytes: Uint8Array
      /** Resume point once this record has been stored. */
      readonly next: Cursor
      readonly source: "live" | "replay" | "capture"
    }
  | {
      readonly kind: "gap"
      readonly paneId: string
      readonly generation: number
      readonly from: number
      /** `null` when the old generation is gone, so its length is unknowable. */
      readonly to: number | null
      readonly reason: "evicted" | "ambiguous" | "generation_lost"
      readonly next: Cursor
    }
  | {
      readonly kind: "respawn"
      readonly paneId: string
      readonly generation: number
      readonly next: Cursor
    }
  | {
      readonly kind: "end"
      readonly paneId: string
      /** `exited` was checked against the daemon's own end offset. */
      readonly reason: "exited" | "pane_gone"
      readonly exitCode: number | null
      readonly signal: number | null
      readonly next: Cursor
    }

export interface Wire {
  send(line: string): void
  close(): void
}

export interface WireEvents {
  data(chunk: Uint8Array): void
  closed(reason: string): void
}

/** Opens one connection. Called again after every loss. */
export type Connector = (events: WireEvents) => Promise<Wire>

export interface PaneLogOptions {
  /** Per-pane client buffer. Past it, bytes are re-read from the daemon ring. */
  readonly maxBufferedBytes?: number
  readonly requestTimeoutMs?: number
  /** Give up after being unable to reach the daemon for this long. */
  readonly maxDowntimeMs?: number
  readonly backoffMs?: { readonly min: number; readonly max: number }
  /** Ping a silent connection, so a half-open socket is noticed. 0 disables. */
  readonly heartbeatMs?: number
  /** Verify the offset once a pane has been quiet this long. 0 disables. */
  readonly idleVerifyMs?: number
  /** Read past the 256 KiB attach replay through `session.capture`. */
  readonly deepRecovery?: boolean
}

export interface FollowOptions {
  /** `start`: oldest retained byte. `now`: only new output. Or a saved cursor. */
  readonly from?: "start" | "now" | Cursor
  /** Keep following across `pane.respawn` instead of finishing at `end`. */
  readonly acrossRespawns?: boolean
}

export class PaneLogError extends Error {
  readonly kind: "unreachable" | "rpc" | "closed" | "protocol"
  readonly rpcKind: string | undefined
  constructor(kind: PaneLogError["kind"], message: string, rpcKind?: string) {
    super(message)
    this.name = "PaneLogError"
    this.kind = kind
    this.rpcKind = rpcKind
  }
}

/** The connection went away mid-request. Always retried by followers. */
class Disconnected extends Error {}

type Json = Record<string, unknown>

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface AttachReply {
  readonly clientId: string
  readonly paneId: string
  readonly generation: number
  readonly start: number
  readonly end: number
  readonly bytes: Uint8Array
  readonly exited: boolean
  readonly exitCode: number | null
  readonly signal: number | null
}

const num = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PaneLogError("protocol", `daemon sent an invalid ${field}`)
  }
  return value
}
const numOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null)

class Connection {
  private readonly pending = new Map<number, Pending>()
  private readonly splitter = new LineSplitter()
  private wire: Wire | null = null
  private nextId = 1
  private lastHeard = Date.now()
  private heartbeat: ReturnType<typeof setInterval> | null = null
  closed = false
  private readonly onEvent: (method: string, params: Json) => void
  private readonly onClosed: () => void
  private readonly requestTimeoutMs: number

  constructor(
    onEvent: (method: string, params: Json) => void,
    onClosed: () => void,
    requestTimeoutMs: number
  ) {
    this.onEvent = onEvent
    this.onClosed = onClosed
    this.requestTimeoutMs = requestTimeoutMs
  }

  async open(connector: Connector, heartbeatMs: number): Promise<void> {
    const wire = await connector({
      data: (chunk) => this.receive(chunk),
      closed: () => this.close()
    })
    this.wire = wire
    if (this.closed) {
      wire.close()
      throw new Disconnected("closed while opening")
    }
    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastHeard < heartbeatMs) return
        this.request("daemon.ping", {}, heartbeatMs).catch(() => this.close())
      }, heartbeatMs)
      ;(this.heartbeat as { unref?: () => void }).unref?.()
    }
  }

  request(method: string, params: Json, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    const wire = this.wire
    if (this.closed || wire === null) return Promise.reject(new Disconnected("not connected"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      // An unanswered request on a live socket means the link is wedged.
      const timer = setTimeout(() => this.close(), timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        wire.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
      } catch {
        this.close()
      }
    })
  }

  private receive(chunk: Uint8Array): void {
    if (this.closed) return
    this.lastHeard = Date.now()
    try {
      this.splitter.push(chunk, (line) => this.dispatch(line))
    } catch (error) {
      if (!(error instanceof FrameTooLarge) && !(error instanceof SyntaxError)) throw error
      this.close()
    }
  }

  private dispatch(line: string): void {
    const message = JSON.parse(line) as Json
    if (typeof message.method === "string") {
      this.onEvent(message.method, (message.params ?? {}) as Json)
      return
    }
    const entry = this.pending.get(message.id as number)
    if (entry === undefined) return
    this.pending.delete(message.id as number)
    clearTimeout(entry.timer)
    const failure = message.error as { message?: string; data?: { kind?: string } } | undefined
    if (failure) {
      entry.reject(new PaneLogError("rpc", failure.message ?? "rpc error", failure.data?.kind))
    } else {
      entry.resolve(message.result)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat !== null) clearInterval(this.heartbeat)
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Disconnected("connection lost"))
    }
    this.pending.clear()
    this.wire?.close()
    this.onClosed()
  }
}

export interface PaneLogStats {
  connects: number
  syncs: number
  deepRecoveries: number
  overflows: number
  holes: number
}

export class PaneLog {
  readonly stats: PaneLogStats = {
    connects: 0,
    syncs: 0,
    deepRecoveries: 0,
    overflows: 0,
    holes: 0
  }
  readonly options: Required<PaneLogOptions>
  private readonly connector: Connector
  private readonly followers = new Map<string, Set<Follower>>()
  private current: Promise<Connection> | null = null
  private isClosed = false
  private readonly closing = new AbortController()

  constructor(connector: Connector, options: PaneLogOptions = {}) {
    this.connector = connector
    this.options = {
      maxBufferedBytes: options.maxBufferedBytes ?? 1024 * 1024,
      requestTimeoutMs: options.requestTimeoutMs ?? 15_000,
      maxDowntimeMs: options.maxDowntimeMs ?? 60_000,
      backoffMs: options.backoffMs ?? { min: 20, max: 2_000 },
      heartbeatMs: options.heartbeatMs ?? 10_000,
      idleVerifyMs: options.idleVerifyMs ?? 1_000,
      deepRecovery: options.deepRecovery ?? true
    }
  }

  follow(paneId: string, options: FollowOptions = {}): AsyncIterableIterator<LogRecord> {
    return new Follower(this, paneId, options)
  }

  /** One RPC on the shared connection. Not retried: the caller may be mutating. */
  async request(method: string, params: Json = {}): Promise<unknown> {
    try {
      return await (await this.connection()).request(method, params)
    } catch (error) {
      if (error instanceof Disconnected) {
        throw new PaneLogError("unreachable", `connection lost during ${method}`)
      }
      throw error
    }
  }

  close(): void {
    if (this.isClosed) return
    this.isClosed = true
    this.closing.abort()
    this.current?.then((c) => c.close()).catch(() => undefined)
    for (const set of this.followers.values()) for (const f of set) f.wake()
  }

  get closed(): boolean {
    return this.isClosed
  }

  /** @internal */
  register(paneId: string, follower: Follower): void {
    const set = this.followers.get(paneId)
    if (set) set.add(follower)
    else this.followers.set(paneId, new Set([follower]))
  }

  /** @internal */
  unregister(paneId: string, follower: Follower): void {
    const set = this.followers.get(paneId)
    if (set?.delete(follower) && set.size === 0) this.followers.delete(paneId)
  }

  /** @internal Shared connection, redialled with jittered backoff. */
  connection(): Promise<Connection> {
    this.current ??= this.dial().catch((error: unknown) => {
      this.current = null
      throw error
    })
    return this.current
  }

  private async dial(): Promise<Connection> {
    const { backoffMs, maxDowntimeMs, heartbeatMs, requestTimeoutMs } = this.options
    const deadline = Date.now() + maxDowntimeMs
    let delay = backoffMs.min
    for (;;) {
      if (this.isClosed) throw new PaneLogError("closed", "pane log is closed")
      let established = false
      const connection: Connection = new Connection(
        (method, params) => this.route(method, params),
        () => {
          if (!established) return
          this.current = null
          for (const set of this.followers.values()) for (const f of set) f.disconnected()
        },
        requestTimeoutMs
      )
      try {
        await connection.open(this.connector, heartbeatMs)
        established = true
        this.stats.connects += 1
        return connection
      } catch (error) {
        if (Date.now() + delay > deadline) {
          const why = error instanceof Error ? error.message : String(error)
          throw new PaneLogError("unreachable", `daemon unreachable for ${maxDowntimeMs}ms: ${why}`)
        }
      }
      await sleep(delay * (0.5 + Math.random() / 2), this.closing.signal)
      delay = Math.min(delay * 2, backoffMs.max)
    }
  }

  private route(method: string, params: Json): void {
    if (method === "client_detached" || method === "client_switched") {
      for (const set of this.followers.values()) {
        for (const f of set) f.detached(params.client_id as string, params.reason as string)
      }
      return
    }
    const id = method === "session_exited" ? params.session_id : params.pane_id
    if (typeof id !== "string") return
    const set = this.followers.get(id)
    if (set === undefined) return
    for (const f of set) f.event(method, params)
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done)
  })
}

interface Queued {
  readonly generation: number
  readonly offset: number
  readonly length: number
  readonly base64: string
}

class Follower implements AsyncIterableIterator<LogRecord> {
  private readonly log: PaneLog
  private readonly target: string
  private readonly acrossRespawns: boolean
  private paneId: string | null = null
  private position: Cursor | null
  private readonly startNow: boolean
  /** The current generation has been read to its verified end. */
  private ended = false
  private clientId: string | null = null
  private queue: Queued[] = []
  private head = 0
  private buffered = 0
  private stale = true
  private verified = false
  private readonly out: LogRecord[] = []
  private waiter: (() => void) | null = null
  private finished = false
  private syncing = false
  private kicked = false
  private tail: Promise<unknown> = Promise.resolve()

  constructor(log: PaneLog, target: string, options: FollowOptions) {
    this.log = log
    this.target = target
    this.acrossRespawns = options.acrossRespawns ?? false
    this.startNow = options.from === "now"
    this.position = typeof options.from === "object" ? options.from : null
  }

  [Symbol.asyncIterator](): this {
    return this
  }

  next(): Promise<IteratorResult<LogRecord>> {
    const result = this.tail.then(() => this.pull())
    this.tail = result.catch(() => undefined)
    return result
  }

  return(): Promise<IteratorResult<LogRecord>> {
    this.finish()
    return Promise.resolve({ done: true, value: undefined })
  }

  wake(): void {
    const waiter = this.waiter
    this.waiter = null
    waiter?.()
  }

  disconnected(): void {
    this.clientId = null
    this.stale = true
    this.wake()
  }

  detached(clientId: string, reason: string | undefined): void {
    if (this.clientId !== clientId) {
      // It may name the attach whose reply is still being handled.
      if (this.syncing) this.stale = true
      return
    }
    this.clientId = null
    this.stale = true
    // A removed pane is found out by the next sync. Being kicked is final:
    // silently attaching again would override whoever did it.
    if (reason !== "pane_removed" && reason !== "session_removed") this.kicked = true
    this.wake()
  }

  /** Runs inside the socket callback: never blocks, never decodes. */
  event(method: string, params: Json): void {
    if (method === "pane_output") {
      const base64 = params.data_base64 as string
      const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
      const length = (base64.length / 4) * 3 - pad
      if (this.buffered + length > this.log.options.maxBufferedBytes) {
        // The daemon still holds these bytes, so holding them here buys nothing.
        this.dropQueue()
        this.log.stats.overflows += 1
        this.stale = true
      } else {
        this.queue.push({
          generation: params.generation as number,
          offset: params.offset as number,
          length,
          base64
        })
        this.buffered += length
      }
      this.verified = false
    } else if (
      method === "pane_output_dropped" ||
      method === "pane_respawned" ||
      method === "session_exited"
    ) {
      this.verified = false
      this.stale = true
    } else {
      return
    }
    this.wake()
  }

  private dropQueue(): void {
    this.queue = []
    this.head = 0
    this.buffered = 0
  }

  private finish(): void {
    if (this.finished) return
    this.finished = true
    this.dropQueue()
    if (this.paneId !== null) this.log.unregister(this.paneId, this)
    const clientId = this.clientId
    this.clientId = null
    if (clientId !== null) this.log.request("client.detach", { clientId }).catch(() => undefined)
    this.wake()
  }

  private async pull(): Promise<IteratorResult<LogRecord>> {
    try {
      for (;;) {
        const ready = this.out.shift()
        if (ready !== undefined) {
          if (ready.kind === "end" && !(this.acrossRespawns && ready.reason === "exited")) {
            this.finish()
          }
          return { done: false, value: ready }
        }
        if (this.finished) return { done: true, value: undefined }
        if (this.log.closed) throw new PaneLogError("closed", "pane log is closed")
        const live = this.takeLive()
        if (live !== null) return { done: false, value: live }
        if (this.kicked) throw new PaneLogError("closed", "detached by another client")
        if (this.stale) await this.sync()
        else await this.idle()
      }
    } catch (error) {
      this.finish()
      throw error
    }
  }

  /** Next live record, or null when the queue is empty or no longer lines up. */
  private takeLive(): LogRecord | null {
    const at = this.position
    if (at === null) return null
    while (this.head < this.queue.length) {
      const item = this.queue[this.head]!
      const covered = item.generation === at.generation && item.offset + item.length <= at.offset
      if (item.generation < at.generation || covered) {
        this.advance(item)
        continue
      }
      if (item.generation > at.generation || item.offset > at.offset) {
        this.log.stats.holes += 1
        this.stale = true
        return null
      }
      this.advance(item)
      const bytes = decodeBase64(item.base64).subarray(at.offset - item.offset)
      return this.bytesRecord(bytes, "live")
    }
    return null
  }

  private advance(item: Queued): void {
    this.head += 1
    this.buffered -= item.length
    if (this.head === this.queue.length) {
      this.queue = []
      this.head = 0
    } else if (this.head > 1024) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
  }

  private bytesRecord(bytes: Uint8Array, source: "live" | "replay" | "capture"): LogRecord {
    const { generation, offset } = this.position!
    this.position = { generation, offset: offset + bytes.byteLength }
    const paneId = this.paneId!
    return { kind: "bytes", paneId, generation, offset, bytes, next: this.position, source }
  }

  private async idle(): Promise<void> {
    const wait = this.verified ? 0 : this.log.options.idleVerifyMs
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      this.waiter = resolve
      if (wait > 0) {
        timer = setTimeout(() => {
          this.stale = true
          this.wake()
        }, wait)
      }
    })
    clearTimeout(timer)
  }

  private async attach(
    connection: Connection,
    from: Cursor | null,
    replay: "raw" | "none" = "raw"
  ): Promise<AttachReply> {
    const params: Json = { paneId: this.paneId, readOnly: true }
    if (replay === "none") params.replayMode = "none"
    else {
      params.resumeFromOffset = from?.offset ?? 0
      if (from !== null) params.resumeGeneration = from.generation
    }
    const raw = (await connection.request("client.attach", params)) as Json
    const start = num(raw.replayStartOffset, "replayStartOffset")
    const end = num(raw.replayEndOffset, "replayEndOffset")
    const bytes = decodeBase64(raw.replayBase64 as string)
    if (end - start !== bytes.byteLength) {
      throw new PaneLogError("protocol", "attach replay does not match its offsets")
    }
    const previous = this.clientId
    this.clientId = raw.clientId as string
    if (previous !== null) {
      connection.request("client.detach", { clientId: previous }).catch(() => undefined)
    }
    if (this.finished) {
      connection.request("client.detach", { clientId: this.clientId }).catch(() => undefined)
      this.clientId = null
    }
    return {
      clientId: raw.clientId as string,
      paneId: raw.paneId as string,
      generation: num(raw.generation, "generation"),
      start,
      end,
      bytes,
      exited: raw.exited === true,
      exitCode: numOrNull(raw.exitCode),
      signal: numOrNull(raw.signal)
    }
  }

  /** Reconcile with the daemon: afterwards `position` is its end offset. */
  private async sync(): Promise<void> {
    this.syncing = true
    try {
      const connection = await this.log.connection()
      if (this.finished) return
      if (this.paneId === null) await this.resolveTarget(connection)
      this.dropQueue()
      this.stale = false
      // Set before the attach: any event that lands after it clears this again.
      this.verified = true
      this.log.stats.syncs += 1
      const quiet = this.position === null && this.startNow
      const reply = await this.attach(connection, this.position, quiet ? "none" : "raw")
      if (this.finished) return
      await this.reconcile(connection, reply)
    } catch (error) {
      if (error instanceof Disconnected) {
        this.stale = true
        return
      }
      if (error instanceof PaneLogError && error.rpcKind === "not_found" && this.position !== null) {
        this.push({ kind: "end", reason: "pane_gone", exitCode: null, signal: null })
        return
      }
      throw error
    } finally {
      this.syncing = false
    }
  }

  /** Notifications carry pane IDs only, so names are resolved before routing. */
  private async resolveTarget(connection: Connection): Promise<void> {
    const info = (await connection.request("session.info", { sessionId: this.target })) as Json
    this.paneId = info.id as string
    this.log.register(this.paneId, this)
  }

  private async reconcile(connection: Connection, first: AttachReply): Promise<void> {
    let reply = first
    if (this.position === null) {
      const offset = this.startNow ? reply.end : 0
      this.position = { generation: reply.generation, offset }
    }
    if (reply.generation !== this.position.generation) {
      const lost = this.position
      const next = { generation: reply.generation, offset: 0 }
      this.position = next
      if (!this.ended) {
        const reason = "generation_lost" as const
        const { generation, offset: from } = lost
        this.push({ kind: "gap", generation, from, to: null, reason })
      }
      this.ended = false
      this.push({ kind: "respawn", generation: reply.generation })
    }
    if (reply.end < this.position.offset) {
      throw new PaneLogError("protocol", "cursor is ahead of the daemon")
    }
    if (reply.start > this.position.offset) reply = await this.fillHole(connection, reply)
    const rest = reply.bytes.subarray(this.position.offset - reply.start)
    if (rest.byteLength > 0) this.out.push(this.bytesRecord(rest, "replay"))
    if (reply.exited && !this.ended) {
      this.ended = true
      const { exitCode, signal } = reply
      this.push({ kind: "end", reason: "exited", exitCode, signal })
    }
  }

  private async fillHole(connection: Connection, first: AttachReply): Promise<AttachReply> {
    const at = this.position!
    const { generation } = at
    let anchor = first
    let reason: "evicted" | "ambiguous" = "evicted"
    if (this.log.options.deepRecovery) {
      // A busy, periodic pane can hide where the capture ended. Try again with
      // a fresh anchor: the window closes as soon as the pane pauses.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) anchor = await this.attach(connection, at)
        if (anchor.generation !== generation) break
        const found = await this.captureHole(connection, anchor, at.offset)
        if (found === "unavailable") break
        if (found === "ambiguous") {
          reason = "ambiguous"
          continue
        }
        this.log.stats.deepRecoveries += 1
        if (found.offset > at.offset) this.gap(found.offset, "evicted")
        this.out.push(this.bytesRecord(found.bytes, "capture"))
        return anchor
      }
    }
    this.gap(first.start, reason)
    return first
  }

  /**
   * `session.capture` returns up to 4 MiB of exact bytes but no offset. It runs
   * between two attaches, so its end lies between their end offsets.
   */
  private async captureHole(
    connection: Connection,
    anchor: AttachReply,
    from: number
  ): Promise<{ offset: number; bytes: Uint8Array } | "ambiguous" | "unavailable"> {
    const raw = (await connection.request("session.capture", {
      sessionId: this.paneId,
      lines: Number.MAX_SAFE_INTEGER
    })) as Json
    const captured = decodeBase64(raw.textBase64 as string)
    const after = await this.attach(connection, null, "none")
    if (after.generation !== anchor.generation) return "ambiguous"
    return placeCapture(captured, anchor.bytes, anchor.start, after.end, from)
  }

  private gap(to: number, reason: "evicted" | "ambiguous"): void {
    const { generation, offset: from } = this.position!
    this.position = { generation, offset: to }
    this.push({ kind: "gap", generation, from, to, reason })
  }

  private push(
    record:
      | { kind: "gap"; generation: number; from: number; to: number | null; reason: "evicted" | "ambiguous" | "generation_lost" }
      | { kind: "respawn"; generation: number }
      | { kind: "end"; reason: "exited" | "pane_gone"; exitCode: number | null; signal: number | null }
  ): void {
    this.out.push({ ...record, paneId: this.paneId!, next: this.position! } as LogRecord)
  }
}

const compareBudget = 256 * 1024 * 1024
const probes = 64

/**
 * Fill `[from, knownStart)` from `captured`, whose end offset is unknown but
 * lies in `[knownStart + known.length, hi]`. `known` holds the true bytes from
 * `knownStart`, so every placement can be tested against it. The true placement
 * always survives, hence if all survivors agree on the hole, that is the hole.
 */
export function placeCapture(
  captured: Uint8Array,
  known: Uint8Array,
  knownStart: number,
  hi: number,
  from: number
): { offset: number; bytes: Uint8Array } | "ambiguous" | "unavailable" {
  // It ends at or after the anchor's end, so one this short starts inside it.
  if (captured.byteLength <= known.byteLength) return "unavailable"
  let budget = compareBudget
  /** Where `knownStart` falls in `captured`, latest placement last. */
  const survivors: number[] = []
  const lo = Math.max(knownStart + known.byteLength, captured.byteLength)
  for (let end = lo; end <= hi; end += 1) {
    const at = knownStart - (end - captured.byteLength)
    if (at < 0) break
    if (!probe(captured, at, known)) continue
    budget -= known.byteLength
    if (budget < 0) return "ambiguous"
    if (bytesEqual(captured.subarray(at, at + known.byteLength), known)) survivors.push(at)
  }
  if (survivors.length === 0) return "ambiguous"
  // The latest surviving placement starts last, so it covers the least.
  const length = Math.min(knownStart - from, survivors.at(-1)!)
  if (length === 0) return "unavailable"
  const [first, ...rest] = survivors.map((at) => captured.subarray(at - length, at))
  for (const other of rest) {
    budget -= length
    if (budget < 0 || !bytesEqual(first!, other)) return "ambiguous"
  }
  return { offset: knownStart - length, bytes: first! }
}

/**
 * Cheap rejection before a full compare. Samples the whole anchor, because its
 * first bytes may sit in a progress bar or a ruler that matches everywhere.
 */
function probe(captured: Uint8Array, at: number, known: Uint8Array): boolean {
  const step = Math.max(1, Math.floor(known.byteLength / probes))
  for (let i = 0; i < known.byteLength; i += step) {
    if (captured[at + i] !== known[i]) return false
  }
  return true
}
