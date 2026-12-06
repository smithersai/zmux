"""Compare deterministic production ring traces with the executable Lean model."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory() as directory:
    binary = Path(directory) / "ring"
    subprocess.run(["zig", "build-exe", "--dep", "buffer", "-Mroot=verify/oracle/ring.zig",
                    "-Mbuffer=src/buffer.zig", f"-femit-bin={binary}"], check=True, cwd=ROOT)
    output = subprocess.check_output([binary], text=True)
traces, actual = zip(*(line.split("\t") for line in output.splitlines()))
oracle = ROOT / "verify/lean/.lake/build/bin/ringOracle"
expected = subprocess.check_output([oracle], input="\n".join(traces) + "\n", text=True).splitlines()
for idx, (trace, zig, lean) in enumerate(zip(traces, actual, expected, strict=True)):
    if zig != lean:
        raise SystemExit(f"Trace {idx}: {trace}\nZig {zig}\nLean {lean}")
print(f"{len(actual)} ring traces matched")
