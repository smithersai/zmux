import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const fuzzCoverageJob = CiJob.make("fuzz-coverage", {
  steps: [
    {
      name: "zig-fuzz-coverage",
      run: "if command -v smthrs >/dev/null 2>&1 && command -v zig >/dev/null 2>&1; then smthrs test //:fuzzCoverage; elif command -v zig >/dev/null 2>&1; then zig build fuzz -Doptimize=ReleaseSafe; else echo 'zig not installed on runner; skipping fuzzCoverage'; fi",
      timeoutSeconds: 1800
    }
  ]
})

const packagingAndSpec = CiJob.make("packaging-and-spec", {
  steps: [
    { name: "openrpc-spec", run: "node --test protocol/validate-spec.test.mjs", timeoutSeconds: 120 },
    {
      name: "test-packaging",
      run: "if command -v smthrs >/dev/null 2>&1; then smthrs test //:testPackaging; else node --test sdk/cli-npm/test/*.test.mjs scripts/install.test.mjs; fi",
      timeoutSeconds: 300
    }
  ]
})

const uphillAndFactory = CiJob.make("uphill-and-factory", {
  needs: ["packaging-and-spec"],
  steps: [
    { name: "validate-factory", run: "node .smithers/scripts/validate-factory.mjs", timeoutSeconds: 180 },
    { name: "hosted-uphill", run: "sh .smithers/scripts/hosted-uphill.sh", timeoutSeconds: 600 }
  ]
})

export default Flow.make("nightly-fuzz", {
  description: "Nightly zmux verification: Zig fuzzCoverage, CLI packaging tests, OpenRPC validation, validate-factory, and Uphill metrics.",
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
    fuzzCoverageJob: CiJob.Result,
    packagingAndSpec: CiJob.Result,
    uphillAndFactory: CiJob.Result
  }),
  body: (run) =>
    Node.all({
      fuzzCoverageJob: fuzzCoverageJob.call(run),
      packagingAndSpec: packagingAndSpec.call(run),
      uphillAndFactory: uphillAndFactory.call(run)
    })
})
