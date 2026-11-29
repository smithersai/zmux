# @smithers/zmux-effect

Idiomatic Effect v4 and VibeLang SDK for `zmux`, with typed errors, Effect Schemas, runtime-agnostic transports, and scoped multi-client PTY attachment.

## Highlights

- **Typed Error Hierarchy (`src/Errors.vibe`)**: `ZmuxConnectionError`, `ZmuxRpcError`, `ZmuxNotFoundError`, `ZmuxPermissionError`, `ZmuxTimeoutError`, and `ZmuxProtocolError`, plus `mapRpcError`.
- **Effect Schemas (`src/Schemas.vibe`)**: `SessionInfo`, `WindowInfo`, `PaneInfo`, `MuxSnapshot`, `ClientInfo`, `ClientMode`, `CaptureFormat`, `ScreenResult`, `ExecResult`, `WaitCondition`, `AttachOptions`, `PaneOutputEvent`, and `ZmuxNotification`.
- **Transports (`src/Transport.vibe`)**:
  - `ZmuxTransport.unix(socketPath?, options?)` for local `zmuxd` UNIX-domain sockets in Node and Bun.
  - `ZmuxTransport.webSocket(url, options?)` for `zmux-ws` or Cloudflare Worker WebSocket bridges in browsers, Workers, Node, and Bun.
  - `ZmuxTransport.memory(handlers)` and `ZmuxTransport.makeMemory(handlers)` for deterministic Effect tests without mocks.
- **Client Service (`src/Client.vibe`)**: `ZmuxClient` covering daemon, session, window, pane, multiplayer mode (`readOnly` viewer vs writable driver), scoped `attach()` with automatic `client.detach` on Scope release, and live `Stream` output and events.

## Usage (VibeLang)

```vibe
import { ZmuxClient } from "@smithers/zmux-effect"

export function main() {
  provide ZmuxClient.unix() {
    const pane = ZmuxClient.createSession({ name: "work", shell: "/bin/sh" })
    const res = ZmuxClient.execPane(pane.paneId, "uname -a")
    Console.log(res.exitCode, res.output)

    Effect.scoped {
      const attached = ZmuxClient.attach(pane.paneId, { readOnly: true })
      attached.setReadOnly(false)
      attached.write("echo hello\n")
      const chunks = Stream.runCollect(attached.output.take(1))
      Console.log(chunks)
    }
  }
}
```

## Development

```sh
pnpm install
pnpm run check
pnpm run build
pnpm test
```
