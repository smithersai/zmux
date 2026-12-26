/** Same panes, same faults, three consumers. Usage: node bench/run.ts [repeats] [filter] */
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { judge, sleep, startDaemon, startPane, startProxy, type Pane, type PaneSpec, type Proxy } from "./harness.ts"

const repeats = Number(process.argv[2] ?? 3)
const filter = process.argv[3] ?? ""
const arms = ["today", "resume", "panelog"] as const
const mib = 1024 * 1024
const daemon = await startDaemon()

interface Scenario {
  readonly name: string
  readonly panes: number
  readonly spec: Omit<PaneSpec, "seed">
  readonly slowMs?: number
  /** Runs once the consumer is attached. Must start the panes itself. */
  faults(proxy: Proxy, start: () => Promise<void>): Promise<void>
}

const plain = async (_: Proxy, start: () => Promise<void>) => start()
const outage = (ms: number) => async (proxy: Proxy, start: () => Promise<void>) => {
  await start()
  await sleep(200)
  proxy.refuse = true
  proxy.cut()
  await sleep(ms)
  proxy.refuse = false
}

const scenarios: Scenario[] = [
  { name: "clean", panes: 1, spec: { bytes: 4 * mib, rate: 4 * mib }, faults: plain },
  { name: "one cut", panes: 1, spec: { bytes: 4 * mib, rate: 4 * mib }, faults: outage(0) },
  {
    name: "cut every 80 ms",
    panes: 1,
    spec: { bytes: 4 * mib, rate: 4 * mib },
    async faults(proxy, start) {
      await start()
      for (let i = 0; i < 12; i += 1) {
        await sleep(80)
        proxy.cut()
      }
    }
  },
  { name: "600 ms outage", panes: 1, spec: { bytes: 4 * mib, rate: 4 * mib }, faults: outage(600) },
  {
    name: "link stalls 700 ms",
    panes: 1,
    spec: { bytes: 4 * mib, rate: 4 * mib },
    async faults(proxy, start) {
      await start()
      await sleep(150)
      proxy.stall(true)
      await sleep(700)
      proxy.stall(false)
    }
  },
  { name: "slow consumer", panes: 1, slowMs: 5, spec: { bytes: 3 * mib, rate: 3 * mib }, faults: plain },
  {
    // Control: more is lost than the daemon retains, so nobody can be complete.
    name: "outage past the ring",
    panes: 1,
    spec: { bytes: 4 * mib, rate: 4 * mib, scrollbackBytes: 512 * 1024 },
    faults: outage(600)
  },
  { name: "bulk 48 MiB", panes: 1, spec: { bytes: 48 * mib, rate: 12 * mib }, faults: plain },
  { name: "fleet of 16", panes: 16, spec: { bytes: mib / 2, rate: mib / 4 }, faults: plain },
  { name: "fleet of 64", panes: 64, spec: { bytes: mib / 4, rate: mib / 8 }, faults: plain },
  { name: "fleet of 64, one cut", panes: 64, spec: { bytes: mib / 4, rate: mib / 8 }, faults: outage(0) }
]

const droppedEvents = async () =>
  ((await daemon.control.request("daemon.ping")) as { droppedEvents: number }).droppedEvents

async function trial(scenario: Scenario, arm: string, seed: number) {
  const proxy = await startProxy(daemon, `p${seed}${arm[0]}`)
  const panes: Pane[] = []
  for (let i = 0; i < scenario.panes; i += 1) {
    panes.push(await startPane(daemon, { ...scenario.spec, seed: seed * 1000 + i }))
  }
  const outDir = join(daemon.dir, `${scenario.name.replaceAll(/\W+/g, "-")}-${arm}-${seed}`)
  mkdirSync(outDir)
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "consumer.ts"), arm, proxy.path, outDir, String(scenario.slowMs ?? 0), ...panes.map((p) => p.id)],
    { stdio: ["ignore", "pipe", "inherit"] }
  )
  let text = ""
  child.stdout.on("data", (d) => (text += d))
  const done = new Promise<void>((ok) => child.once("close", () => ok()))
  while (((await daemon.control.request("client.list")) as unknown[]).length < panes.length) await sleep(20)
  const droppedBefore = await droppedEvents()
  await scenario.faults(proxy, async () => void (await Promise.all(panes.map((p) => p.go()))))
  const killer = setTimeout(() => child.kill("SIGKILL"), 60_000)
  await done
  clearTimeout(killer)
  proxy.close()
  // The daemon sheds output when its 1 MiB send queue fills. A busy machine can
  // cause that on a healthy link, so both numbers belong next to the result.
  const dropped = (await droppedEvents()) - droppedBefore
  const load = Math.round(loadavg()[0]!)
  const report = JSON.parse(text || '{"outcomes":[],"cpuMs":-1,"rssMiB":-1}')
  let complete = 0
  let missing = 0
  let silent = 0
  panes.forEach((pane, i) => {
    const verdict = judge(readFileSync(join(outDir, `${i}.bin`)), pane.expected)
    if (verdict.correct) complete += 1
    else {
      missing += verdict.missing
      if (!report.outcomes[i]?.gaps) silent += 1
    }
  })
  for (const pane of panes) {
    await daemon.control.request("session.terminate", { sessionId: pane.id }).catch(() => undefined)
    await daemon.control.request("pane.close", { paneId: pane.id, force: true }).catch(() => undefined)
  }
  return { complete, missing, silent, dropped, load, end: report.outcomes[0]?.end, cpuMs: report.cpuMs, rssMiB: report.rssMiB }
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!

console.log("scenario | arm | complete panes | silently wrong | median missing bytes | CPU ms | peak RSS MiB | how it ended | daemon drops per run | load per run")
let seed = 1
for (const scenario of scenarios.filter((s) => s.name.includes(filter))) {
  const results = new Map(arms.map((arm) => [arm, [] as Awaited<ReturnType<typeof trial>>[]]))
  for (let n = 0; n < repeats; n += 1) {
    // Rotate the order so no arm always runs on a cold or busy machine.
    for (let i = 0; i < arms.length; i += 1) {
      const arm = arms[(i + n) % arms.length]!
      results.get(arm)!.push(await trial(scenario, arm, seed++))
    }
  }
  for (const [arm, runs] of results) {
    const sum = (key: "complete" | "silent") => runs.reduce((total, r) => total + r[key], 0)
    const mid = (key: "missing" | "cpuMs" | "rssMiB") => median(runs.map((r) => r[key]))
    const each = (key: "dropped" | "load") => runs.map((r) => r[key]).join(" ")
    const of = `${sum("complete")}/${repeats * scenario.panes}`
    console.log([scenario.name, arm, of, sum("silent"), mid("missing"), mid("cpuMs"), mid("rssMiB"), runs[0]!.end, each("dropped"), each("load")].join(" | "))
  }
}
await daemon.stop()
