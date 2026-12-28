/**
 * Low-level UNIX socket and WebSocket JSON-RPC 2.0 session drivers for `ZmuxTransport`.
 *
 * All Node-only imports (`node:net`, `@smithers/zmux`) are loaded lazily inside
 * `connectUnixSession` so importing this module in browsers, Cloudflare Workers,
 * or non-UNIX runtimes never touches Node built-ins.
 */

import * as Effect from "effect/Effect"
import * as PubSub from "effect/PubSub"
import type net from "node:net"
import {
  ZmuxConnectionError,
  ZmuxNotFoundError,
  ZmuxPermissionError,
  ZmuxProtocolError,
  ZmuxRpcError,
  ZmuxTimeoutError,
  mapRpcError,
  type ZmuxTransportError
} from "../Errors.vibe"
import type { ZmuxNotification } from "../Schemas.vibe"
import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameLimitError,
  NdjsonParser,
  buildWebSocketConnectTarget,
  decodeUtf8,
  encodeUtf8,
  parseJsonRpcLine,
  serializeJsonRpcRequest
} from "./wire.ts"

export interface DriverRequestOptions {
  readonly timeoutMs?: number
  readonly target?: string
  readonly clientId?: string
}

export interface UnixDriverOptions {
  readonly connectTimeoutMs?: number
  readonly defaultRequestTimeoutMs?: number
  readonly maxFrameBytes?: number
  readonly spawnDaemon?: boolean
  readonly daemonBinary?: string
  readonly daemonIdleSeconds?: number
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
}

export interface WebSocketDriverOptions {
  readonly token?: string
  readonly authMode?: "subprotocol" | "query"
  readonly protocols?: ReadonlyArray<string>
  readonly connectTimeoutMs?: number
  readonly defaultRequestTimeoutMs?: number
  readonly maxFrameBytes?: number
  readonly webSocketFactory?: (url: string, protocols?: ReadonlyArray<string>) => WebSocketLike
}

export interface MemoryHandlerContext {
  readonly method: string
  emit(notification: ZmuxNotification): void
}

export type MemoryHandler = (
  params: Readonly<Record<string, unknown>> | undefined,
  context: MemoryHandlerContext
) => Effect.Effect<unknown, ZmuxTransportError>

export type MemoryHandlers =
  | Readonly<Record<string, MemoryHandler>>
  | ((
      method: string,
      params: Readonly<Record<string, unknown>> | undefined,
      context: MemoryHandlerContext
    ) => Effect.Effect<unknown, ZmuxTransportError>)

interface PendingEntry {
  readonly method: string
  readonly target?: string
  readonly clientId?: string
  readonly resolve: (value: unknown) => void
  readonly reject: (err: ZmuxTransportError) => void
  readonly timer: ReturnType<typeof setTimeout> | null
}

interface DynamicZmuxSdk {
  resolveSocketPath?: (
    override?: string | null,
    options?: { env?: Record<string, string | undefined> }
  ) => string
  ZmuxClient?: {
    connect(options?: Record<string, unknown>): Promise<{ close(): void }>
  }
}

export class RpcWireSession {
  readonly endpoint: string
  readonly defaultRequestTimeoutMs: number
  private readonly pending = new Map<number, PendingEntry>()
  private readonly onNotification: (n: ZmuxNotification) => void
  private readonly onCloseCallback: (() => void) | undefined
  private readonly writeLine: (line: string) => Promise<void>
  private readonly closeUnderlying: () => void
  private nextId = 1
  private closed = false

  constructor(opts: {
    readonly endpoint: string
    readonly defaultRequestTimeoutMs: number
    readonly onNotification: (n: ZmuxNotification) => void
    readonly onClose?: () => void
    readonly writeLine: (line: string) => Promise<void>
    readonly closeUnderlying: () => void
  }) {
    this.endpoint = opts.endpoint
    this.defaultRequestTimeoutMs = opts.defaultRequestTimeoutMs
    this.onNotification = opts.onNotification
    this.onCloseCallback = opts.onClose
    this.writeLine = opts.writeLine
    this.closeUnderlying = opts.closeUnderlying
  }

