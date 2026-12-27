/**
 * Pure, runtime-agnostic JSON-RPC 2.0 wire framing, base64 codecs,
 * WebSocket auth URL/subprotocol helpers, and pane output offset reconciler.
 *
 * Intentionally free of any `node:*` imports so `@smithers/zmux-effect` runs
 * cleanly in browsers, Cloudflare Workers, Node, and Bun.
 */

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const WS_PROTOCOL_NAME = "zmux-v1"
export const WS_TOKEN_SUBPROTOCOL_PREFIX = "zmux-token."

const textDecoder = new TextDecoder("utf-8", { fatal: false })
const textEncoder = new TextEncoder()

export class FrameLimitError extends Error {
  readonly byteLength: number
  readonly maxFrameBytes: number
  /** Frames completed earlier in the same `push` call, in arrival order. */
  readonly completedFrames: ReadonlyArray<string>

  constructor(byteLength: number, maxFrameBytes: number, completedFrames: ReadonlyArray<string> = []) {
    super(`NDJSON frame exceeds limit (${byteLength} > ${maxFrameBytes} bytes)`)
    this.name = "FrameLimitError"
    this.byteLength = byteLength
    this.maxFrameBytes = maxFrameBytes
    this.completedFrames = completedFrames
  }
}

/**
 * Bounded newline-delimited JSON (NDJSON) frame parser.
 */
export class NdjsonParser {
  readonly maxFrameBytes: number
  private chunks: Uint8Array[] = []
  private bufferedBytes = 0

  constructor(maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  reset(): void {
    this.chunks = []
    this.bufferedBytes = 0
  }

  push(input: Uint8Array | string): string[] {
    const data = typeof input === "string" ? textEncoder.encode(input) : input
    if (data.byteLength === 0) return []

    const frames: string[] = []
    let sliceStart = 0

    for (let i = 0; i < data.byteLength; i += 1) {
      if (data[i] !== 0x0a) continue

      const segment = data.subarray(sliceStart, i)
      const totalBytes = this.bufferedBytes + segment.byteLength
      if (totalBytes > this.maxFrameBytes) {
        this.reset()
        throw new FrameLimitError(totalBytes, this.maxFrameBytes, frames)
      }

      const combined = this.takeBufferedWith(segment, totalBytes)
      const trimmedLen =
        combined.byteLength > 0 && combined[combined.byteLength - 1] === 0x0d
          ? combined.byteLength - 1
          : combined.byteLength
      if (trimmedLen > 0) {
        const line = textDecoder.decode(combined.subarray(0, trimmedLen))
        if (line.trim().length > 0) {
          frames.push(line)
        }
      }
      sliceStart = i + 1
    }

    if (sliceStart < data.byteLength) {
      const remainder = data.subarray(sliceStart)
      const nextTotal = this.bufferedBytes + remainder.byteLength
      if (nextTotal > this.maxFrameBytes) {
        this.reset()
        throw new FrameLimitError(nextTotal, this.maxFrameBytes, frames)
      }
      const copy = new Uint8Array(remainder.byteLength)
      copy.set(remainder)
      this.chunks.push(copy)
      this.bufferedBytes = nextTotal
    }

    return frames
  }

  private takeBufferedWith(tail: Uint8Array, totalBytes: number): Uint8Array {
    if (this.chunks.length === 0) return tail
    const out = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    if (tail.byteLength > 0) {
      out.set(tail, offset)
    }
    this.chunks = []
    this.bufferedBytes = 0
    return out
  }
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64_ALPHABET.length; i += 1) {
    table[B64_ALPHABET.charCodeAt(i)] = i
  }
  return table
})()

export function encodeBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ""
  let out = ""
  const len = bytes.byteLength
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = bytes[i + 1] ?? 0
    const b2 = bytes[i + 2] ?? 0
    const triplet = (b0 << 16) | (b1 << 8) | b2
    out += B64_ALPHABET[(triplet >>> 18) & 63]
    out += B64_ALPHABET[(triplet >>> 12) & 63]
    out += i + 1 < len ? B64_ALPHABET[(triplet >>> 6) & 63] : "="
    out += i + 2 < len ? B64_ALPHABET[triplet & 63] : "="
  }
  return out
}

export function decodeBase64(encoded: string): Uint8Array {
  if (encoded.length === 0) return new Uint8Array(0)
  const clean = encoded.replace(/[\r\n\s]/g, "")
  if (clean.length === 0) return new Uint8Array(0)
  if (clean.length % 4 === 1) {
    throw new Error("Invalid base64 input length")
  }
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0
  const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - pad)
  const out = new Uint8Array(outLen)
  let pos = 0
  for (let i = 0; i < clean.length; i += 4) {
    const code0 = clean.charCodeAt(i)
    const code1 = clean.charCodeAt(i + 1)
    const c0 = code0 < 128 ? (B64_LOOKUP[code0] ?? -1) : -1
    const c1 = code1 < 128 ? (B64_LOOKUP[code1] ?? -1) : -1
    const ch2 = clean[i + 2]
    const ch3 = clean[i + 3]
    const isLastQuad = i + 4 >= clean.length
    const pad2 = ch2 === "=" || ch2 === undefined
    const pad3 = ch3 === "=" || ch3 === undefined
    if (pad2 && !pad3) {
      throw new Error("Invalid base64 padding")
    }
    if ((pad2 || pad3) && !isLastQuad) {
      throw new Error("Invalid base64 padding")
    }
    const code2 = ch2 !== undefined ? ch2.charCodeAt(0) : -1
    const code3 = ch3 !== undefined ? ch3.charCodeAt(0) : -1
    const c2 = pad2 ? 0 : code2 < 128 ? (B64_LOOKUP[code2] ?? -1) : -1
    const c3 = pad3 ? 0 : code3 < 128 ? (B64_LOOKUP[code3] ?? -1) : -1
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error("Invalid base64 character")
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    if (pos < outLen) out[pos++] = (triplet >>> 16) & 0xff
    if (pos < outLen) out[pos++] = (triplet >>> 8) & 0xff
    if (pos < outLen) out[pos++] = triplet & 0xff
  }
  return out
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

