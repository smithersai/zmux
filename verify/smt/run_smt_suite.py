"""Check reviewed Zig spans and require a witness and no counterexample per model."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MODELS = {
    "admission": [("src/server.zig", "pub const max_client_connections"),
                  ("src/server/accept.zig", "pub fn admit("),
                  ("src/server/lifecycle.zig", "pub fn finishActiveConnection(")],
    "ring": [("src/buffer.zig", "pub const max_capacity"), ("src/buffer.zig", "pub fn append(")],
    "frame": [("src/rpc_line_reader.zig", "pub fn nextBufferedLineAlloc(")],
    "cstring": [("src/c_api/scrollback.zig", "pub fn allocCString(")],
    "epoll": [("src/reactor/epoll.zig", "const max_batch"), ("src/reactor/epoll.zig", "pub fn wait(")],
}


def source_digest(path, marker):
    lines = (ROOT / path).read_bytes().splitlines(keepends=True)
    start, = [i for i, line in enumerate(lines) if line.lstrip().startswith(marker.encode())]
    end = start
    if "fn " in marker:
        indent = lines[start][:len(lines[start]) - len(lines[start].lstrip())]
        end = next(i for i in range(start + 1, len(lines)) if lines[i].rstrip() == indent + b"}")
    return hashlib.sha256(b"".join(lines[start:end + 1])).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="verify source pins and solve every model")
    mode.add_argument("--update-pins", action="store_true", help="record reviewed source changes")
    args = parser.parse_args()
    pins = {name: {path + "#" + marker: source_digest(path, marker) for path, marker in spans}
            for name, spans in MODELS.items()}
    manifest = HERE / "model_pins.json"
    if args.update_pins:
        manifest.write_text(json.dumps(pins, indent=2) + "\n")
        return
    if pins != json.loads(manifest.read_text()):
        raise SystemExit("Zig source pins changed. Review the SMT models.")
    proofs = sorted((HERE / "proofs").glob("*.smt2"))
    if {proof.stem for proof in proofs} != set(MODELS):
        raise SystemExit("Incomplete proof inventory")
    for proof in proofs:
        result = subprocess.run(["z3", "-T:20", str(proof)], capture_output=True, text=True, timeout=25)
        if result.returncode or result.stderr or result.stdout.split() != ["sat", "unsat"]:
            raise SystemExit(f"{proof.name}: {result.stdout} {result.stderr}")
        print(f"{proof.name}: sat / unsat")


if __name__ == "__main__":
    main()
