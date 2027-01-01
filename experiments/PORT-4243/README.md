# PORT-4243: know what every terminal said

Prototype for the zmux Python SDK (`sdk/python`), side by side with it. Nothing in the SDK changes.

A Python program that runs builds, servers, or agents in zmux panes needs one answer: did this pane print this text? Today the answer can be wrong. If the program is busy for a second while a pane prints 4 MB, zmuxd drops output for that connection, and `AttachedPane.wait_for` then reports "exited, no match" or times out, even though the text was printed.

`Watch` reads many panes on a background thread and gives one of three answers:

- `seen`, with the byte offset and the line
- `absent`, only after every byte so far has been read
- `unknown`, with the byte range that zmuxd no longer has

```python
from zmux_watch import Watch

with Watch(["api", "web"], ["error: ", "Listening on"]) as watch:
    for event in watch.events(timeout=60):  # Match, Exited, or Lost
        print(event)
    print(watch.verdict("web", "error: ").answer)
```

Patterns are literals and match visible text, so colour codes inside `Tests: 5 passed` do not matter.

## How it works

Subscribing to a pane makes zmuxd encode, copy, and queue every chunk. With many busy panes this slows the panes themselves. `Watch` does not subscribe. zmuxd announces activity on every connection, and `Watch` then reads each active pane by offset until it goes quiet. It subscribes only to a pane that prints too fast for that. An offset that does not continue the stream is a gap, and gaps are filled from scrollback.

## Run it

Needs Python 3.10+, `zmuxd`, and a C compiler for the optional native engine.

```sh
export ZMUXD_BIN=/path/to/zmuxd PYTHONPATH=/path/to/zmux/sdk/python
python3 demo.py
python3 -m unittest discover -s tests
python3 bench/bench.py 5
```

## Results

zmuxd 0.5.0 at `4f85bbf` (ReleaseSafe), Linux x86-64, 4 shared cores, so timings are noisy. Medians of 5 runs, or 3 with 40 panes. One marker is printed halfway through the output.

| Scenario | | unwatched | `wait_for` | `wait_pane` | `Watch` |
|---|---|---|---|---|---|
| 1 pane, 4 MB, caller asleep 1 s | found | | 0/5 | 5/5 | 5/5 |
| 1 pane, 16 MB, caller idle | found | | 0/5 | 5/5 | 5/5 |
| | seconds | 0.63 | 0.89 | 1.48 | 0.91 |
| 1 pane, 64 MB, caller asleep 1 s | found | | 3/5 | 5/5 | 5/5 |
| | seconds | 2.23 | 1.54 | 5.39 | 3.05 |
| 1 pane, 64 MB, caller computing 1 s | found | | 2/5 | 5/5 | 0/5, all `unknown` |
| 40 panes, 1 MB each | found | | 9/120 | 120/120 | 120/120 |
| | seconds | 2.62 | 28.32 | 7.92 | 6.40 |
| | daemon CPU s | 8.0 | 108.9 | 28.6 | 10.7 |
| Idle pane, send to match | median ms | | 0.25 | not measured | 21 |

`wait_pane` needs a thread and a connection per pane (zmuxd allows 256), and cannot say that text is absent. In an earlier run of the same benchmark it found 116/120.

`Watch` is worse in two cases. It takes about 20 ms to notice output, so keep `wait_for` for quick back-and-forth with one pane. And when the caller holds the GIL through a flood larger than the 10 MB scrollback, it can only answer `unknown`.

The native engine (`engine.c`, own thread, no GIL) halves client CPU but finds nothing that the Python engine misses, so it is not worth shipping. It stays here as a cross-check in the tests.

### Most of the slowdown is one lock in zmuxd

With 40 busy panes and a subscriber, 37 zmuxd threads were stopped in `std.heap.SafeAllocator`, Zig's default allocator for ReleaseSafe, which is how releases are built. The same source built with ReleaseFast (1 run):

| 40 panes, 1 MB each | unwatched | `wait_for` | `wait_pane` | `Watch` |
|---|---|---|---|---|
| found | | 0/40 | 40/40 | 40/40 |
| seconds | 1.05 | 1.04 | 1.12 | 3.64 |
| daemon CPU s | 1.3 | 1.4 | 1.9 | 2.1 |

So a faster allocator in zmuxd would help every client more than `Watch` does, and `Watch` would then be the slowest of the three. ReleaseFast also removes safety checks. Keeping ReleaseSafe with another allocator is the change to try, and is not tested here.

## Decision: EXPERIMENT

What `Watch` adds for good is the answer: `wait_for` loses text at either speed, and `wait_pane` cannot prove absence. Fix the allocator first, then move `Watch` with the Python engine into the SDK only if both hold:

- no run ever answers `absent` for text that was printed
- with 40 panes, it finds 120/120 in at most 3 times the unwatched time (today 2.4 with ReleaseSafe, 3.5 with ReleaseFast)

## Limits

Literal patterns only, no `asyncio` wrapper, Linux only so far. `Watch` uses `zmux._transport.verify_peer_euid`, which is private to the SDK.
