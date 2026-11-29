import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"

export function findZmuxdBinary(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const repoBin = path.resolve(here, "../../../zig-out/bin/zmuxd")
  if (fs.existsSync(repoBin)) return repoBin
  const envBin = process.env.ZMUXD_BIN
  if (envBin && fs.existsSync(envBin)) return envBin
  return null
}

export interface LiveZmuxdFixture {
  readonly socketPath: string
  readonly dir: string
  readonly proc: ChildProcess
  stop(): Promise<void>
}

function canConnectSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection({ path: socketPath })
    s.once("connect", () => {
      s.destroy()
      resolve(true)
    })
    s.once("error", () => {
      s.destroy()
      resolve(false)
    })
  })
}

export async function startIsolatedZmuxd(binary: string): Promise<LiveZmuxdFixture> {
  // Keep socket path short for macOS 103-byte sun_path limit and private 0700 mode.
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const dir = path.join("/tmp", `zfx-${suffix}`)
  fs.mkdirSync(dir, { mode: 0o700, recursive: true })
  const socketPath = path.join(dir, "s.sock")

  const proc = spawn(binary, ["--socket", socketPath, "--idle-seconds", "120"], {
    stdio: "ignore"
  })

  const deadline = Date.now() + 5_000
  let ready = false
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`zmuxd exited prematurely with code ${proc.exitCode}`)
    }
    if (await canConnectSocket(socketPath)) {
      ready = true
      break
    }
    await new Promise((r) => setTimeout(r, 25))
  }

  if (!ready) {
    proc.kill("SIGKILL")
    fs.rmSync(dir, { recursive: true, force: true })
    throw new Error(`zmuxd did not become ready at ${socketPath}`)
  }

  return {
    socketPath,
    dir,
    proc,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (proc.exitCode === null) proc.kill("SIGKILL")
            resolve()
          }, 2_000)
          proc.once("exit", () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

export interface LiveBridgeHandle {
  readonly wsUrl: string
  readonly token: string
  close(): Promise<void>
}

export async function startLiveWsBridge(socketPath: string): Promise<LiveBridgeHandle> {
  const pkg = "@smithers/zmux/bridge"
  const mod = (await import(/* @vite-ignore */ pkg)) as {
    ZmuxBridge: new (opts: {
      socketPath: string
      host: string
      port: number
      token: string
    }) => {
      start(): Promise<{ wsUrl: string }>
      close(): Promise<void>
    }
  }
  const token = `tok-${Math.random().toString(36).slice(2)}`
  const bridge = new mod.ZmuxBridge({
    socketPath,
    host: "127.0.0.1",
    port: 0,
    token
  })
  const info = await bridge.start()
  return {
    wsUrl: info.wsUrl,
    token,
    close: () => bridge.close()
  }
}
