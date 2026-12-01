import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { renderLighthouseMarkdown } from "./render-pr-audit.mjs"

const here = dirname(fileURLToPath(import.meta.url))

test("renderLighthouseMarkdown renders untrusted provenance banner and all category rows", () => {
  const md = renderLighthouseMarkdown({
    overallScore: 86,
    provenance: {
      trust: "untrusted",
      cacheMode: "read-only",
      cacheNamespace: "pr-42",
      objectStore: "https://build.smithers.sh",
      source: "untrusted-local-or-pr"
    },
    categories: [
      { title: "Footprint", score: 92, band: "good", metrics: [{ score: 92 }] },
      { title: "Correctness", score: 100, band: "good", metrics: [{ score: 100 }] }
    ],
    opportunities: [
      { gain: 5, category: "Footprint", metric: "module-bytes", item: "src/server.zig", value: "25 kB", target: "24 kB" }
    ]
  })
  assert.ok(md.includes("UNTRUSTED FEEDBACK EXECUTION"))
  assert.ok(md.includes("cannot poison trunk cache or skip merge gates"))
  assert.ok(md.includes("pr-42"))
  assert.ok(md.includes("🟢 Footprint"))
  assert.ok(md.includes("🟢 Correctness"))
  assert.ok(md.includes("Top Opportunities"))
  assert.ok(!md.includes("—"))
})

test("renderLighthouseMarkdown renders trusted gate banner for trusted executions", () => {
  const md = renderLighthouseMarkdown({
    overallScore: 97,
    provenance: {
      trust: "trusted",
      cacheMode: "read-write",
      cacheNamespace: "trunk",
      objectStore: "https://build.smithers.sh",
      source: "github-actions-main-branch"
    },
    categories: [{ title: "Factory & Trust", score: 100, band: "good", metrics: [{ score: 100 }] }],
    opportunities: []
  })
  assert.ok(md.includes("TRUSTED GATE EXECUTION"))
  assert.ok(md.includes("Eligible to publish cache and satisfy merge gates"))
  assert.ok(!md.includes("Top Opportunities"))
})

test("renderLighthouseMarkdown counts passing metrics against scored metrics only", () => {
  const md = renderLighthouseMarkdown({
    overallScore: 94,
    categories: [
      {
        title: "Footprint",
        score: 94,
        band: "good",
        metrics: [{ score: 95 }, { score: 92 }, { id: "zig-dependencies", score: null }]
      }
    ],
    opportunities: []
  })
  assert.ok(md.includes("| 🟢 Footprint | **94/100** | good | 2/2 |"), md)
})

// A checkout holding only what the report command reads: the renderer, the
// collector it spawns, and an Uphill version 1 report with one scored metric
// and one unscored tripwire.
function sampleCheckout() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zmux-audit-")))
  mkdirSync(join(root, ".smithers/scripts"), { recursive: true })
  mkdirSync(join(root, ".smithers/views/backpressure"), { recursive: true })
  mkdirSync(join(root, ".uphill"))
  copyFileSync(join(here, "render-pr-audit.mjs"), join(root, ".smithers/scripts/render-pr-audit.mjs"))
  copyFileSync(join(here, "../views/backpressure/run.mjs"), join(root, ".smithers/views/backpressure/run.mjs"))
  const report = {
    version: 1,
    categories: [
      {
        name: "footprint",
        title: "Footprint",
        score: 94,
        metrics: [
          {
            name: "module-bytes",
            kind: "size",
            unit: "B",
            value: 20300,
            item: "src/server/dispatch.zig",
            score: 94,
            target: 24000,
            better: "lower",
            items: [{ name: "src/c_api.zig", value: 23140, target: null, note: null }]
          },
          { name: "zig-dependencies", kind: "count", value: 0, item: null, score: null, target: null, items: [] }
        ]
      }
    ],
    opportunities: [],
    changes: [],
    comparison: null
  }
  writeFileSync(join(root, ".uphill/report.json"), JSON.stringify(report))
  return root
}

function runReportCommand(root, script) {
  return execFileSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, SMITHERS_TRUST_LEVEL: "untrusted" }
  })
}

test("the report command prints the audit a person reads from an Uphill report", () => {
  const root = sampleCheckout()
  try {
    const md = runReportCommand(root, ".smithers/scripts/render-pr-audit.mjs")
    assert.ok(md.startsWith("## zmux Lighthouse Backpressure Audit ("), md)
    assert.ok(md.includes("UNTRUSTED FEEDBACK EXECUTION"), md)
    assert.ok(md.includes("`local-only`"), md)
    assert.ok(md.includes("| 🟢 Footprint | **94/100** | good | 1/1 |"), md)
    assert.ok(md.includes("Factory & Trust"), md)
    assert.ok(md.trimEnd().endsWith("[Engineering Wiki](https://smithersai.github.io/zmux/wiki/)"), md)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the report command prints the audit when the checkout is reached through a symlink", () => {
  const root = sampleCheckout()
  const link = `${root}-link`
  symlinkSync(root, link, "dir")
  try {
    const md = runReportCommand(link, join(link, ".smithers/scripts/render-pr-audit.mjs"))
    assert.ok(md.includes("| 🟢 Footprint | **94/100** | good | 1/1 |"), `no report through a symlink: ${JSON.stringify(md)}`)
  } finally {
    rmSync(link, { force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test("renderLighthouseMarkdown excludes non-finite scores from scored metrics", () => {
  const md = renderLighthouseMarkdown({
    overallScore: Number.NaN,
    categories: [
      {
        title: "Footprint",
        score: 94,
        band: "good",
        metrics: [{ score: 95 }, { score: Number.NaN }, { score: Number.POSITIVE_INFINITY }, { score: null }]
      }
    ],
    opportunities: []
  })
  assert.ok(md.includes("⚪)"), md)
  assert.ok(md.includes("| 🟢 Footprint | **94/100** | good | 1/1 |"), md)
})

test("importing render-pr-audit.mjs handles missing or looping argv[1] paths without throwing", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zmux-audit-loop-")))
  const loopA = join(root, "loop-a")
  const loopB = join(root, "loop-b")
  symlinkSync(loopB, loopA)
  symlinkSync(loopA, loopB)
  const modUrl = new URL("./render-pr-audit.mjs", import.meta.url).href
  try {
    for (const fakeArgv1 of [join(root, "does-not-exist.mjs"), loopA]) {
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `process.argv[1] = ${JSON.stringify(fakeArgv1)}; const m = await import(${JSON.stringify(modUrl)}); process.stdout.write(typeof m.renderLighthouseMarkdown);`
        ],
        { encoding: "utf8" }
      )
      assert.equal(out, "function")
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
