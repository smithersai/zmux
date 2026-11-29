import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { CiJob } from "@smthrs/sandbox"
import { Trigger } from "@smthrs/triggers"
import { Schema } from "effect"
import { factory } from "../FACTORY.ts"
import uphill from "../flows/uphill/flow.ts"

test("the executable factory projects the published manual trigger", () => {
  const manifest = JSON.parse(readFileSync(new URL("../factory.json", import.meta.url), "utf8"))
  const declared = Object.entries(factory.triggers).map(([id, binding]) => Trigger.manifestRow(id, binding))
  assert.deepEqual(declared, manifest.contributes.triggers)
  assert.ok(declared.some(({ on, flow }) => on === "manual" && flow === uphill._tag))
  assert.ok(factory.on["github.push:main"].flow.includes(uphill._tag))
})

for (const event of ["manual", "push"]) {
  test(`the ${event} repository payload plans the audit at its selected revision`, () => {
    const run = {
      run: "run-1",
      repo: "smithersai/zmux",
      sha: "1234567890abcdef1234567890abcdef12345678",
      ref: "refs/heads/main",
      event
    }
    const plan = uphill.body(Schema.decodeUnknownSync(uphill.payloadSchema)(run))
    const job = plan.ast.nodes.uphill
    assert.equal(job.flow, "ci/job")
    const { event: _event, ...expectedTarget } = run
    assert.deepEqual({ ...Schema.decodeUnknownSync(CiJob.Target)(job.payload.target) }, expectedTarget)
    assert.deepEqual(job.payload.job.steps.map((step) => ({ ...step })), [{ name: "uphill-audit", run: "sh .smithers/scripts/hosted-uphill.sh" }])
  })
}
