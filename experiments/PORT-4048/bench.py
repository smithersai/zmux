"""Side-by-side measurements. Run: ZMUX_BIN=... KEEP_BIN=... python3 bench.py [--quick] [--json FILE]

original  the unmodified zmuxd built from the base commit
escrow    escrow_model.c, a model of the best fix on the current stack
keep      zmux-keep running under that same unmodified zmuxd
"""

import argparse
import base64
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from harness import ESCROW, HERE, Daemon, alive, log, until

# Fixed before the first measurement. SWITCH needs all of them plus the parity gaps closed.
THRESHOLDS = {
    "panes_intact_fraction": 1.0,       # alive, byte-exact output, right exit code
    "added_echo_p95_ms": 1.0,
    "flood_throughput_ratio": 0.8,
    "private_kib_per_idle_pane": 1024,
}
PY = sys.executable
JOB = f"{PY} {HERE / 'jobs.py'}"


def expected(lines):
    return b"".join(b"line %08d %s\r\n" % (i, b"x" * (i % 60)) for i in range(lines))


def pct(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, int(q * len(values)))]


def fresh():
    return Daemon(tempfile.mkdtemp(prefix="b", dir=os.environ.get("KEEP_TMP")))


def survival(trials, crashes, panes, lines, gap):
    """SIGKILL the daemon repeatedly while every pane runs a job with checkable output."""
    want = expected(lines)
    out = {}
    for design in ("original", "escrow", "keep"):
        intact = survived = exits = kills = 0
        for _ in range(trials):
            if design == "escrow":
                with tempfile.TemporaryDirectory(dir=os.environ.get("KEEP_TMP")) as tmp:
                    subprocess.run([ESCROW, str(panes), "50", str(crashes), str(int(gap * 1000)), tmp, "--",
                                    PY, HERE / "jobs.py", "count", str(lines), "0.001", "7"], check=True)
                    kills += crashes
                    for i in range(panes):
                        data = (Path(tmp) / f"{i}.out").read_bytes()
                        code = int((Path(tmp) / f"{i}.status").read_text())
                        survived += data.endswith(want[-40:])
                        exits += code == 7
                        intact += data == want and code == 7
                continue
            d = fresh()
            for i in range(panes):
                d.new(f"j{i}", f"exec {JOB} count {lines} 0.001 7", kept=design == "keep")
            for _ in range(crashes if design == "keep" else 1):
                time.sleep(gap)
                d.crash()
                kills += 1
                if design == "keep":
                    d.restore()
            present = {s["sessionName"]: s["paneId"] for s in d.sessions()}
            rpc = d.rpc()
            for i in range(panes):
                pane = present.get(f"j{i}")
                if not pane:
                    continue
                code = rpc.call("pane.wait", paneId=pane, exit=True, timeoutMs=50000)["exitCode"]
                got = rpc.call("session.capture", sessionId=pane, lines=lines + 10, format="raw")
                data = base64.b64decode(got["textBase64"])
                survived += data.rstrip().endswith(want[-40:].rstrip())
                exits += code == 7
                intact += data.rstrip() == want.rstrip() and code == 7
            rpc.close()
            d.stop()
        total = trials * panes
        out[design] = {"daemon_kills": kills, "panes": total, "finished": survived, "exit_code_ok": exits,
                       "byte_exact": intact}
        log("survival", design, out[design])
    return out


