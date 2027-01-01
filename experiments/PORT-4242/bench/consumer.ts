/**
 * One consumer process: consumer.ts <arm> <socket> <outDir> <slowMs> <pane...>
 * Stores each pane's bytes in <outDir>/<index>.bin and prints one JSON line.
 *
 *   today    the published SDK, used as its README shows
 *   resume   the published SDK plus a hand-written reconnect/resume loop
 *   panelog  this experiment
 */
import { closeSync, openSync, writeSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { unixConnector } from "../src/connectors.ts"
import { PaneLog } from "../src/log.ts"

const [arm, socket, outDir, slowText, ...panes] = process.argv.slice(2) as [string, string, string, string, ...string[]]
const slowMs = Number(slowText)

interface Outcome {
  end: string
  gaps: number
}

const sink = (index: number) => {
  const fd = openSync(join(outDir, `${index}.bin`), "w")
  return {
    write: async (bytes: Uint8Array) => {
      writeSync(fd, bytes)
      if (slowMs > 0) await new Promise((done) => setTimeout(done, slowMs))
    },
    close: () => closeSync(fd)
  }
}

async function runPaneLog(): Promise<Outcome[]> {
  const log = new PaneLog(unixConnector(socket))
  const outcomes = await Promise.all(
    panes.map(async (pane, index) => {
      const out = sink(index)
      const outcome = { end: "none", gaps: 0 }
      try {
        for await (const r of log.follow(pane)) {
          if (r.kind === "bytes") await out.write(r.bytes)
          else if (r.kind === "gap") outcome.gaps += 1
          else if (r.kind === "end") outcome.end = `${r.reason}:${r.exitCode}`
        }
      } catch (error) {
        outcome.end = `error:${(error as Error).message}`
      }
      out.close()
      return outcome
    })
  )
  log.close()
  return outcomes
}

/** Untyped on purpose: the SDK is compiled from `.vibe` outside this project. */
async function runSdk(resume: boolean): Promise<Outcome[]> {
  const root = process.env.BASELINE_SDK!
  const load = (path: string) => import(pathToFileURL(join(root, path)).href)
  const { ZmuxClient } = (await load("dist/esm/index.js")) as any
  const Effect = (await load("node_modules/effect/dist/Effect.js")) as any
  const Stream = (await load("node_modules/effect/dist/Stream.js")) as any
  const outcomes: Outcome[] = panes.map(() => ({ end: "none", gaps: 0 }))
  const sinks = panes.map((_, index) => sink(index))
  const seen = panes.map(() => ({ offset: -1, generation: 0, done: false }))

  const session = Effect.gen(function* () {
    const client = yield* ZmuxClient
    const exits = new Map<string, number>()
    yield* Effect.forkScoped(
      Stream.runForEach(client.events, (n: any) =>
        Effect.sync(() => {
          if (n.method === "session_exited") exits.set(n.params.session_id, n.params.exit_code)
        })
      )
    )
    const one = (pane: string, index: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const at = seen[index]!
          if (at.done) return
          const again = resume && at.offset >= 0
          const attached = yield* client.attach(pane, {
            readOnly: true,
            ...(again ? { resumeFromOffset: at.offset, resumeGeneration: at.generation } : {})
          })
          if (again && attached.replayStartOffset > at.offset) outcomes[index]!.gaps += 1
          at.offset = attached.replayStartOffset
          at.generation = attached.generation
          let last = Date.now()
          const read = Stream.runForEach(attached.output, (bytes: Uint8Array) =>
            Effect.promise(async () => {
              at.offset += bytes.byteLength
              await sinks[index]!.write(bytes)
              last = Date.now()
            })
          )
          // The output stream has no end of its own on exit: stop once quiet.
          const watch = Effect.gen(function* () {
            for (;;) {
              yield* Effect.sleep(20)
              const code = attached.exited ? attached.exitCode : exits.get(pane)
              if (code !== undefined && Date.now() - last > 500) return `exited:${code}`
            }
          })
          const end = yield* Effect.raceFirst(Effect.as(read, "stream completed normally"), watch)
          outcomes[index]!.end = end
          at.done = end !== "stream completed normally"
        })
      )
    yield* Effect.all(panes.map(one), { concurrency: "unbounded" })
  })

  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      await Effect.runPromise(Effect.scoped(Effect.provide(session, ZmuxClient.unix(socket))))
    } catch (error) {
      if (!resume) {
        for (const o of outcomes) o.end = `error:${(error as Error).message}`
        break
      }
    }
    if (!resume || seen.every((s) => s.done) || Date.now() > deadline) break
    await new Promise((done) => setTimeout(done, 20))
  }
  for (const s of sinks) s.close()
  return outcomes
}

const outcomes = arm === "panelog" ? await runPaneLog() : await runSdk(arm === "resume")
const usage = process.resourceUsage()
console.log(
  JSON.stringify({
    outcomes,
    cpuMs: Math.round((usage.userCPUTime + usage.systemCPUTime) / 1000),
    rssMiB: Math.round(usage.maxRSS / 1024)
  })
)
process.exit(0)
