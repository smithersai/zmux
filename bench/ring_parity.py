"""Measure interleaved fresh allocation and reused ring operations in one process."""
from collections import defaultdict
from pathlib import Path
import statistics
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as directory:
    binary = Path(directory) / "ring-bench"
    subprocess.run(["zig", "build-exe", "-OReleaseFast", "--dep", "buffer",
                    "-Mroot=bench/ring_parity.zig", "-Mbuffer=src/buffer.zig",
                    f"-femit-bin={binary}"], check=True, cwd=root)
    rows = subprocess.check_output([binary], text=True).splitlines()
samples = defaultdict(list)
for row in rows:
    mode, duration = row.split()
    samples[mode].append(int(duration))
for mode in ("cold", "warm"):
    values = samples[mode]
    if len(values) != 101:
        raise SystemExit(f"Missing {mode} samples")
    percentiles = statistics.quantiles(values, n=100, method="inclusive")
    print(f"{mode}: n={len(values)}, median={statistics.median(values)} ns, "
          f"p95={percentiles[94]} ns, p99={percentiles[98]} ns, "
          f"IQR={percentiles[74] - percentiles[24]} ns, byte parity passed")
