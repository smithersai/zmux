# Daily Gardening Prompt - `smithersai/zmux`

Run a thorough, maintainer-grade daily gardening pass on `smithersai/zmux`. Act as an owner of the repository: verify every claim against live code and tests, land small high-signal improvements cleanly on `main` via isolated `jj` workspaces (never touch default `@` or invoke `git` directly), and clearly flag blockers that need human judgment.

## 1. Dead Code, Stray Artifacts & Loose Ends
- Audit `src/`, `protocol/`, `sdk/`, `scripts/`, and `.smithers/` for dead code, hardcoded local paths (e.g., personal home paths in `AGENTS.md`), and stale fixtures.
- Ensure `zig fmt --check` passes across all Zig sources and keep every OOM/error path cleanly typed (`Allocator.Error`, never leaking `error.WriteFailed` where `error.OutOfMemory` is expected).
- Keep all tests leak-free under `std.testing.allocator` and bounded against keep-alive hangs or debug stack-trace overhead.

## 2. Unblocked Open Issues & Pull Requests
- Triage open PRs and issues; close resolved items with exact commit SHAs.
- Track open **Issue #4** (`Enable Smithers Cloud Code Storage clone and configure build.smithers.sh cache tokens`) - blocked on maintainer repository secrets (`SMITHERS_CACHE_READ_TOKEN`, `SMITHERS_CACHE_WRITE_TOKEN`).
- Note cross-repo Zig version alignment (`zmux` `main` uses Zig `0.17.1`, while `claude-p` and `gui` intentionally stay on `zmux v0.2.1` / Zig `0.15.2` until `ghostty` upgrades).

## 3. Strict Docs, Wiki & Factory Parity
- Keep `.smithers/FACTORY.ts`, `.smithers/factory.json` (`apiVersion: 1`, `contributes.triggers`), `.smithers/home.json`, `.smithers/trust-policy.json`, and `.smithers/wiki/` strictly synchronized.
- Verify `node .smithers/scripts/validate-factory.mjs` (all 5 checks: `--factory`, `--home`, `--trust`, `--wiki`, `--views`, 31/31 tests), `node --test .smithers/scripts/manual-uphill.test.mjs`, and `node --test .smithers/scripts/site-check.test.mjs` pass.
- Ensure zero em dashes and zero semicolons in `.smithers/home.json` and `.smithers/wiki/pages/*.md`.

## 4. Tests, Fuzzing, OpenRPC & Uphill
- Run Zig suites (`zig build test-vt`, `test-pty`, `test-native`, `test-server`, `test-c-api-zig`, `test-c-api`, `zig build fuzz`), OpenRPC spec validation (`protocol/validate-spec.test.mjs`), packaging (`testPackaging`), TypeScript SDK (`sdk/ts`), Python SDK (`sdk/python`), and Uphill continuous metrics (`sh .smithers/scripts/hosted-uphill.sh`).
- Add deterministic `std.testing.checkAllAllocationFailures` tests and minimized fuzz seeds for every bug fixed.

## 5. Graduated Deterministic Smithers Cloud Crons
The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (registered via `Trigger.bind` in `.smithers/FACTORY.ts` and `.smithers/factory.json`):
- **`gardening`** (`30 8 * * *` America/Los_Angeles + manual): Daily gardening verification (prompt check, `validate-factory.mjs`, `manual-uphill.test.mjs`, OpenRPC spec validation, Zig formatting/tests, and Uphill audit).
- **`nightly-fuzz`** (`30 2 * * *` America/Los_Angeles + manual): Runs Zig `fuzzCoverage`, `testPackaging`, OpenRPC validation, and Uphill backpressure audit.
- **`uphill`** (manual): On-demand Uphill continuous metrics audit.

## 6. Report & Flag Blockers
End every gardening run with:
1. Exact pushed commit SHAs and verification summary (`validate-factory.mjs`, Zig/SDK/OpenRPC tests, Uphill).
2. PRs/issues triaged or closed with evidence.
3. Secret/infra blockers (e.g., Issue #4 cache tokens) clearly flagged for Will.
