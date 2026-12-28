"""Compare production layout trees with the Lean model for every bounded trace."""
from math import factorial
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
LEAN = ROOT / "verify/lean"
MAX_STEPS = 5
# Step n picks one of three operations and one of n pane ids.
EXPECTED = sum(3**k * factorial(k) for k in range(1, MAX_STEPS + 1))

subprocess.run(["lake", "build", "Zmux.Layout"], check=True, cwd=LEAN)
with tempfile.TemporaryDirectory() as directory:
    binary = Path(directory) / "layout"
    subprocess.run(["zig", "build-exe", "-lc", "--dep", "zmux", "-Mroot=verify/oracle/layout.zig",
                    "-Mzmux=src/main.zig", f"-femit-bin={binary}"], check=True, cwd=ROOT)
    output = subprocess.check_output([binary], text=True)
traces, actual = zip(*(line.split("\t") for line in output.splitlines()))
if len(traces) != EXPECTED or len(set(traces)) != EXPECTED:
    raise SystemExit(f"Expected {EXPECTED} distinct traces, got {len(set(traces))}")
expected = subprocess.check_output(["lake", "env", "lean", "--run", "LayoutOracle.lean"], cwd=LEAN,
                                   input="\n".join(traces) + "\n", text=True).splitlines()
for idx, (trace, zig, lean) in enumerate(zip(traces, actual, expected, strict=True)):
    if zig != lean:
        raise SystemExit(f"Trace {idx}: {trace}\nZig  {zig}\nLean {lean}")
print(f"{len(actual)} layout traces matched")
