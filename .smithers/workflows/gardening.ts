import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md"
    }
  ]
})

const factoryAndSpec = CiJob.make("factory-and-spec", {
  steps: [
    { name: "validate-factory", run: "node .smithers/scripts/validate-factory.mjs", timeoutSeconds: 180 },
    { name: "site-check", run: "node --test .smithers/scripts/site-check.test.mjs", timeoutSeconds: 180 },
    { name: "openrpc-spec", run: "node --test protocol/validate-spec.test.mjs", timeoutSeconds: 120 }
  ]
})

const zigAndUphill = CiJob.make("zig-and-uphill", {
  needs: ["factory-and-spec"],
  steps: [
    {
      name: "zig-fmt-and-tests",
      run: "if command -v zig >/dev/null 2>&1; then zig fmt --check . && zig build test-vt && zig build test-pty && zig build test-native && zig build test-server; else echo 'zig not installed on runner; skipping zig suites'; fi",
      timeoutSeconds: 600
    },
    {
      name: "uphill-audit",
      run: "sh .smithers/scripts/hosted-uphill.sh",
      timeoutSeconds: 600
    }
  ]
})

export default Flow.make("gardening", {
  description: "Daily zmux gardening: verify prompt, validate-factory, OpenRPC spec, Zig format and suites, and Uphill backpressure audit.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String
  },
  success: Schema.Struct({
    promptCheck: CiJob.Result,
    factoryAndSpec: CiJob.Result,
    zigAndUphill: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      promptCheck: promptCheck.call(run),
      factoryAndSpec: factoryAndSpec.call(run),
      zigAndUphill: zigAndUphill.call(run)
    })
})