def outage(seconds):
    """Does the job itself make progress while no daemon exists? Longest gap between work units."""
    out = {}
    for design in ("original", "escrow", "keep"):
        with tempfile.TemporaryDirectory(dir=os.environ.get("KEEP_TMP")) as tmp:
            path = Path(tmp) / "work"
            run = seconds + 3
            if design == "escrow":
                subprocess.run([ESCROW, "1", str(int(seconds * 1000)), "1", "1000", tmp, "--",
                                PY, HERE / "jobs.py", "tick", str(path), str(run), "200"], check=True)
            else:
                d = fresh()
                d.new("t", f"exec {JOB} tick {path} {run} 200", kept=design == "keep")
                until(lambda: path.exists() and path.stat().st_size > 0)
                time.sleep(1)
                d.crash()
                time.sleep(seconds)
                if design == "keep":
                    d.restore()
                time.sleep(2.5)
                d.stop()
            t = [float(x) for x in path.read_text().split()]
            out[design] = {"daemon_down_s": seconds, "work_units": len(t), "job_ran_s": round(t[-1] - t[0], 2),
                           "longest_stall_ms": round(max(b - a for a, b in zip(t, t[1:])) * 1000, 1)}
            log("outage", design, out[design])
    return out


def latency(samples):
    """Keystroke to pane_output, through the daemon socket, alternating designs per sample."""
    d = fresh()
    conns = {}
    for name in ("original", "keep"):
        d.new(name, "stty raw -echo; echo up; exec cat", kept=name == "keep")
        d.zmux("wait", name, "--pattern", "up")
        rpc = d.rpc()
        pane = d.pane(name)
        rpc.call("client.attach", paneId=pane, replayMode="none")
        conns[name] = (rpc, pane)
    times = {n: [] for n in conns}
    for i in range(samples + 50):
        for name, (rpc, pane) in conns.items():
            token = b"%06d" % i
            start = time.perf_counter()
            rpc.call("session.send", sessionId=pane, text=token.decode(), enter=False)
            seen = b""
            while token not in seen:
                e = rpc.event()
                if e.get("method") == "pane_output":
                    seen += base64.b64decode(e["params"]["data_base64"])
            if i >= 50:
                times[name].append((time.perf_counter() - start) * 1000)
            time.sleep(0.001)
    for rpc, _ in conns.values():
        rpc.close()
    d.stop()
    out = {n: {"n": len(v), "p50_ms": round(pct(v, .5), 3), "p95_ms": round(pct(v, .95), 3),
               "p99_ms": round(pct(v, .99), 3)} for n, v in times.items()}
    log("latency", out)
    return out


def throughput(megabytes, reps):
    """Flood output with nobody attached. Time from creation to observed exit."""
    d = fresh()
    d.new("warm", "exec true")
    times = {"original": [], "keep": []}
    for r in range(reps):
        for name in times if r % 2 == 0 else reversed(times):
            start = time.perf_counter()
            d.new(f"{name}{r}", f"exec {JOB} flood {megabytes}", kept=name == "keep")
            rpc = d.rpc()
            code = rpc.call("pane.wait", paneId=d.pane(f"{name}{r}"), exit=True, timeoutMs=110000)["exitCode"]
            times[name].append(time.perf_counter() - start)
            tail = d.screen(f"{name}{r}")["text"]
            rpc.close()
            assert code == 0 and "0000999 the quick" in tail, (code, tail[-200:])
            d.zmux("kill", f"{name}{r}", check=False)
    d.stop()
    out = {n: {"mb": megabytes, "median_s": round(statistics.median(v), 3),
               "mb_per_s": round(megabytes / statistics.median(v), 1), "all_s": [round(x, 2) for x in v]}
           for n, v in times.items()}
    out["ratio"] = round(out["keep"]["mb_per_s"] / out["original"]["mb_per_s"], 3)
    log("throughput", out)
    return out


def rollup(pid):
    fields = {}
    for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines()[1:]:
        key, value = line.split(":")
        fields[key] = int(value.split()[0])
    return {"pss": fields["Pss"], "private": fields["Private_Clean"] + fields["Private_Dirty"],
            "shmem_file": fields["Pss_File"] + fields["Pss_Shmem"]}


def ppid(pid):
    return int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])


