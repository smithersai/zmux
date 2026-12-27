import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ZmuxProtocolError } from "../src/index.ts"
import { connectUnixSession, connectWebSocketSession } from "../src/internal/driver.ts"
import { createAutoRespondingWebSocketFactory } from "./ws-test-helpers.ts"

describe("transport drivers", () => {
  it.each(["close", "error"] as const)(
    "delivers a response still decoding on WebSocket %s",
    async (ending) => {
      const { factory } = createAutoRespondingWebSocketFactory((msg, sock) => {
        const blob = new Blob([
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })
        ])
        const read = blob.arrayBuffer.bind(blob)
        blob.arrayBuffer = () =>
          new Promise<ArrayBuffer>((resolve, reject) => {
            setTimeout(() => {
              read().then(resolve, reject)
            }, 25)
          })
        sock.emitMessage(blob)
        if (ending === "close") sock.emitClose(1000)
        else sock.emitError()
      })
      let markClosed = () => {}
      const closed = new Promise<void>((resolve) => {
        markClosed = resolve
      })
      const session = await connectWebSocketSession(
        "ws://127.0.0.1:7681/ws",
        { webSocketFactory: factory },
        () => {},
        () => markClosed()
      )

      await expect(session.request("daemon.shutdown", {})).resolves.toEqual({ ok: true })
      await closed
      expect(session.isClosed).toBe(true)
    }
  )

  it("delivers frames completed before an oversized NDJSON frame", async () => {
    const dir = fs.mkdtempSync("/tmp/zfx-")
    const socketPath = path.join(dir, "s.sock")
    const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })
    const server = net.createServer((socket) => {
      socket.on("error", () => {})
      socket.once("data", () => {
        socket.write(`${reply}\n${"x".repeat(512)}\n`)
      })
    })
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()))
    try {
      const session = await connectUnixSession(socketPath, { maxFrameBytes: 128 }, () => {})
      const [first, second] = await Promise.allSettled([
        session.request("daemon.shutdown", {}),
        session.request("daemon.ping", {})
      ])
      expect(first).toEqual({ status: "fulfilled", value: { ok: true } })
      expect(second.status === "rejected" && second.reason instanceof ZmuxProtocolError).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
