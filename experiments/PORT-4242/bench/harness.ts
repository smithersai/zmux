/** Isolated zmuxd, deterministic panes, and a fault-injecting socket proxy. */
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import net from "node:net"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { unixConnector } from "../src/connectors.ts"
import { PaneLog } from "../src/log.ts"
// @ts-ignore -- plain JS so the pane process can share it
import { workload } from "./workload.mjs"

const here = dirname(fileURLToPath(import.meta.url))
export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export interface Daemon {
  readonly socketPath: string
  readonly dir: string
  readonly control: PaneLog
  stop(): Promise<void>
}

export async function startDaemon(): Promise<Daemon> {
  const bin = process.env.ZMUXD_BIN ?? join(here, "../../../zig-out/bin/zmuxd")
  const dir = mkdtempSync(join(process.env.PORT_TMP ?? "/tmp", "pl-"))
  const socketPath = join(dir, "s.sock")
  const child = spawn(bin, ["--socket", socketPath, "--idle-seconds", "300"], { stdio: "ignore" })
  const exited = new Promise<void>((done) => child.once("exit", () => done()))
  const control = new PaneLog(unixConnector(socketPath), { maxDowntimeMs: 5_000 })
  await control.request("daemon.ping")
  return {
    socketPath,
    dir,
    control,
    async stop() {
      control.close()
      child.kill("SIGTERM")
      const forced = setTimeout(() => child.kill("SIGKILL"), 3_000)
      await exited
      clearTimeout(forced)
    }
  }
}

export interface PaneSpec {
  readonly bytes: number
  /** Bytes per second, 0 for flat out. */
  readonly rate: number
  readonly seed: number
  readonly period?: number
  readonly scrollbackBytes?: number
  /** Stay alive and quiet after the output instead of exiting. */
  readonly linger?: boolean
}

export interface Pane {
  readonly id: string
  readonly expected: Buffer
  go(): Promise<void>
}

/** A pane that prints `R`, waits for a line, then prints its workload and exits 7. */
export async function startPane(daemon: Daemon, spec: PaneSpec): Promise<Pane> {
  const emit = join(here, "emit.mjs")
  const args = [spec.bytes, spec.rate, spec.seed, spec.period ?? 0].join(" ")
  const after = spec.linger ? "sleep 300" : "exit 7"
  const created = (await daemon.control.request("session.create", {
    shell: "/bin/sh",
    command: `stty -echo -onlcr; printf R; read go; '${process.execPath}' '${emit}' ${args}; ${after}`,
    ...(spec.scrollbackBytes ? { scrollbackBytes: spec.scrollbackBytes } : {})
  })) as { paneId: string }
  const id = created.paneId
  for (;;) {
    const seen = (await daemon.control.request("session.capture", { sessionId: id })) as { text: string }
    if (seen.text === "R") break
    await sleep(5)
  }
  return {
    id,
    expected: Buffer.concat([Buffer.from("R"), workload(spec.bytes, spec.seed, spec.period ?? 0)]),
    go: async () => {
      await daemon.control.request("session.send", { sessionId: id, text: "go", enter: true })
    }
  }
}

export interface Proxy {
  readonly path: string
  cuts: number
  /** Drop every connection. */
  cut(): void
  /** Refuse new connections while true. */
  refuse: boolean
  /** Stop reading from the daemon, so its send queue fills. */
  stall(on: boolean): void
  /** Swallow daemon bytes without closing: a half-open link. */
  blackhole: boolean
  close(): void
}

export async function startProxy(daemon: Daemon, name = "proxy"): Promise<Proxy> {
  const path = join(daemon.dir, `${name}.sock`)
  const live = new Set<{ near: net.Socket; far: net.Socket }>()
  let stalled = false
  const server = net.createServer((near) => {
    if (proxy.refuse) return void near.destroy()
    const far = net.createConnection({ path: daemon.socketPath })
    const pair = { near, far }
    live.add(pair)
    const swallow = proxy.blackhole
    const end = () => {
      live.delete(pair)
      near.destroy()
      far.destroy()
    }
    near.on("data", (d) => far.write(d))
    far.on("data", (d) => {
      if (proxy.blackhole && !swallow) return
      if (!near.write(d)) {
        far.pause()
        near.once("drain", () => stalled || far.resume())
      }
    })
    for (const s of [near, far]) s.on("error", end).on("close", end)
    if (stalled) far.pause()
  })
  const proxy: Proxy = {
    path,
    cuts: 0,
    refuse: false,
    blackhole: false,
    cut() {
      proxy.cuts += live.size > 0 ? 1 : 0
      for (const { near, far } of [...live]) {
        near.destroy()
        far.destroy()
      }
    },
    stall(on) {
      stalled = on
      for (const { far } of live) on ? far.pause() : far.resume()
    },
    close() {
      proxy.cut()
      server.close()
    }
  }
  await new Promise<void>((done) => server.listen(path, done))
  return proxy
}

export interface Verdict {
  readonly received: number
  readonly missing: number
  /** Bytes delivered that are not the expected byte at that place. */
  readonly correct: boolean
}

/** Byte-exact comparison of what a consumer stored with what the pane printed. */
export function judge(got: Buffer, expected: Buffer): Verdict {
  return {
    received: got.length,
    missing: expected.length - got.length,
    correct: got.equals(expected)
  }
}
