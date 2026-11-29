import type { WebSocketLike } from "../src/index.ts"

export interface MockWsRecord {
  readonly url: string
  readonly protocols?: ReadonlyArray<string>
  readonly sent: Array<string | Uint8Array>
  closedWith?: { readonly code?: number; readonly reason?: string }
  emitOpen(): void
  emitMessage(data: unknown): void
  emitError(err?: unknown): void
  emitClose(code?: number, reason?: string): void
}

/**
 * In-memory `WebSocketLike` endpoint for deterministic unit tests of the
 * `ZmuxTransport.webSocket` framing, auth, timeout, and error-handling logic.
 */
export function createLoopbackWebSocketFactory(
  onConnect: (socket: MockWsRecord) => void
): (url: string, protocols?: ReadonlyArray<string>) => WebSocketLike {
  return (url, protocols) => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    const sent: Array<string | Uint8Array> = []
    let readyState = 0

    const dispatch = (type: string, ev: unknown) => {
      const set = listeners.get(type)
      if (!set) return
      for (const fn of [...set]) fn(ev)
    }

    const record: MockWsRecord = {
      url,
      ...(protocols !== undefined ? { protocols } : {}),
      sent,
      emitOpen() {
        readyState = 1
        dispatch("open", {})
      },
      emitMessage(data: unknown) {
        dispatch("message", { data })
      },
      emitError(err?: unknown) {
        dispatch("error", err ?? new Error("ws error"))
      },
      emitClose(code?: number, reason?: string) {
        readyState = 3
        dispatch("close", { code, reason })
      }
    }

    const ws: WebSocketLike = {
      get readyState() {
        return readyState
      },
      send(data) {
        sent.push(data)
        dispatch("_client_sent", data)
      },
      close(code, reason) {
        readyState = 3
        record.closedWith = {
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {})
        }
        dispatch("close", { code: code ?? 1000, reason: reason ?? "" })
      },
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      }
    }

    queueMicrotask(() => onConnect(record))
    return ws
  }
}

export function createAutoRespondingWebSocketFactory(
  handler: (
    msg: { readonly id?: number; readonly method: string; readonly params?: Record<string, unknown> },
    socket: MockWsRecord
  ) => void
): {
  readonly factory: (url: string, protocols?: ReadonlyArray<string>) => WebSocketLike
  readonly sockets: Array<MockWsRecord>
} {
  const sockets: Array<MockWsRecord> = []
  const factory = (url: string, protocols?: ReadonlyArray<string>): WebSocketLike => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    const sent: Array<string | Uint8Array> = []
    let readyState = 0

    const dispatch = (type: string, ev: unknown) => {
      const set = listeners.get(type)
      if (!set) return
      for (const fn of [...set]) fn(ev)
    }

    const record: MockWsRecord = {
      url,
      ...(protocols !== undefined ? { protocols } : {}),
      sent,
      emitOpen() {
        readyState = 1
        dispatch("open", {})
      },
      emitMessage(data: unknown) {
        dispatch("message", { data })
      },
      emitError(err?: unknown) {
        dispatch("error", err ?? new Error("ws error"))
      },
      emitClose(code?: number, reason?: string) {
        readyState = 3
        dispatch("close", { code, reason })
      }
    }
    sockets.push(record)

    const ws: WebSocketLike = {
      get readyState() {
        return readyState
      },
      send(data) {
        sent.push(data)
        const text = typeof data === "string" ? data : new TextDecoder().decode(data)
        const parsed = JSON.parse(text) as {
          id?: number
          method: string
          params?: Record<string, unknown>
        }
        queueMicrotask(() => handler(parsed, record))
      },
      close(code, reason) {
        readyState = 3
        record.closedWith = {
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {})
        }
        dispatch("close", { code: code ?? 1000, reason: reason ?? "" })
      },
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      }
    }

    queueMicrotask(() => record.emitOpen())
    return ws
  }

  return { factory, sockets }
}
