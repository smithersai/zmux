#!/bin/sh
# Zig can print a successful fuzz report for one worker after another crashed.
set -eu
target=${1:?expected fuzz or fuzz-live}
runs=${2:?expected a bounded run count}
case "$target" in fuzz|fuzz-live) ;; *) exit 2 ;; esac
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if ! zig build "$target" -Doptimize=ReleaseSafe "--fuzz=$runs" >"$log" 2>&1; then
    cat "$log"
    exit 1
fi
if grep -Eq 'terminated with signal|input saved to|thread [0-9]+ panic:|error: test .*failed' "$log"; then
    cat "$log"
    exit 1
fi
if ! grep -Eq 'Runs: [0-9]+ -> [1-9][0-9]*' "$log"; then
    cat "$log"
    exit 1
fi
tail -12 "$log"
