# PORT-4242: pane output as a durable log

An alternative core for `sdk/effect`. Nothing in the shipped packages changes.

## The job

A developer runs agents and builds in many zmux panes and needs all of the output, including after a network cut, a daemon overload, or a crash of their own process.

`AttachedPane.output` cannot promise that today. The stream lives and dies with one connection. When the connection drops, the stream completes normally, so partial output looks finished. When the daemon sheds output, the client moves its offset past the hole and says nothing.

## The idea

The daemon already keeps a ring of output addressed by generation and offset. This prototype reads that ring as a log. `follow(pane, cursor)` yields exact bytes, an explicit gap, a respawn, or an end that was checked against the daemon's own end offset. Every record carries the cursor to resume from, in this process or the next one.

Attach replays at most 256 KiB. Larger holes are read through `session.capture`, which returns up to 4 MiB without saying where it ends. `placeCapture` in `src/log.ts` tests every possible position and fills the hole only when all surviving positions agree on its contents. Otherwise the reader gets a gap.

## Results

Five interleaved runs per cell against a real `zmuxd` 0.5.0 on Linux. `resume` is the current SDK with a hand-written reconnect loop. "Silent" counts panes with wrong bytes and no error or gap reported.

| Scenario | today: complete, silent | resume: complete, silent | pane log: complete, silent |
|---|---|---|---|
| clean, 4 MiB | 5/5, 0 | 5/5, 0 | 5/5, 0 |
| one cut | 0/5, 5 | 5/5, 0 | 5/5, 0 |
| cut every 80 ms | 0/5, 5 | 5/5, 0 | 5/5, 0 |
| 600 ms outage | 0/5, 5 | 0/5, 0 | 5/5, 0 |
| link stalls 700 ms | 0/5, 5 | 0/5, 5 | 5/5, 0 |
| slow consumer | 5/5, 0 | 5/5, 0 | 5/5, 0 |
| outage past the ring (control) | 0/5, 5 | 0/5, 0 | 0/5, 0 |
| 48 MiB bulk | 5/5, 0 | 5/5, 0 | 5/5, 0 |
| fleet of 16 | 0/80, 80 | 16/80, 64 | 80/80, 0 |
| fleet of 64 | 0/320, 320 | 0/320, 320 | 320/320, 0 |
| fleet of 64, one cut | 0/320, 320 | 315/320, 5 | 320/320, 0 |

Median consumer CPU for the bulk run was 948 ms against 2058 ms today, and peak memory 100 MiB against 189 MiB. Two cells go the other way. Recovering from the 600 ms outage cost 969 ms of CPU against 618 ms for `resume`, which lost 2.3 MB. The slow consumer used 130 MiB against 121 MiB.

In the two fleets without a cut the daemon shed output in 29 of 30 runs, at load averages from 3 to 40. A reader that does no work sees drops there too, so the SDK is not the cause. The cause inside the daemon was not isolated.

## Decision: EXPERIMENT

Promote it into `sdk/effect` if 1000 randomized fault runs on Linux and macOS, with holes under 4 MiB, produce exact bytes for every pane, at no more CPU than today on the clean run. One silent mismatch rejects it. A gap reported while the daemon still held the bytes blocks promotion until fixed. An earlier revision of `placeCapture` had that fault, and the tests now cover it.

## Limits

- Bytes the daemon has evicted are gone. A slow reader more than about 4 MiB behind gets a gap, where today's client would buffer without bound. Raise `maxBufferedBytes` to trade memory for that.
- A daemon restart loses the ring, so followers end with `pane_gone`.
- Following attaches one read-only client per pane, which other users see in `client.list`.
- A daemon method that reads a range by offset would replace the capture search and lift the 4 MiB limit.
- The mirror demo survives a killed process. It does not call `fsync`, so it does not cover power loss.

## Run it

Build the daemon with `zig build -Doptimize=ReleaseSafe` at the repository root, then in this directory:

```sh
npm install --no-package-lock --ignore-scripts
npm run check
npm test
node demo/mirror.ts "$ZMUX_SOCKET" ./logs <paneId>...
```

The benchmark also needs the current SDK built with `pnpm install && pnpm run build` in `sdk/effect`:

```sh
BASELINE_SDK="$PWD/../../sdk/effect" npm run bench -- 5
```
