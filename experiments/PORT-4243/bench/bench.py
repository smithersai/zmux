"""Compare ways to wait for text, on identical pane output, against a real zmuxd.

    ZMUXD_BIN=... PYTHONPATH=<repo>/sdk/python python3 bench.py [runs] [part of a scenario title]
"""

import os
import resource
import statistics
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))
from zmux import ZmuxClient, ZmuxError  # noqa: E402
from zmux_watch import Watch  # noqa: E402
from zmux_watch.engine import build  # noqa: E402

FILL = "yes 0123456789abcdefghijklmnopqrstuvwxyz | head -c"
RUNS = int(sys.argv[1]) if len(sys.argv) > 1 else 5


def unwatched(path, names, go, busy, library):
    """Control: how long the panes take when nobody reads their output."""
    go()
    busy()
    with ZmuxClient.connect(path) as client:
        for name in names:
            client.wait_pane(name, exit=True, timeout_ms=30000)
    return []


def wait_for(path, names, go, busy, library):
    """Today: attach, then AttachedPane.wait_for on each pane."""
    with ZmuxClient.connect(path) as client:
        panes = [client.attach(n) for n in names]
        go()
        busy()
        return [p.wait_for(pattern="MARK", timeout=30).matched for p in panes]


def wait_pane(path, names, go, busy, library):
    """Today: one connection and one thread per pane, each blocked in pane.wait."""
    found = dict.fromkeys(names, False)

    def one(name):
        with ZmuxClient.connect(path) as client:
            found[name] = client.wait_pane(name, pattern="MARK", exit=True, timeout_ms=30000).raw["reason"] == "pattern"

    threads = [threading.Thread(target=one, args=(n,)) for n in names]
    for t in threads:
        t.start()
    time.sleep(0.1)
    go()
    busy()
    for t in threads:
        t.join()
    return list(found.values())


def watch(path, names, go, busy, library):
    with Watch(names, ["MARK"], socket_path=path, library=library) as w:
        go()
        busy()
        with ZmuxClient.connect(path) as client:
            for name in names:
                client.wait_pane(name, exit=True, timeout_ms=30000)
        return [w.verdict(n, "MARK").answer == "seen" for n in names]


def idle():
    pass


def asleep():
    time.sleep(1)


def computing():
    end = time.monotonic() + 1
    while time.monotonic() < end:
        sum(range(2000))


def cpu_of(pid):
    fields = Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def trial(method, library, count, before, after, busy):
    """Return (panes found, seconds, client CPU seconds, daemon CPU seconds)."""
    with tempfile.TemporaryDirectory() as home:
        path = f"{home}/s"
        with ZmuxClient.connect(path, spawn_daemon=True) as client:
            pid = client.ping().pid
            names = [f"p{i}" for i in range(count)]
            for name in names:
                script = f"stty -echo; read x; {FILL} {before}; echo MARK; {FILL} {after}; exit"
                client.create_session(name, command=script)

            def go():
                for name in names:
                    client.send(name, "", enter=True)

            started, cpu, daemon = time.monotonic(), resource.getrusage(resource.RUSAGE_SELF), cpu_of(pid)
            try:
                found = sum(method(path, names, go, busy, library))
            except ZmuxError as exc:
                print("   ", method.__name__, "raised", type(exc).__name__, exc)
                found = 0
            used = resource.getrusage(resource.RUSAGE_SELF)
            result = (
                found,
                time.monotonic() - started,
                used.ru_utime + used.ru_stime - cpu.ru_utime - cpu.ru_stime,
                cpu_of(pid) - daemon,
            )
            client.shutdown()
            return result


def latency(library, busy, rounds=60):
    """Milliseconds from sending a command to the caller holding its match."""
    samples = []
    with tempfile.TemporaryDirectory() as home:
        path = f"{home}/s"
        with ZmuxClient.connect(path, spawn_daemon=True) as client:
            client.create_session("p", command="stty -echo; n=0; while read x; do n=$((n+1)); echo MARK$n.; done")
            stop = threading.Event()

            def spin():
                while not stop.is_set():
                    sum(range(2000))

            spinner = threading.Thread(target=spin) if busy else None
            if spinner:
                spinner.start()
            time.sleep(0.3)
            patterns = [f"MARK{i}." for i in range(1, rounds + 1)]
            attached = client.attach("p") if library is None else None
            watches = []
            for i in range(0, 0 if attached else rounds, 60):
                watches.append(Watch(["p"], patterns[i : i + 60], socket_path=path, library=library or None))
            for i, pattern in enumerate(patterns):
                started = time.monotonic()
                client.send("p", "", enter=True)
                if attached:
                    attached.wait_for(pattern=pattern, timeout=5)
                else:
                    match = next(watches[i // 60].events(timeout=5))
                    assert match.pattern == pattern
                samples.append((time.monotonic() - started) * 1000)
            stop.set()
            if spinner:
                spinner.join()
            for w in watches:
                w.close()
            client.shutdown()
    return samples


def main():
    only = sys.argv[2] if len(sys.argv) > 2 else ""
    with tempfile.TemporaryDirectory() as directory:
        native = build(Path(directory) / "engine.so")
        methods = [
            ("unwatched", unwatched, None),
            ("sdk wait_for", wait_for, None),
            ("sdk wait_pane", wait_pane, None),
            ("watch, python", watch, None),
            ("watch, native", watch, native),
        ]
        mb = 1 << 20
        scenarios = [
            ("1 pane, 2 MB, caller idle", 1, mb, mb, idle),
            ("1 pane, 4 MB, caller asleep 1 s", 1, 2 * mb, 2 * mb, asleep),
            ("1 pane, 4 MB, caller computing 1 s", 1, 2 * mb, 2 * mb, computing),
            ("1 pane, 16 MB, caller idle", 1, 8 * mb, 8 * mb, idle),
            ("1 pane, 64 MB, caller asleep 1 s", 1, 32 * mb, 32 * mb, asleep),
            ("1 pane, 64 MB, caller computing 1 s", 1, 32 * mb, 32 * mb, computing),
            ("40 panes, 1 MB each, caller asleep 1 s", 40, mb // 2, mb // 2, asleep),
        ]
        for title, count, before, after, busy in scenarios:
            if only not in title:
                continue
            runs = RUNS if count == 1 else min(RUNS, 3)
            print(f"\n{title} ({runs} runs)")
            print(f"  {'method':16}{'found':>10}{'median s':>10}{'client CPU s':>14}{'daemon CPU s':>14}")
            results = {name: [] for name, _, _ in methods}
            for run in range(runs):
                for name, method, library in methods if run % 2 == 0 else reversed(methods):
                    results[name].append(trial(method, library, count, before, after, busy))
            for name, rows in results.items():
                found, *rest = zip(*rows)
                medians = [statistics.median(c) for c in rest]
                print(f"  {name:16}{sum(found):>6}/{count * runs:<3}{medians[0]:>10.2f}{medians[1]:>14.2f}{medians[2]:>14.2f}", flush=True)

        if only:
            return
        print("\nlatency in ms from send to match, 60 rounds")
        print(f"  {'method':16}{'median':>8}{'p95':>8}{'max':>8}")
        for busy in (False, True):
            for name, library in (("sdk wait_for", None), ("watch, python", ""), ("watch, native", native)):
                samples = sorted(latency(library, busy))
                label = f"{name}{' *' if busy else ''}"
                print(f"  {label:16}{statistics.median(samples):>8.2f}{samples[56]:>8.2f}{samples[-1]:>8.2f}", flush=True)
        print("  * while another Python thread computes")


if __name__ == "__main__":
    main()
