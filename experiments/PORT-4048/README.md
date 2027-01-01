# PORT-4048: panes that outlive zmuxd

**Decision: EXPERIMENT.** Base `4f85bbf65eae84ceb13fc1b5c2c98edd10f7dc34`. Linux only.

## The job

zmux promises to "keep terminal sessions running while people and agents disconnect and reattach". That holds only while one process lives. If `zmuxd` crashes, is killed for memory, or is replaced by a new version, every pane dies with it, and the next `zmux ls` prints `no sessions`.

This is reachable from ordinary use. On the base commit, `zmux screen NAME --format cells --scrollback 20` on a pane with short scrollback lines trips an assertion and ends every session on the machine. Pull request 13 fixes that one trigger. This experiment addresses the shared fate behind it.

`zmux-keep` gives each pane a small holder process that owns the terminal. The unmodified `zmuxd` runs a disposable relay. Kill the daemon, start it again, and the same shell returns with its variables, screen, scrollback and exit code.

## Designs compared

| | original | escrow (model) | keep |
| --- | --- | --- | --- |
| Idea | Daemon owns every PTY | Supervisor holds spare PTY descriptors and restarts the daemon | One holder per pane, daemon is replaceable |
| Under test | Real `zmuxd` from the base commit | `escrow_model.c`, not a patched `zmuxd` | `keep.c` under the real `zmuxd` |
| Daemon kills | 10 | 100 | 100 |
| Panes finished with exact bytes and exit code | 0 of 40 | 40 of 40 | 40 of 40 |
| Longest job stall with the daemon down 5 s | Job died | 4828 ms | 3.9 ms |
| Echo p50 / p95 / p99 | 0.367 / 0.568 / 0.930 ms | Unmeasured | 0.535 / 0.812 / 1.202 ms |
| 200 MB flood, median of 5 | 43.9 MB/s | Unmeasured | 39.1 MB/s |
| Extra private memory per idle pane | 0 | Unmeasured | 134 KiB |
| Dead daemon to all panes readable, 1 / 10 / 50 panes | Never | Unmeasured | 87 / 243 / 1220 ms |

The original gets one kill per trial because nothing is left to kill twice. Escrow matches keep on survival when the daemon returns quickly. Keep wins when it does not, and it works with the daemon as it stands today. Escrow should cost less per keystroke and keep foreground tracking, but it would need changes inside `zmuxd`.

An earlier run on the same machine gave echo p95 0.355 and 0.495 ms and a flood ratio of 0.85, so treat small differences as noise.

## Thresholds

Written into `bench.py` before the first measurement.

| Measure | Limit | Result |
| --- | --- | --- |
| Panes intact after repeated SIGKILL | 100% | 100% |
| Added echo latency, p95 | 1 ms | 0.244 ms |
| Flood throughput against the original | 0.8 | 0.891 |
| Private memory per idle pane | 1024 KiB | 134 KiB |

All four pass. It is not a SWITCH because the parity gaps below are user-visible.

- **SWITCH** if a holder built into `zmuxd` keeps these four limits, closes the gaps, and loses no pane or byte in 10,000 kills on Linux and macOS. The 100 kills here only bound the failure rate below about 3% per kill.
- **STAY with escrow instead** if a real escrow patch brings panes back within 1 s of any crash or upgrade, because the stall then stops mattering.
- **Reject** on any lost pane or byte.

## Known gaps

- `zmux signal NAME KILL` kills the relay, not the job. `zmux kill` works. Pinned by a test.
- `foreground_changed` is not reported for programs inside a kept pane. Pinned by a test.
- `zmux shutdown` still ends kept jobs, as today. Run `zmux-keep park` first for a planned upgrade.
- After `zmux signal NAME HUP`, a daemon crash within 10 s is read as a deliberate kill.
- A job is protected once its holder starts, a few milliseconds after `zmux new` returns.
- A holder crash loses its own pane. A reboot loses all of them.
- A service manager that kills the daemon's whole control group also kills the holders.
- Replay repeats old bells and clipboard writes. Pane ids, names of splits and layout are not restored, only sessions.
- Once the ring wraps, the primary screen hidden behind a full-screen program is not kept in the checkpoint.
- Each pane can use up to 16 MiB of file-backed history. The memory figure above is for idle panes.
- Restoring into a different zmuxd version, macOS, arm64 and real memory-pressure kills are unmeasured.

## Run it

```sh
# From the repository root, with Zig 0.17.1
zig build -Doptimize=ReleaseSafe -Dtarget=x86_64-linux-musl --prefix /tmp/zmux
sh experiments/PORT-4048/build.sh /tmp/zmux /tmp/keep
export ZMUX_BIN=/tmp/zmux/bin KEEP_BIN=/tmp/keep
cd experiments/PORT-4048
sh demo.sh
python3 -m unittest -v test_keep
python3 bench.py --json results.json
```

Everyday use:

```sh
zmux new work --command "exec zmux-keep run work -- bash"
zmux-keep restore --watch ~/.smithers/sessions.sock.pid   # bring panes back after any crash
```

## How it works

The holder reads the terminal into a memory-mapped ring and never parses it. Before the ring evicts bytes that define the screen, a forked child folds them into a checkpoint with `libzmux`. A parser fault costs a checkpoint, not the job. A rejoining relay replays the retained history, the checkpoint, then everything since.

The tests compare restored panes cell by cell with a pane that never crashed, including after the ring wraps and after a resize. Two controls show the checks can fail: a plain pane dies with the daemon, and disabling checkpoints makes the restored screen differ.
