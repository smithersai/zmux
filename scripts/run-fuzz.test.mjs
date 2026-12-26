import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import test from "node:test"

const script = join(import.meta.dirname, "run-fuzz.sh")
const progress = Array.from({ length: 20 }, (_, i) => `progress ${i + 1}`)

function runWithStub(t, lines, status = 0) {
  const dir = mkdtempSync(join(tmpdir(), "run-fuzz-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "zig"), `#!/bin/sh\ncat\nexit ${status}\n`, { mode: 0o755 })
  return spawnSync("sh", [script, "fuzz", "100"], {
    encoding: "utf8",
    input: lines.join("\n") + "\n",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` }
  })
}

for (const [reason, message, runs, status] of [
  ["worker failure", "error: test 'synthetic' failed", 100, 0],
  ["saved input", "input saved to 'example'", 100, 0],
  ["no progress", "no runs", 0, 0],
  ["build failure", "build failed", 100, 1]
]) {
  test(`run-fuzz.sh preserves the complete log on ${reason}`, (t) => {
    const lines = ["expected 1, found 2", message, "synthetic.zig:10", ...progress, `Runs: 0 -> ${runs}`]
    const result = runWithStub(t, lines, status)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, lines.join("\n") + "\n")
  })
}

test("run-fuzz.sh prints only the last twelve lines on success", (t) => {
  const lines = [...progress, "Runs: 0 -> 100"]
  const result = runWithStub(t, lines)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trimEnd().split("\n"), lines.slice(-12))
})
