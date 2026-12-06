"""Compare every production Zig file with the reviewed inventory in MEMORY.md."""
import argparse
from collections import Counter
import difflib
import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BEGIN = "<!-- inventory begins -->"
END = "<!-- inventory ends -->"


# Mask comments, strings and character literals before matching calls. Include inline
# tests conservatively. A full-source digest also covers indirect calls and aliases.
NONCODE = re.compile(r"""//[^\n]*|\\\\[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'""")
CALL = re.compile(r"\b([a-zA-Z_]\w*)\s*\(")
PRIMITIVES = set("""
    alloc allocSentinel allocPrint allocPrintSentinel create dupe dupeZ realloc remap resize
    free destroy deinit malloc calloc rawAlloc rawFree append appendSlice insert put
    getOrPut ensureUnusedCapacity ensureTotalCapacity initCapacity toOwnedSlice
    socket socketpair socketPair unixStreamSocket accept accept4 pipe pipe2 pipeCloexec
    dup dup2 dup3 open openat openpty posix_openpt eventfd epoll_create1 kqueue pidfd_open
    close close_range fork execve execvp spawn waitpid kill detach join
""".split())


def source_row(path):
    raw = path.read_bytes()
    code = NONCODE.sub(" ", raw.decode())
    sites = Counter()
    for call in CALL.finditer(code):
        name = call[1]
        if name not in PRIMITIVES and not name.endswith(("Alloc", "AllocMaybe", "AllocTimeout")):
            continue
        if re.search(r"\bfn\s+$", code[max(0, call.start() - 16):call.start()]):
            continue
        sites[name] += 1
    signature = ", ".join(f"{name}×{sites[name]}" for name in sorted(sites)) or "none"
    return f"| `{path.relative_to(ROOT)}` | {signature} | `{hashlib.sha256(raw).hexdigest()}` |"


def inventory():
    sources = sorted((ROOT / "src").rglob("*.zig"))
    if not sources:
        raise SystemExit("Missing Zig source tree")
    return "\n".join(source_row(path) for path in sources)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--print-inventory", action="store_true", help="print current hashes for review")
    args = parser.parse_args()
    actual = inventory()
    if args.print_inventory:
        print(actual)
    else:
        document = (ROOT / "MEMORY.md").read_text()
        if document.count(BEGIN) != 1 or document.count(END) != 1:
            raise SystemExit("Missing or duplicate memory inventory delimiters")
        recorded = document.split(BEGIN)[1].split(END)[0].strip()
        if recorded != actual:
            raise SystemExit("\n".join(difflib.unified_diff(recorded.splitlines(), actual.splitlines(),
                                                        "reviewed", "current", lineterm="")))
        print(f"{len(actual.splitlines())} Zig source files matched the inventory")
