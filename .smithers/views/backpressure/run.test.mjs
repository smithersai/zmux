import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "../../..")

function runAudit(env = {}, cwd = root) {
  const out = execFileSync(process.execPath, [join(here, "run.mjs"), '{"refresh":false}'], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env }
  })
  return JSON.parse(out)
}

test("untrusted local run defaults to untrusted provenance and read-only cache", () => {
  const report = runAudit({
    SMITHERS_TRUST_LEVEL: "",
    SMITHERS_CACHE_WRITE_TOKEN: "",
    SMITHERS_CACHE_READ_TOKEN: "test-read-token",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF: "refs/pull/42/merge",
    SMITHERS_CONTROLLED_SANDBOX: ""
  })
  assert.equal(report.schema, "zmux.backpressure.lighthouse.v1")
  assert.equal(report.provenance.trust, "untrusted")
  assert.equal(report.provenance.cacheMode, "read-only")
  assert.equal(report.provenance.canPublishCache, false)
  assert.equal(report.provenance.canSatisfyMergeGates, false)
})

test("trusted Smithers-controlled sandbox with write token reports trusted provenance", () => {
  const report = runAudit({
    SMITHERS_CONTROLLED_SANDBOX: "1",
    SMITHERS_CACHE_WRITE_TOKEN: "test-write-token",
    SMITHERS_CACHE_READ_TOKEN: "test-read-token"
  })
  assert.equal(report.provenance.trust, "trusted")
  assert.equal(report.provenance.cacheMode, "read-write")
  assert.equal(report.provenance.canPublishCache, true)
  assert.equal(report.provenance.canSatisfyMergeGates, true)
  assert.equal(report.provenance.source, "smithers-cloud-controlled-sandbox")
})

test("index.html renders Lighthouse gauges with zero inline styles and no forbidden internal codenames", () => {
  const html = readFileSync(join(here, "index.html"), "utf8")
  assert.ok(html.includes("<!doctype html>"))
  assert.ok(html.includes("zmux Backpressure Audit Report"))
  assert.ok(html.includes("zmux-audit-snapshot"))
  assert.ok(html.includes('data-tab="benchmarks"'))
  assert.ok(!/\bstyle\s*=/.test(html), "index.html must not contain inline style= attributes")
  assert.ok(!html.toLowerCase().includes("jjhub"))
})

test("telemetry includes full benchmark list from bench/baseline.json", () => {
  const report = runAudit({})
  assert.ok(Array.isArray(report.telemetry.benchmarks))
  assert.ok(report.telemetry.benchmarks.length >= 90)
  assert.ok(report.telemetry.benchmarkSuiteCount >= 13)
})

