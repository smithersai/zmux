# Testing, fuzzing, benchmarks, and Uphill

Every quality gate in `zmux` is declared as a cacheable target in `PACKAGE.ts` or `.smithers/PACKAGE.ts` and verified continuously by Uphill (`uphill`).

## Incremental per-module Zig closures

`PACKAGE.ts` defines exact per-module Zig dependency closures (`bufferSrcs`, `protocolSrcs`, `sysSrcs`, `ptySrcs`, `nativeSrcs`, `muxSrcs`, `connectSrcs`, `serverSrcs`, `daemonSrcs`, `mainSrcs`):

- Editing `src/buffer.zig` invalidates only targets whose closure includes `buffer.zig`.
- Unchanged unit tests, cross-compiles, coverage fuzzers, and benchmarks replay instantaneously from `.smithers/cache` or the shared `https://build.smithers.sh` object store.
- Running `smthrs ci '//...'` locally runs the exact same target graph as GitHub Actions.

## Unit, integration, and foreign-UID suites

- Every `src/*.zig` module carries inline `test "..."` blocks verified under `std.testing.allocator` for zero memory leaks.
- `test/integration/session_daemon.zig` exercises real daemon spawns, UNIX-socket JSON-RPC attach/detach, scrollback replay, and foreign-UID rejection (run with elevated privileges on Linux CI to prove cross-UID refusal).
- Alpine Linux (`musl`) CI compiles and runs the full test suite against `x86_64-linux-musl`.

## Coverage-guided and live PTY fuzzing

- `//:testFuzz` replays deterministic corpus seeds under `test/fuzz/`.
- `//:fuzzCoverage` runs bounded coverage-guided fuzzing (`--fuzz=10K`) keyed on its input closure.
- `//:fuzzLive` (exclusive tier) runs stateful model-checking fuzzers against real PTYs and UNIX sockets.
- Weekly `fuzz-soak` runs extended 1M-iteration campaigns and minimizes any crash into a corpus seed.

## Formal verification (Lean 4)

- `formal/ZmuxFormal.lean` proves ring, generation, and attachment theorems (`-DwarningAsError=true`, zero `sorry`, zero custom axioms) via `lake --dir verify/lean build`:
  1. `ScrollbackBuffer` (`src/buffer.zig`): ring capacity, wrap bounds, monotonic `startOffset` and `endOffset`, exact eviction counts, and `snapshotTail` bounds across arbitrary append sequences.
  2. Generation monotonicity and respawn gating (`src/mux/respawn.zig`, `src/native/session.zig`): strict generation increment on respawn, invariance on rejected respawns, and respawn gate blocking/unblocking.
  3. Attach-detach referential integrity (`src/mux/attach.zig`, `src/mux/invariants.zig`): zero dangling clients, unique client IDs, atomic `switchClient`, owner vs. remote detach semantics, and detach idempotence.

The extended suite covers CSI recovery, frame admission and PTY resource release. The ring proofs in `verify/lean/Zmux.lean` also cover the two physical writes on wrap and the slices that supply bounded reads. The executable Lean oracle compares metadata, physical byte indices and the complete tail with the production Zig implementation. `verify/smt/run_smt_suite.py` checks model source pins and runs Z3. `MEMORY.md` records the resource inventory.

## Incremental benchmarks and Lighthouse backpressure

- Every core subsystem has a benchmark target (`//:benchBuffer` through `//:benchCApi`, 17 suites and 114 tracked benchmarks) that writes `.benchmarks/<module>.json` as a cacheable output. `smthrs run //:bench` aggregates all cached and fresh results against `bench/baseline.json`.
- Uphill (`.agents/uphill/uphill.yaml`) plus the Smithers Cloud factory check score six categories from 0 to 100 in a Lighthouse-style audit report:
  1. **Footprint** (every Zig file in `src/` <= 600 production lines and <= 24 kB, zero external dependencies)
  2. **Style and TigerStyle** (`zig fmt`, max function length <= 70 lines, line length <= 120, `std.debug.assert` density >= 15 per kLOC)
  3. **Correctness** (zero production `@panic`/`unreachable`, zero TODOs, zero `std.debug.print`, zero silent `catch {}`)
  4. **Testing** (subsystem unit test density >= 20, 100% fuzz harness parity, 100% benchmark suite parity)
  5. **Documentation** (100% top-level `pub` `///` doc coverage, valid Markdown links, core root docs)
  6. **Factory and Trust** (shared `build.smithers.sh` object store, untrusted PR cache isolation, protected paths, personalized UI, wiki and `llms.txt`, auto releases, and one-time sandbox auth)

## Where to read an audit

| You ran | Open |
| --- | --- |
| `uphill --compact` | `.uphill/report.html` in a browser. Uphill also writes `.uphill/report.md` and `.uphill/report.json` beside it. |
| `node .smithers/scripts/render-pr-audit.mjs` | The terminal. The command prints the six-category Markdown summary and writes no file. Redirect it to keep a copy. |
| A completed Smithers `uphill` job | The output of its one step, `uphill-audit`. The step runs `.smithers/scripts/hosted-uphill.sh`, which ends by printing the same Markdown summary. |

- The flow result holds only the outcome and exit code of each step. The scores are in the step output, and `.uphill/` stays on the job machine.
- The Passing Metrics column counts scored metrics only. A tripwire such as `zig-dependencies` has no score and is left out.
- The summary reads `.uphill/report.json`. When that file is missing, the command runs `uphill --compact` if it finds Uphill, and otherwise shows the Factory and Trust category alone.
