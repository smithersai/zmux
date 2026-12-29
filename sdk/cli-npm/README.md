# @smithers/zmux-cli

Thin zero-dependency npm and bunx CLI launcher for [zmux](https://github.com/smithersai/zmux).

## Usage

Use Node.js 20 or later. The launcher can download native binaries for Linux and macOS on x64 or arm64. Automatic installation also requires `tar` on `PATH`.

To try the launcher before the npm package or matching native release is available, run from the repository root with Zig 0.17.1.

```sh
zig build
ZMUX_BIN="$PWD/zig-out/bin/zmux" node sdk/cli-npm/bin/zmux.mjs --version
```

This prints the native binary's version. If `ZMUX_BIN` points to a missing or non-executable file, the launcher exits with status 1 even when a usable binary is on `PATH`. Correct the path or unset the variable before retrying.

Once the package is available in your registry, run via `bunx` or `npx`.

```sh
bunx @smithers/zmux-cli --version
npx @smithers/zmux-cli --version
```

You can also install the launcher globally.

```sh
npm install -g @smithers/zmux-cli
zmux --version
```

## How binary resolution works

On each invocation, the launcher resolves the native `zmux` binary in this order:

1. Explicit `ZMUX_BIN` environment variable if set
2. An existing native `zmux` executable on `PATH` (skipping this launcher wrapper to avoid recursion)
3. The cached binary under `~/.cache/zmux/bin/<version>/zmux` (or `$ZMUX_CACHE_DIR/bin/<version>/zmux`)
4. If the cache has no executable, a download from GitHub Releases for your host target (`linux-x64`, `linux-arm64`, `macos-arm64`, or `macos-x64`), verified against `SHA256SUMS` before extraction and atomic installation into the cache directory

Any sibling `zmuxd` and `zmux-connect` binaries inside the verified tarball are installed alongside `zmux` so daemon auto-spawning works immediately.

## Environment variables

- `ZMUX_BIN`: Override the path to the native `zmux` binary
- `ZMUX_CACHE_DIR`: Override the cache root directory (defaults to `~/.cache/zmux`)
- `ZMUX_VERSION`: Select the cached or downloaded release (defaults to the launcher package version). An explicit binary or a binary on `PATH` still wins.
- `ZMUX_RELEASE_BASE_URL`: Set the directory URL containing `SHA256SUMS` and the release archives, for example on an internal mirror. A blank value uses GitHub Releases.

The JavaScript API uses the environment passed to `ensureBinary`. An explicit `version` takes precedence over `env.ZMUX_VERSION`, followed by the launcher package version. Omit `env` to use the current process environment.

## Running tests

From the repository root, run the launcher tests and check a clean offline installation with local fixtures.

```sh
npm test --prefix sdk/cli-npm
```