  get isClosed(): boolean {
    return this.closed
  }

  request(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: DriverRequestOptions
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new ZmuxConnectionError({
          message: `Cannot call "${method}": transport connection is closed`,
          endpoint: this.endpoint
        })
      )
    }

    const id = this.nextId++
    const timeoutMs = options?.timeoutMs ?? this.defaultRequestTimeoutMs
    const line = serializeJsonRpcRequest(id, method, params)

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null

      const failEntry = (err: ZmuxTransportError) => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        if (entry.timer !== null) clearTimeout(entry.timer)
        reject(err)
      }

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          failEntry(
            new ZmuxTimeoutError({
              message: `zmux RPC "${method}" timed out after ${timeoutMs}ms`,
              timeoutMs,
              operation: method
            })
          )
        }, timeoutMs)
      }

      this.pending.set(id, {
        method,
        ...(options?.target !== undefined ? { target: options.target } : {}),
        ...(options?.clientId !== undefined ? { clientId: options.clientId } : {}),
        resolve,
        reject,
        timer
      })

      this.writeLine(line).catch((writeErr: unknown) => {
        failEntry(
          new ZmuxConnectionError({
            message: `Failed sending "${method}": ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
            endpoint: this.endpoint,
            cause: writeErr
          })
        )
      })
    })
  }

  handleLine(line: string): void {
    const parsed = parseJsonRpcLine(line)
    if (parsed.kind === "invalid") {
      this.failAllPending(
        new ZmuxProtocolError({
          message: parsed.message,
          detail: "invalid_jsonrpc"
        })
      )
      return
    }

    if (parsed.kind === "response") {
      const entry = this.pending.get(parsed.id)
      if (!entry) return
      this.pending.delete(parsed.id)
      if (entry.timer !== null) clearTimeout(entry.timer)

      if (parsed.error !== undefined) {
        entry.reject(
          mapRpcError({
            code: parsed.error.code,
            message: parsed.error.message,
            method: entry.method,
            ...(parsed.error.data !== undefined ? { data: parsed.error.data } : {}),
            ...(entry.target !== undefined ? { target: entry.target } : {}),
            ...(entry.clientId !== undefined ? { clientId: entry.clientId } : {})
          })
        )
      } else {
        entry.resolve(parsed.result)
      }
      return
    }

    this.onNotification({
      method: parsed.method,
      params: parsed.params
    } as unknown as ZmuxNotification)
  }

  handleProtocolError(err: ZmuxProtocolError): void {
    const wasClosed = this.closed
    this.closed = true
    this.failAllPending(err)
    this.closeUnderlying()
    if (!wasClosed) this.onCloseCallback?.()
  }

  handleClosed(reason?: string, cause?: unknown): void {
    if (this.closed) return
    this.closed = true
    this.failAllPending(
      new ZmuxConnectionError({
        message: reason ?? `Transport connection to ${this.endpoint} closed`,
        endpoint: this.endpoint,
        ...(cause !== undefined ? { cause } : {})
      })
    )
    this.onCloseCallback?.()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.failAllPending(
      new ZmuxConnectionError({
        message: `Transport connection to ${this.endpoint} closed`,
        endpoint: this.endpoint
      })
    )
    this.closeUnderlying()
    this.onCloseCallback?.()
  }

  private failAllPending(err: ZmuxTransportError): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(err)
    }
  }
}

function fallbackResolveSocketPath(
  override: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): string {
  if (override !== undefined && override.length > 0) return override
  if (env.ZMUX_SOCKET && env.ZMUX_SOCKET.length > 0) return env.ZMUX_SOCKET
  if (env.SMITHERS_SESSION_SOCKET && env.SMITHERS_SESSION_SOCKET.length > 0) {
    return env.SMITHERS_SESSION_SOCKET
  }
  if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.length > 0) {
    return `${env.XDG_RUNTIME_DIR.replace(/\/+$/, "")}/smithers-sessions.sock`
  }
  if (env.HOME && env.HOME.length > 0) {
    return `${env.HOME.replace(/\/+$/, "")}/.smithers/sessions.sock`
  }
  const uid = typeof process.geteuid === "function" ? process.geteuid() : 0
  return `/tmp/zmux-${uid}/sessions.sock`
}

async function loadZmuxSdk(): Promise<DynamicZmuxSdk | null> {
  try {
    const pkgName = "@smithers/zmux"
    return (await import(/* @vite-ignore */ pkgName)) as DynamicZmuxSdk
  } catch {
    return null
  }
}

export async function connectUnixSession(
  socketPathInput: string | undefined,
  options: UnixDriverOptions | undefined,
  onNotification: (n: ZmuxNotification) => void,
  onClose?: () => void
): Promise<RpcWireSession> {
  const netMod = await import("node:net")
  const zmuxSdk = await loadZmuxSdk()
  const env = options?.env ?? process.env

  let resolvedPath: string
  try {
    resolvedPath = zmuxSdk?.resolveSocketPath
      ? zmuxSdk.resolveSocketPath(socketPathInput, {
          env: env as Record<string, string | undefined>
        })
      : fallbackResolveSocketPath(socketPathInput, env)
  } catch (err) {
    throw new ZmuxConnectionError({
      message: `Invalid zmux socket path: ${err instanceof Error ? err.message : String(err)}`,
      ...(socketPathInput !== undefined ? { endpoint: socketPathInput } : {}),
      cause: err
    })
  }

  const connectTimeoutMs = options?.connectTimeoutMs ?? 4_000
  const defaultRequestTimeoutMs = options?.defaultRequestTimeoutMs ?? 15_000
  const maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES

  if (options?.spawnDaemon && zmuxSdk?.ZmuxClient) {
    try {
      const probe = await zmuxSdk.ZmuxClient.connect({
        socketPath: resolvedPath,
        spawnDaemon: true,
        ...(options.daemonBinary !== undefined ? { daemonBinary: options.daemonBinary } : {}),
        ...(options.daemonIdleSeconds !== undefined
          ? { daemonIdleSeconds: options.daemonIdleSeconds }
          : {}),
        connectTimeoutMs,
        env
      })
      probe.close()
    } catch (err) {
      if (
        err !== null &&
        typeof err === "object" &&
        "timeoutMs" in err &&
        typeof (err as { timeoutMs: unknown }).timeoutMs === "number"
      ) {
        const timeoutErr = err as { message?: string; timeoutMs: number; operation?: string }
        throw new ZmuxTimeoutError({
          message: timeoutErr.message ?? `Timed out spawning zmuxd at ${resolvedPath}`,
          timeoutMs: timeoutErr.timeoutMs,
          operation: timeoutErr.operation ?? "spawnDaemon"
        })
      }
      throw new ZmuxConnectionError({
        message: err instanceof Error ? err.message : String(err),
        endpoint: resolvedPath,
        cause: err
      })
    }
  }

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = netMod.createConnection({ path: resolvedPath })
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      s.destroy()
      reject(
        new ZmuxTimeoutError({
          message: `Timed out connecting to zmuxd at ${resolvedPath} after ${connectTimeoutMs}ms`,
          timeoutMs: connectTimeoutMs,
          operation: "connect"
        })
      )
    }, connectTimeoutMs)

    const onConnect = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      s.off("error", onError)
      resolve(s)
    }

    const onError = (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      s.off("connect", onConnect)
      s.destroy()
      reject(
        new ZmuxConnectionError({
          message: `Failed to connect to zmuxd at ${resolvedPath}: ${err.message}`,
          endpoint: resolvedPath,
          ...(err.code !== undefined ? { code: err.code } : {}),
          cause: err
        })
      )
    }

    s.once("connect", onConnect)
    s.once("error", onError)
  })

  const parser = new NdjsonParser(maxFrameBytes)
  const session = new RpcWireSession({
    endpoint: resolvedPath,
    defaultRequestTimeoutMs,
    onNotification,
    ...(onClose !== undefined ? { onClose } : {}),
    writeLine: (line) =>
      new Promise<void>((resolve, reject) => {
        socket.write(`${line}\n`, (err) => {
          if (err) reject(err)
          else resolve()
        })
      }),
    closeUnderlying: () => {
      if (!socket.destroyed) socket.destroy()
    }
  })

  socket.on("data", (chunk: Buffer) => {
    try {
      const frames = parser.push(chunk)
      for (const frame of frames) {
        session.handleLine(frame)
      }
    } catch (err) {
      if (err instanceof FrameLimitError) {
        // Frames completed before the oversized one are still valid.
        for (const frame of err.completedFrames) {
          session.handleLine(frame)
        }
        session.handleProtocolError(
          new ZmuxProtocolError({
            message: err.message,
            detail: "frame_too_large",
            cause: err
          })
        )
      } else {
        session.handleProtocolError(
          new ZmuxProtocolError({
            message: `NDJSON framing error: ${err instanceof Error ? err.message : String(err)}`,
            detail: "framing_error",
            cause: err
          })
        )
      }
    }
  })

  socket.on("error", (err: Error) => {
    session.handleClosed(`UNIX socket error on ${resolvedPath}: ${err.message}`, err)
  })

  socket.on("close", () => {
    session.handleClosed(`UNIX socket ${resolvedPath} closed`)
  })

  return session
}

function decodeWebSocketData(data: unknown): Promise<Uint8Array> {
  if (typeof data === "string") {
    return Promise.resolve(encodeUtf8(data))
  }
  if (data instanceof Uint8Array) {
    return Promise.resolve(data)
  }
  if (data instanceof ArrayBuffer) {
    return Promise.resolve(new Uint8Array(data))
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.arrayBuffer().then((buf) => new Uint8Array(buf))
  }
  return Promise.resolve(encodeUtf8(String(data)))
}

export async function connectWebSocketSession(
  rawUrl: string,
  options: WebSocketDriverOptions | undefined,
  onNotification: (n: ZmuxNotification) => void,
  onClose?: () => void
): Promise<RpcWireSession> {
  const connectTimeoutMs = options?.connectTimeoutMs ?? 5_000
  const defaultRequestTimeoutMs = options?.defaultRequestTimeoutMs ?? 15_000
  const maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES

  let target
  try {
    target = buildWebSocketConnectTarget(rawUrl, options)
  } catch (err) {
    throw new ZmuxConnectionError({
      message: `Invalid WebSocket URL "${rawUrl}": ${err instanceof Error ? err.message : String(err)}`,
      endpoint: rawUrl,
      cause: err
    })
  }

  const createWs = (): WebSocketLike => {
    if (options?.webSocketFactory) {
      return options.webSocketFactory(
        target.url,
        target.protocols.length > 0 ? target.protocols : undefined
      )
    }
    const GlobalWs = globalThis.WebSocket
    if (typeof GlobalWs !== "function") {
      throw new ZmuxConnectionError({
        message:
          "Global WebSocket constructor is unavailable in this runtime; pass options.webSocketFactory",
        endpoint: rawUrl
      })
    }
    return (
      target.protocols.length > 0
        ? new GlobalWs(target.url, [...target.protocols])
        : new GlobalWs(target.url)
    ) as unknown as WebSocketLike
  }

  let ws: WebSocketLike
  try {
    ws = createWs()
  } catch (err) {
    if (err instanceof ZmuxConnectionError) throw err
    throw new ZmuxConnectionError({
      message: `Failed creating WebSocket for ${rawUrl}: ${err instanceof Error ? err.message : String(err)}`,
      endpoint: rawUrl,
      cause: err
    })
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      try {
        ws.close(1000, "connect timeout")
      } catch {
        // ignore
      }
      reject(
        new ZmuxTimeoutError({
          message: `Timed out connecting WebSocket to ${rawUrl} after ${connectTimeoutMs}ms`,
          timeoutMs: connectTimeoutMs,
          operation: "connect"
        })
      )
    }, connectTimeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      ws.removeEventListener("open", onOpen)
      ws.removeEventListener("error", onError)
      ws.removeEventListener("close", onClose)
    }

    const onOpen = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }

    const onError = (ev: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new ZmuxConnectionError({
          message: `WebSocket connection to ${rawUrl} failed`,
          endpoint: rawUrl,
          cause: ev
        })
      )
    }

    const onClose = (ev: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      const code =
        ev !== null &&
        typeof ev === "object" &&
        "code" in ev &&
        typeof (ev as { code: unknown }).code === "number"
          ? (ev as { code: number }).code
          : undefined
      reject(
        new ZmuxConnectionError({
          message: `WebSocket connection to ${rawUrl} closed before opening${code !== undefined ? ` (code ${code})` : ""}`,
          endpoint: rawUrl,
          ...(code !== undefined ? { code: String(code) } : {})
        })
      )
    }

    if (ws.readyState === 1) {
      settled = true
      clearTimeout(timer)
      resolve()
      return
    }

    ws.addEventListener("open", onOpen)
    ws.addEventListener("error", onError)
    ws.addEventListener("close", onClose)
  })

  let listenersAttached = false
  const detachListeners = () => {
    if (!listenersAttached) return
    listenersAttached = false
    ws.removeEventListener("message", onMessage)
    ws.removeEventListener("error", onError)
    ws.removeEventListener("close", onWsClose)
  }

  const session = new RpcWireSession({
    endpoint: rawUrl,
    defaultRequestTimeoutMs,
    onNotification,
    ...(onClose !== undefined ? { onClose } : {}),
    writeLine: (line) =>
      new Promise<void>((resolve, reject) => {
        try {
          ws.send(line)
          resolve()
        } catch (err) {
          reject(err)
        }
      }),
    closeUnderlying: () => {
      detachListeners()
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(1000, "client closed")
        }
      } catch {
        // ignore
      }
    }
  })

  // Serialize async WebSocket payload decoding (e.g. Blob.arrayBuffer) so frames
  // are always processed in arrival order and decode failures never become
  // unhandled promise rejections.
  let messageChain: Promise<void> = Promise.resolve()

  const processDecodedBytes = (bytes: Uint8Array) => {
    if (session.isClosed) return
    if (bytes.byteLength > maxFrameBytes) {
      session.handleProtocolError(
        new ZmuxProtocolError({
          message: `WebSocket frame exceeds limit (${bytes.byteLength} > ${maxFrameBytes} bytes)`,
          detail: "frame_too_large"
        })
      )
      return
    }
    const text = decodeUtf8(bytes)
    const lines = text.split(/\r?\n/)
    for (const rawLine of lines) {
      if (session.isClosed) return
      const trimmed = rawLine.trim()
      if (trimmed.length === 0) continue
      session.handleLine(trimmed)
    }
  }

  const onMessage = (ev: unknown) => {
    if (session.isClosed) return
    const data =
      ev !== null && typeof ev === "object" && "data" in ev
        ? (ev as { data: unknown }).data
        : ev
    messageChain = messageChain
      .then(() => decodeWebSocketData(data))
      .then(processDecodedBytes)
      .catch((err: unknown) => {
        if (session.isClosed) return
        session.handleProtocolError(
          new ZmuxProtocolError({
            message: `WebSocket frame decode error: ${err instanceof Error ? err.message : String(err)}`,
            detail: "framing_error",
            cause: err
          })
        )
      })
  }

  // Frames received before the socket closed may still be decoding, so let them
  // settle their requests before failing whatever remains pending.
  const closeAfterDrain = (reason: string, cause?: unknown) => {
    void messageChain.then(() => session.handleClosed(reason, cause))
  }

  const onError = (ev: unknown) => {
    detachListeners()
    closeAfterDrain(`WebSocket error on ${rawUrl}`, ev)
  }

  const onWsClose = (ev: unknown) => {
    detachListeners()
    const code =
      ev !== null &&
      typeof ev === "object" &&
      "code" in ev &&
      typeof (ev as { code: unknown }).code === "number"
        ? (ev as { code: number }).code
        : undefined
    closeAfterDrain(
      `WebSocket connection to ${rawUrl} closed${code !== undefined ? ` (code ${code})` : ""}`
    )
  }

  ws.addEventListener("message", onMessage)
  ws.addEventListener("error", onError)
  ws.addEventListener("close", onWsClose)
  listenersAttached = true

  return session
}

export function isZmuxErrorInstance(err: unknown): err is ZmuxTransportError {
  return (
    err instanceof ZmuxConnectionError ||
    err instanceof ZmuxRpcError ||
    err instanceof ZmuxNotFoundError ||
    err instanceof ZmuxPermissionError ||
    err instanceof ZmuxTimeoutError ||
    err instanceof ZmuxProtocolError
  )
}

export function coerceTransportError(err: unknown, endpoint?: string): ZmuxTransportError {
  if (isZmuxErrorInstance(err)) return err
  if (err !== null && typeof err === "object" && "code" in err && "message" in err) {
    const rec = err as { code: unknown; message: unknown; method?: unknown; data?: unknown }
    if (typeof rec.code === "number" && typeof rec.message === "string") {
      return mapRpcError({
        code: rec.code,
        message: rec.message,
        ...(typeof rec.method === "string" ? { method: rec.method } : {}),
        ...(rec.data !== undefined ? { data: rec.data } : {})
      })
    }
  }
  return new ZmuxConnectionError({
    message: err instanceof Error ? err.message : String(err),
    ...(endpoint !== undefined ? { endpoint } : {}),
    cause: err
  })
}

export function coerceConnectError(
  err: unknown,
  endpoint?: string
): ZmuxConnectionError | ZmuxTimeoutError {
  if (err instanceof ZmuxConnectionError || err instanceof ZmuxTimeoutError) {
    return err
  }
  return new ZmuxConnectionError({
    message: err instanceof Error ? err.message : String(err),
    ...(endpoint !== undefined ? { endpoint } : {}),
    cause: err
  })
}

export function invokeMemoryHandler(
  handlers: MemoryHandlers,
  method: string,
  params: Readonly<Record<string, unknown>> | undefined,
  emit: (n: ZmuxNotification) => void
): unknown {
  const ctx: MemoryHandlerContext = { method, emit }
  if (typeof handlers === "function") {
    return handlers(method, params, ctx)
  }
  const fn = handlers[method]
  if (typeof fn !== "function") {
    throw new ZmuxRpcError({
      code: -32601,
      message: `MethodNotFound: ${method}`,
      method,
      kind: "method_not_found"
    })
  }
  return fn(params, ctx)
}

export function trackSwitch(routes: Map<string, string>, notification: ZmuxNotification): void {
  if (notification.method === "client_switched" && routes.has(notification.params.client_id)) {
    routes.set(notification.params.client_id, notification.params.pane_id)
  }
}

export function publishNotification(
  pubsub: PubSub.PubSub<ZmuxNotification>,
  notification: ZmuxNotification
): boolean {
  return PubSub.publishUnsafe(pubsub, notification)
}

export function shutdownNotificationPubSub(pubsub: PubSub.PubSub<ZmuxNotification>): void {
  Effect.runFork(PubSub.shutdown(pubsub))
}
