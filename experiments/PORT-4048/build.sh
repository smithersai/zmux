#!/bin/sh
# Build zmux-keep and the escrow model. Usage: ZIG=/path/to/zig ./build.sh ZMUX_PREFIX OUT_DIR
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
prefix=$1 out=$2
flags="-target x86_64-linux-musl -O2 -Wall -Wextra -Werror -std=gnu11"
mkdir -p "$out"
# shellcheck disable=SC2086
"${ZIG:-zig}" cc $flags -I"$prefix/include" "$here/keep.c" "$prefix/lib/libzmux.a" -o "$out/zmux-keep"
# shellcheck disable=SC2086
"${ZIG:-zig}" cc $flags "$here/escrow_model.c" -o "$out/escrow-model"