export function encodeUtf8(text: string): Uint8Array {
  return textEncoder.encode(text)
}

export interface ParsedRpcResponse {
  readonly kind: "response"
  readonly id: number
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

export interface ParsedRpcNotification {
  readonly kind: "notification"
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface ParsedRpcInvalid {
  readonly kind: "invalid"
  readonly message: string
}

export type ParsedRpcMessage =
  | ParsedRpcResponse
  | ParsedRpcNotification
  | ParsedRpcInvalid

export function serializeJsonRpcRequest(
  id: number,
  method: string,
  params?: Readonly<Record<string, unknown>>
): string {
  return params !== undefined
    ? JSON.stringify({ jsonrpc: "2.0", id, method, params })
    : JSON.stringify({ jsonrpc: "2.0", id, method })
}

export function parseJsonRpcLine(line: string): ParsedRpcMessage {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (err) {
    return {
      kind: "invalid",
      message: `Invalid JSON-RPC frame: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", message: "JSON-RPC frame must be an object" }
  }

  const msg = parsed as Record<string, unknown>

  if ("id" in msg && ("result" in msg || "error" in msg)) {
    const id = msg.id
    if (typeof id !== "number") {
      return { kind: "invalid", message: "JSON-RPC response id must be numeric" }
    }
    if ("error" in msg && msg.error !== undefined) {
      const errObj = msg.error
      if (errObj === null || typeof errObj !== "object" || Array.isArray(errObj)) {
        return { kind: "invalid", message: "JSON-RPC error field must be an object" }
      }
      const record = errObj as Record<string, unknown>
      const code = typeof record.code === "number" ? record.code : -32603
      const message = typeof record.message === "string" ? record.message : "Unknown RPC error"
      return {
        kind: "response",
        id,
        error: {
          code,
          message,
          ...(record.data !== undefined ? { data: record.data } : {})
        }
      }
    }
    return {
      kind: "response",
      id,
      result: msg.result
    }
  }

  if (typeof msg.method === "string" && msg.method.length > 0) {
    const params =
      msg.params !== null && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {}
    return {
      kind: "notification",
      method: msg.method,
      params
    }
  }

  return { kind: "invalid", message: "Unrecognized JSON-RPC message shape" }
}

export interface WebSocketConnectTarget {
  readonly url: string
  readonly protocols: ReadonlyArray<string>
}

export function buildWebSocketConnectTarget(
  rawUrl: string,
  options?: {
    readonly token?: string
    readonly authMode?: "subprotocol" | "query"
    readonly protocols?: ReadonlyArray<string>
  }
): WebSocketConnectTarget {
  const protocols: string[] = [...(options?.protocols ?? [])]
  let finalUrl = rawUrl

  if (options?.token && options.token.length > 0) {
    const mode = options.authMode ?? "subprotocol"
    if (mode === "query") {
      const parsed = new URL(rawUrl)
      parsed.searchParams.set("token", options.token)
      finalUrl = parsed.toString()
    } else {
      if (!protocols.includes(WS_PROTOCOL_NAME)) {
        protocols.push(WS_PROTOCOL_NAME)
      }
      protocols.push(`${WS_TOKEN_SUBPROTOCOL_PREFIX}${options.token}`)
    }
  }

  return { url: finalUrl, protocols }
}

/**
 * Stateful offset-and-generation byte-stream reconciler for attached panes.
 * Deduplicates overlapping bytes between initial attach replay and live
 * `pane_output` push notifications.
 */
export class OutputReconciler {
  paneId: string
  generation: number
  nextOffset: number | null

  constructor(paneId: string, generation: number, replayEndOffset: number | null) {
    this.paneId = paneId
    this.generation = generation
    this.nextOffset = replayEndOffset
  }

  switchPane(paneId: string, generation = 0, endOffset: number | null = null): void {
    this.paneId = paneId
    this.generation = generation
    this.nextOffset = endOffset
  }

  applyOutput(params: {
    readonly pane_id: string
    readonly data_base64: string
    readonly offset: number
    readonly generation: number
  }): Uint8Array {
    if (params.pane_id !== this.paneId) return new Uint8Array(0)
    if (params.generation < this.generation) return new Uint8Array(0)

    if (params.generation > this.generation) {
      this.generation = params.generation
      this.nextOffset = null
    }

    const raw = decodeBase64(params.data_base64)
    const previous = this.nextOffset ?? params.offset
    const skip = Math.min(Math.max(0, previous - params.offset), raw.byteLength)
    this.nextOffset = Math.max(previous, params.offset + raw.byteLength)

    if (skip >= raw.byteLength) return new Uint8Array(0)
    return skip === 0 ? raw : raw.subarray(skip)
  }

  applyDropped(params: {
    readonly pane_id: string
    readonly resume_offset: number
    readonly generation: number
  }): void {
    if (params.pane_id !== this.paneId) return
    if (params.generation < this.generation) return
    if (params.generation > this.generation) {
      this.generation = params.generation
      this.nextOffset = params.resume_offset
    } else {
      this.nextOffset = Math.max(this.nextOffset ?? 0, params.resume_offset)
    }
  }

  applyRespawned(params: { readonly pane_id: string; readonly generation: number }): void {
    if (params.pane_id !== this.paneId) return
    if (params.generation <= this.generation) return
    this.generation = params.generation
    this.nextOffset = null
  }
}
