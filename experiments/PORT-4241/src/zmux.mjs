#!/bin/sh
':' /* 2>/dev/null
# npm entry point for zmux, valid both as a POSIX shell script and as an ES
# module: the shell half sits inside one JavaScript comment, so it must never
# contain that comment's closing token. @VERSION@ is filled in at build time.
#
# The shell half finds the native binary the package manager already installed
# for this host and becomes it, so no Node.js runtime is started, kept resident,
# or even required. Anything unusual (another ZMUX_VERSION, Yarn PnP, omitted
# optional packages, unknown hosts) goes to lib/fallback.mjs, which keeps the
# downloading launcher contract. Running this file with node goes there too.

if [ -n "${ZMUX_BIN:-}" ] && [ -f "$ZMUX_BIN" ] && [ -x "$ZMUX_BIN" ]; then
  exec "$ZMUX_BIN" "$@"
fi

self=$0
[ "${self%/[!/]*}" = "$self" ] && self=./$self
while [ -L "$self" ]; do
  link=$(readlink "$self") || break
  case $link in
    /*) self=$link ;;
    *) self=${self%/*}/$link ;;
  esac
done
dir=${self%/*}

if [ -z "${ZMUX_BIN:-}" ]; then
  case ${ZMUX_VERSION:-@VERSION@} in
    @VERSION@ | v@VERSION@)
      case $(uname -sm) in
        "Linux x86_64") target=linux-x64 ;;
        "Linux aarch64" | "Linux arm64") target=linux-arm64 ;;
        "Darwin arm64") target=macos-arm64 ;;
        "Darwin x86_64") target=macos-x64 ;;
        *) target=unsupported ;;
      esac
      # Nested first, then the flat, pnpm and bun layouts. The version is part
      # of the path, so a different hoisted release can never be picked up.
      # package.json is the first archive entry and LICENSE the last: a package
      # missing either was cut short or half removed after a failed check.
      for scope in "$dir/../node_modules/@smithers" "$dir/../.."; do
        pkg=$scope/zmux-cli-$target
        [ -f "$pkg/package.json" ] && [ -f "$pkg/LICENSE" ] && [ -x "$pkg/v@VERSION@/zmux" ] &&
          exec "$pkg/v@VERSION@/zmux" "$@"
      done
      ;;
  esac
fi

for runtime in node bun; do
  if command -v "$runtime" >/dev/null 2>&1; then
    exec "$runtime" "$dir/../lib/fallback.mjs" "$@"
  fi
done
echo "zmux: no native package for this host is installed next to $dir, and neither node nor bun is on PATH to download one" >&2
exit 127
*/;

await import("../lib/fallback.mjs");