// Keep the real factory inputs but isolate the Uphill report from the checkout.
// A high category score alone says nothing about individual failing metrics.
function auditFixture(t, category) {
  const cwd = mkdtempSync(join(tmpdir(), "zmux-audit-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const dir of [".smithers", ".github"]) symlinkSync(join(root, dir), join(cwd, dir), "dir")
  mkdirSync(join(cwd, ".uphill"))
  writeFileSync(join(cwd, ".uphill", "report.json"), JSON.stringify({ categories: [category] }))
  return runAudit({}, cwd)
}

test("all-green Lighthouse categories do not emit backwards passing opportunities", (t) => {
  const report = auditFixture(t, {
    name: "style",
    // Give each metric room to improve so the runner evaluates its items.
    score: 95,
    metrics: [
      { name: "coverage", score: 95, better: "higher", target: 90, items: [{ name: "covered", value: 95 }] },
      { name: "length", score: 95, better: "lower", target: 70, items: [{ name: "small", value: 42 }] }
    ]
  })
  assert.equal(report.categories[0].id, "style")
  assert.equal(report.categories[0].band, "good")
  assert.deepEqual(report.opportunities.filter((item) => item.category === "style"), [])
})

test("a high-scoring category still reports its failed check and omits passing items", (t) => {
  const report = auditFixture(t, {
    name: "correctness",
    score: 99,
    metrics: [
      {
        name: "coverage", score: 95, better: "higher", target: 90,
        items: [{ name: "covered", value: 95 }, { name: "missing", value: 70 }]
      },
      {
        name: "length", score: 95, better: "lower", target: 70,
        items: [{ name: "small", value: 42 }, { name: "large", value: 88 }]
      }
    ]
  })
  const failures = report.opportunities.filter((item) => item.category === "correctness")
  assert.deepEqual(failures.map(({ metric, item }) => [metric, item]).sort(), [
    ["coverage", "missing"],
    ["length", "large"]
  ])
})

test("release tags use the qualified commit and reject a different tag target", () => {
  const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8")
  const publish = workflow.split("  publish:\n")[1].split("\n  docs-build:")[0]
  const [before, action] = publish.split("      - name: Publish release assets")
  assert.match(action, /^          target_commitish: \$\{\{ github\.sha \}\}$/m)
  const body = before.split("      - name: Check release tag target\n")[1].split("        run: |\n")[1]
  const script = body.replace(/^          /gm, "")
  const sha = "a".repeat(40)
  for (const [refs, target, ok] of [
    ["", "", true],
    ["refs/tags/v1.2.30", "", true],
    ["refs/tags/v1.2.3", sha, true],
    ["refs/tags/v1.2.3\nrefs/tags/v1.2.30", "b".repeat(40), false],
    ["error", "", false],
    ["refs/tags/v1.2.3", "error", false]
  ]) {
    const result = spawnSync("bash", ["-c", `
      gh() {
        case "$2" in
          repos/test/repo/git/matching-refs/tags/v1.2.3) value=$REFS ;;
          repos/test/repo/commits/refs/tags/v1.2.3) value=$TARGET ;;
          *) return 2 ;;
        esac
        [[ "$value" != error ]] || return 1
        echo "$value"
      }
      ${script}`], {
      env: { PATH: process.env.PATH, REFS: refs, TARGET: target, TAG: "v1.2.3", GITHUB_REPOSITORY: "test/repo", GITHUB_SHA: sha }
    })
    assert.equal(result.status === 0, ok, JSON.stringify({ refs, target }))
  }
})

test("a release never shares a concurrency group with the CI run of the same push", () => {
  const read = (file) => readFileSync(join(root, ".github/workflows", file), "utf8")
  const nameOf = (yaml) => yaml.match(/^name: (.+)$/m)[1]
  const groupOf = (yaml, github) =>
    yaml.match(/^concurrency:\n  group: (.+)$/m)[1].replace(/\$\{\{(.+?)\}\}/g, (_, expression) =>
      new Function("github", "format", `return ${expression}`)(github, (text, value) => text.replace("{0}", value)))
  const ci = read("ci.yml")
  const release = read("release.yml")
  assert.match(release, /^    uses: \.\/\.github\/workflows\/ci\.yml$/m)

  // A called workflow sees the github context of its caller.
  const push = { event_name: "push", ref: "refs/heads/main", event: {} }
  const caller = { ...push, workflow: nameOf(release) }
  const called = groupOf(ci, caller)
  assert.notEqual(called, groupOf(ci, { ...push, workflow: nameOf(ci) }), "qualify would wait for CI")
  assert.notEqual(called, groupOf(release, caller), "qualify would wait for its own release")

  // Pull requests still replace their own older run and nobody else's.
  const pull = (number, ref) => groupOf(ci, { workflow: nameOf(ci), event_name: "pull_request", ref, event: { pull_request: { number } } })
  assert.equal(pull(7, "refs/pull/7/merge"), pull(7, "refs/pull/7/head"))
  assert.notEqual(pull(7, "refs/pull/7/merge"), pull(8, "refs/pull/8/merge"))
})
