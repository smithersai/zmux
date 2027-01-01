import type { Connector } from "./log.ts"

/** Local daemon socket (Node and Bun). */
export function unixConnector(path: string): Connector {
  return async (events) => {
    const net = await import("node:net")
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path })
      let open = false
      socket.once("connect", () => {
        open = true
        resolve({
          send: (line) => void socket.write(`${line}\n`),
          close: () => void socket.destroy()
        })
      })
      socket.on("data", (chunk: Uint8Array) => events.data(chunk))
      socket.on("error", (error) => {
        if (!open) reject(error)
      })
      socket.on("close", () => {
        if (open) events.closed("socket closed")
      })
    })
  }
}

/** `zmux-ws` bridge (browsers, Workers, Node, Bun). One frame per message. */
export function webSocketConnector(url: string, token?: string): Connector {
  return (events) =>
    new Promise((resolve, reject) => {
      const protocols = token === undefined ? [] : ["zmux-v1", `zmux-token.${token}`]
      const socket = new WebSocket(url, protocols)
      const encoder = new TextEncoder()
      let open = false
      socket.binaryType = "arraybuffer"
      socket.onopen = () => {
        open = true
        resolve({ send: (line) => socket.send(line), close: () => socket.close() })
      }
      socket.onmessage = ({ data }) => {
        const text = typeof data === "string"
        const bytes = text ? encoder.encode(data) : new Uint8Array(data as ArrayBuffer)
        events.data(bytes)
        if (bytes.at(-1) !== 10) events.data(Uint8Array.of(10))
      }
      socket.onclose = () => {
        if (open) events.closed("websocket closed")
        else reject(new Error("websocket refused"))
      }
    })
}