def memory(panes):
    """Extra resident memory per idle pane: holder plus relay. Daemon growth is reported for scale."""
    d = fresh()
    d.new("seed", "exec sleep 600")
    base = rollup(d.pid())["pss"]
    for i in range(panes):
        d.new(f"o{i}", "exec sleep 600")
    grown = rollup(d.pid())["pss"]
    for i in range(panes):
        d.new(f"k{i}", "exec sleep 600", kept=True)
    until(lambda: sum(v["state"] == "attached" for v in d.kept().values()) == panes)
    total_private, total_pss = [], []
    relays = {s["sessionName"]: s["pid"] for s in d.sessions()}
    for name, row in d.kept().items():
        a, b = rollup(ppid(int(row["pid"]))), rollup(relays[name])
        total_private.append(a["private"] + b["private"])
        total_pss.append(a["pss"] + b["pss"])
    d.stop()
    out = {"panes": panes, "keep_extra_private_kib": statistics.median(total_private),
           "keep_extra_pss_kib": statistics.median(total_pss),
           "daemon_pss_per_plain_pane_kib": round((grown - base) / panes)}
    log("memory", out)
    return out


def recovery(counts, reps):
    """From a dead daemon to every pane readable again, each with a 24x80 screen and 100 KB of history."""
    out = {}
    for n in counts:
        times = []
        for _ in range(reps):
            d = fresh()
            for i in range(n):
                d.new(f"r{i}", f"seq 1 20000; echo tail-{i}; exec sleep 600", kept=True)
            until(lambda: all(int(v["bytes"]) > 100000 for v in d.kept().values()) and len(d.kept()) == n, 60)
            d.crash()
            start = time.perf_counter()
            d.restore()
            panes = {s["sessionName"]: s["paneId"] for s in d.sessions()}
            rpc = d.rpc()
            for i in range(n):
                assert rpc.call("pane.wait", paneId=panes[f"r{i}"], pattern=f"tail-{i}", timeoutMs=20000)["matched"]
            times.append((time.perf_counter() - start) * 1000)
            rpc.close()
            d.stop()
        out[str(n)] = {"median_ms": round(statistics.median(times)), "max_ms": round(max(times))}
        log("recovery", n, out[str(n)])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--json")
    ap.add_argument("--only")
    a = ap.parse_args()
    q = a.quick
    plan = {
        "survival": lambda: survival(*((1, 3, 4, 2000, 0.4) if q else (10, 10, 4, 5000, 0.3))),
        "outage": lambda: outage(1 if q else 5),
        "latency": lambda: latency(100 if q else 2000),
        "throughput": lambda: throughput(20 if q else 200, 1 if q else 5),
        "memory": lambda: memory(4 if q else 20),
        "recovery": lambda: recovery([1, 4] if q else [1, 10, 50], 1 if q else 5),
    }
    result = {"load_before": os.getloadavg(), "cpus": os.cpu_count(), "kernel": os.uname().release}
    for name, fn in plan.items():
        if a.only and name not in a.only.split(","):
            continue
        result[name] = fn()
        if a.json:
            Path(a.json).write_text(json.dumps(result, indent=1) + "\n")
    checks = {}
    if "survival" in result:
        s = result["survival"]["keep"]
        checks["panes_intact_fraction"] = s["byte_exact"] / s["panes"]
    if "latency" in result:
        checks["added_echo_p95_ms"] = round(result["latency"]["keep"]["p95_ms"] - result["latency"]["original"]["p95_ms"], 3)
    if "throughput" in result:
        checks["flood_throughput_ratio"] = result["throughput"]["ratio"]
    if "memory" in result:
        checks["private_kib_per_idle_pane"] = result["memory"]["keep_extra_private_kib"]
    high_is_good = ("panes_intact_fraction", "flood_throughput_ratio")
    result["thresholds"] = {k: {"measured": v, "limit": THRESHOLDS[k],
                                "pass": v >= THRESHOLDS[k] if k in high_is_good else v <= THRESHOLDS[k]}
                            for k, v in checks.items()}
    result["load_after"] = os.getloadavg()
    text = json.dumps(result, indent=1)
    if a.json:
        Path(a.json).write_text(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
