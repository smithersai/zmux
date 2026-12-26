#!/bin/sh
# The same shell twice under the original zmuxd: once plain, once kept. Then the daemon dies.
# Usage: ZMUX_BIN=DIR KEEP_BIN=DIR ./demo.sh
set -eu
root=$(mktemp -d)
export ZMUX_SOCKET="$root/z.sock" ZMUX_KEEP_DIR="$root/keep"
zmux=$ZMUX_BIN/zmux keep=$KEEP_BIN/zmux-keep
"$zmux" new plain --command "exec /bin/sh"
"$zmux" new kept --command "exec '$keep' run kept -- /bin/sh"
"$zmux" exec plain "ANSWER=42"
"$zmux" exec kept "ANSWER=42"
echo "== kill -9 zmuxd"
kill -9 "$(cat "$ZMUX_SOCKET.pid")"
sleep 0.2
"$zmux" ls
echo "== restore"
"$keep" restore --zmux "$zmux"
"$zmux" ls
"$zmux" exec kept 'echo "same shell, ANSWER=$ANSWER"'
"$zmux" shutdown
