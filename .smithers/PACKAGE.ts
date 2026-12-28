import { Smithers as S } from "@smthrs/targets"

const node = S.Host.bin("node")

const factorySources = S.Filegroup({
  srcs: [S.glob("**", { exclude: ["cache/**", "reports/**", "node_modules/**"] })]
})

const docsSiteSources = S.Filegroup({
  srcs: [
    S.file("coding-project.json"),
    S.file("home.json"),
    S.file("trust-policy.json"),
    S.file("views/backpressure/run.mjs"),
    S.file("views/backpressure/index.html"),
    S.file("playground/index.html"),
    S.glob("wiki/**")
  ]
})

const validatorInputs = [
  S.file("//.smithers/scripts/validate-factory.mjs"),
  S.file("//.smithers/FACTORY.ts"),
  S.file("//.smithers/factory.json"),
  S.file("//.smithers/home.json"),
  S.file("//.smithers/merge.json"),
  S.file("//.smithers/trust-policy.json"),
  S.file("//.smithers/coding-project.json"),
  S.glob("//.smithers/flows/**"),
  S.glob("//.smithers/workflows/**"),
  S.glob("//.smithers/prompts/**"),
  S.glob("//.smithers/wiki/**"),
  S.glob("//.smithers/views/**"),
  S.glob("//.smithers/playground/**"),
  S.file("//.smithers/scripts/mint-sandbox-auth.mjs"),
  S.file("//.smithers/scripts/mint-sandbox-auth.test.mjs"),
  S.file("//.smithers/scripts/render-pr-audit.mjs"),
  S.file("//.smithers/scripts/render-pr-audit.test.mjs"),
  S.file("//scripts/install.sh"),
  S.file("//scripts/install.test.mjs"),
  S.file("//.github/workflows/ci.yml"),
  S.file("//.github/workflows/release.yml"),
  S.file("//bench/baseline.json")
]

// Validates .smithers/factory.json against every discovered flow, dispatcher
// rule, and GitHub push/land policy.
const factoryCheck = S.Shell.Test({
  bin: node,
  args: [".smithers/scripts/validate-factory.mjs", "--factory"],
  data: validatorInputs,
  timeout: "1m"
})

const manualUphillCheck = S.Shell.Test({
  bin: node,
  args: ["--test", ".smithers/scripts/manual-uphill.test.mjs"],
  data: [
    S.file("scripts/manual-uphill.test.mjs"),
    S.file("FACTORY.ts"),
    S.file("factory.json"),
    S.file("flows/uphill/flow.ts"),
    S.file("workflows/gardening.ts"),
    S.file("workflows/nightly-fuzz.ts"),
    S.file("package.json"),
    S.file("package-lock.json")
  ],
  timeout: "1m"
})

// Validates the personalized multi-audience .smithers/home.json (maintainer,
// contributor, everyone) against the @smthrs/views Home contract and copy rules.
const homeCheck = S.Shell.Test({
  bin: node,
  args: [".smithers/scripts/validate-factory.mjs", "--home"],
  data: validatorInputs,
  timeout: "1m"
})

// Validates trusted vs untrusted execution and shared object store boundaries.
const trustPolicyCheck = S.Shell.Test({
  bin: node,
  args: [".smithers/scripts/validate-factory.mjs", "--trust"],
  data: validatorInputs,
  timeout: "1m"
})

// Validates .smithers/coding-project.json and every source-cited wiki page.
const wikiCheck = S.Shell.Test({
  bin: node,
  args: [".smithers/scripts/validate-factory.mjs", "--wiki"],
  data: [
    ...validatorInputs,
    S.glob("//src/**/*.zig"),
    S.file("//MEMORY.md"),
    S.file("//verify/lean/Zmux.lean"),
    S.file("//verify/oracle/check.py"),
    S.file("//verify/smt/run_smt_suite.py"),
    S.file("//PACKAGE.ts"),
    S.file("//build.zig"),
    S.file("//README.md"),
    S.file("//CHANGELOG.md"),
    S.file("//AGENTS.md"),
    S.file("//CONTRIBUTING.md")
  ],
  timeout: "1m"
})

// Exercises the Lighthouse backpressure view, protocol inspector, and one-time
// sandbox auth bootstrap script.
const viewsCheck = S.Shell.Test({
  bin: node,
  args: [".smithers/scripts/validate-factory.mjs", "--views"],
  data: validatorInputs,
  timeout: "2m"
})

// Builds the static docs site and verifies zero broken relative links,
// complete llms.txt pages, install.sh, and Lighthouse audit outputs.
const siteCheck = S.Shell.Test({
  bin: node,
  args: ["--test", ".smithers/scripts/site-check.test.mjs"],
  data: [
    ...validatorInputs,
    S.file("//.smithers/scripts/site-check.test.mjs"),
    S.file("//scripts/build-docs.mjs"),
    S.file("//README.md"),
    S.file("//SKILL.md"),
    S.file("//skills/zmux/SKILL.md"),
    S.file("//docs/agents.md"),
    S.file("//CHANGELOG.md"),
    S.file("//CONTRIBUTING.md"),
    S.file("//AGENTS.md"),
    S.file("//.agents/uphill/rules.md")
  ],
  timeout: "2m"
})

// Prints a fresh one-time-use sandbox auth bundle for local or agent runs.
const sandboxAuth = S.Shell.Run({
  manual: true,
  bin: node,
  args: [".smithers/scripts/mint-sandbox-auth.mjs"],
  data: [S.file("//.smithers/scripts/mint-sandbox-auth.mjs")],
  timeout: "1m"
})

export const Package = S.Package({
  defaultVisibility: "public",
  targets: {
    "factory-sources": factorySources,
    docsSiteSources,
    "factory-check": factoryCheck,
    "manual-uphill-check": manualUphillCheck,
    "home-check": homeCheck,
    "trust-policy-check": trustPolicyCheck,
    "wiki-check": wikiCheck,
    "views-check": viewsCheck,
    "site-check": siteCheck,
    "sandbox-auth": sandboxAuth
  }
})
