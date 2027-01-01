import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { pathToFileURL } from "node:url"
import { sleep, startDaemon, startPane, startProxy, type Daemon } from "../bench/harness.ts"
import { webSocketConnector } from "../src/connectors.ts"
import { PaneLog } from "../src/log.ts"

let daemon: Daemon
before(async () => {
  daemon = await startDaemon()
})
after(() => daemon.stop())

const script = join(import.meta.dirname, "../demo/mirror.ts")
const mirror = (args: string[]) => {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "ignore", "inherit"] })
  return { child, code: new Promise<number | null>((done) => child.once("close", done)) }
}

test("mirrors killed with SIGKILL and cut off mid-run end up byte identical", async () => {
  const mib = 1024 * 1024
  const panes = []
  for (let seed = 21; seed < 25; seed += 1) panes.push(await startPane(daemon, { bytes: mib, rate: mib / 2, seed }))
  const proxy = await startProxy(daemon, "mirror")
  const dir = join(daemon.dir, "out")
  const args = [proxy.path, dir, ...panes.map((p) => p.id)]
  await Promise.all(panes.map((p) => p.go()))
  let kills = 0
  for (; kills < 4; kills += 1) {
    const { child, code } = mirror(args)
    await sleep(300)
    proxy.cut()
    await sleep(100 + kills * 13)
    child.kill("SIGKILL")
    assert.equal(await code, null)
  }
  assert.equal(await mirror(args).code, 0)
  for (const pane of panes) {
    const [name, ...extra] = readdirSync(dir).filter((f) => f.startsWith(pane.id))
    assert.deepEqual(extra, [])
    assert.ok(readFileSync(join(dir, name!)).equals(pane.expected))
  }
  proxy.close()
})

test("the same engine runs through the repository's WebSocket bridge", async () => {
  const bridgePath = join(import.meta.dirname, "../../../sdk/ts/src/bridge.ts")
  const { ZmuxBridge } = await import(pathToFileURL(bridgePath).href)
  const token = "local-test"
  const bridge = new ZmuxBridge({ socketPath: daemon.socketPath, host: "127.0.0.1", port: 0, token })
  const { wsUrl } = await bridge.start()
  const pane = await startPane(daemon, { bytes: 1_000_000, rate: 2_000_000, seed: 31 })
  const log = new PaneLog(webSocketConnector(wsUrl, token))
  const records = log.follow(pane.id)
  await pane.go()
  const parts: Uint8Array[] = []
  for await (const r of records) if (r.kind === "bytes") parts.push(r.bytes)
  assert.ok(Buffer.concat(parts).equals(pane.expected))
  log.close()
  await bridge.close()
})
