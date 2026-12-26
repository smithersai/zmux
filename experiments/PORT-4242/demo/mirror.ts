/**
 * Mirror panes to local files that survive this process being killed.
 *
 *   node demo/mirror.ts <socket | ws://...> <dir> <paneId...>
 *
 * There is no cursor file: a mirror file holds one generation from its first
 * byte, so its length is the cursor. Bytes and progress cannot disagree after
 * a crash. Gaps go to `<file>.gaps` before the zero fill that keeps offsets true.
 */
import { appendFileSync, closeSync, ftruncateSync, mkdirSync, openSync, readdirSync, statSync, writeSync } from "node:fs"
import { join } from "node:path"
import { unixConnector, webSocketConnector } from "../src/connectors.ts"
import { PaneLog, type Cursor } from "../src/log.ts"

const [endpoint, dir, ...panes] = process.argv.slice(2)
if (endpoint === undefined || dir === undefined || panes.length === 0) {
  console.error("usage: mirror.ts <socket | ws://...> <dir> <paneId...>")
  process.exit(2)
}
mkdirSync(dir, { recursive: true })
const connector = /^wss?:/.test(endpoint)
  ? webSocketConnector(endpoint, process.env.ZMUX_TOKEN)
  : unixConnector(endpoint)
const log = new PaneLog(connector)
const file = (pane: string, generation: number) => join(dir, `${pane}.g${generation}.log`)

function saved(pane: string): Cursor | "start" {
  const prefix = `${pane}.g`
  const generations = readdirSync(dir!)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".log"))
    .map((name) => Number(name.slice(prefix.length, -4)))
  if (generations.length === 0) return "start"
  const generation = Math.max(...generations)
  return { generation, offset: statSync(file(pane, generation)).size }
}

async function mirror(pane: string): Promise<void> {
  for await (const r of log.follow(pane, { from: saved(pane) })) {
    if (r.kind === "end") {
      console.log(JSON.stringify({ pane, end: r.reason, exitCode: r.exitCode, bytes: r.next.offset }))
    } else if (r.kind === "gap") {
      const path = file(pane, r.generation)
      appendFileSync(`${path}.gaps`, `${JSON.stringify({ from: r.from, to: r.to, reason: r.reason })}\n`)
      if (r.to !== null) {
        const fd = openSync(path, "a")
        ftruncateSync(fd, r.to)
        closeSync(fd)
      }
    } else if (r.kind === "bytes") {
      const fd = openSync(file(pane, r.generation), "a")
      for (let at = 0; at < r.bytes.byteLength; ) at += writeSync(fd, r.bytes, at)
      closeSync(fd)
    }
  }
}

const results = await Promise.allSettled(panes.map(mirror))
for (const r of results) if (r.status === "rejected") console.error(String(r.reason))
log.close()
process.exitCode = results.some((r) => r.status === "rejected") ? 1 : 0
