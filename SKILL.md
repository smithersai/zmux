---
name: zmux
description: Drive, inspect, wait on, signal, and record persistent PTY terminal sessions and interactive TUIs using the zero-dependency zmux daemon (zmuxd), native stdio MCP server (zmux mcp), agent-native CLI verbs, and official TypeScript, Effect/VibeLang, Python, and C99 SDKs.
---

# zmux

`zmux` is a headless, zero-dependency PTY session multiplexer and terminal intelligence daemon written in Zig. Use it whenever an agent needs persistent shell sessions, structured command execution with exit codes, server-side event waits, or multi-turn interaction with full-screen TUIs (`vim`, `htop`, REPLs, interactive CLIs, nested coding agents) without depending on `tmux(1)`.

## 1. Mental model and architecture

```text
+----------------------------------+   UNIX socket / JSON-RPC 2.0    +-----------------------------------+
|  Agent via `zmux mcp` (stdio)    | ------------------------------> |  zmuxd (long-lived Zig daemon)    |
|  Agent via `zmux` CLI verbs      | ------------------------------> |  - Mux tree: sessions/windows/    |
|  SDKs (TS, Effect, Python, C99)  | ------------------------------> |    panes (splits + zoom)          |
|  Human attach / `zmux ssh`       | ------------------------------> |  - kqueue / epoll+pidfd reactor   |
|  Web UI via `zmux-ws` bridge     | ------------------------------> |  - Pure-Zig VT100/xterm/OSC grid  |
+----------------------------------+                                 |  - Bounded scrollback (10 MiB)    |
                                                                     |  - Asciicast v2 recorder (.cast)  |
                                                                     +-----------------+-----------------+
                                                                                       |
                                                                                       v
                                                                     +-----------------------------------+
                                                                     |  OS PTY child processes           |
                                                                     |  (shells, builds, servers, TUIs)  |
                                                                     +-----------------------------------+
```

Core invariants to rely on:

- **Daemon owns the PTYs (`zmuxd`):** Sessions survive client disconnects and agent turn boundaries while `zmuxd` runs. Every `zmux` CLI command and `zmux mcp` auto-spawns `zmuxd` on demand unless `--no-spawn` is passed (`zmux shutdown` and `zmux doctor` never auto-spawn). By default `zmuxd` self-exits after 3600 idle seconds only when it has zero live panes and zero attached clients (`--idle-seconds 0` disables idle exit).
- **Mux hierarchy and target resolution:** The daemon maintains `sessions -> windows -> panes`. Creating a session returns `sessionId`, `windowId`, `paneId`, and `generation`. Commands accepting a `target` (CLI `<id>` or MCP `target`) accept either a session name, a session ID, or a pane ID (exact IDs take precedence over names). Duplicate session names fail with `DuplicateSessionName` (`conflict`).
- **Pure-Zig VT100/xterm/OSC state engine:** Every pane feeds raw PTY output simultaneously into a bounded byte-ring scrollback buffer (default 10 MiB, maximum 64 MiB) and an embedded VT state machine tracking primary and alternate screen buffers, cursor position and visibility, DEC modes, SGR colors and attributes, UTF-8 wide cells, OSC 0/2 titles, OSC 7 working directories, OSC 52 clipboard, OSC 133 shell prompt and command boundaries, and OSC 7501/9/777 agent status.
- **Zero-poll OS reactor:** macOS uses `kqueue(2)` (`EVFILT_PROC` + `NOTE_EXIT`) and Linux uses `epoll(7)` + `eventfd(2)` + `pidfd_open(2)` for instant output and process exit handling.
- **Same-UID socket security:** Default daemon-managed directories (`~/.smithers` or `/tmp/zmux-<euid>`) require mode `0700` owned by the current UID, sockets bind with mode `0600`, and both peers verify matching effective UIDs via `SO_PEERCRED` (Linux) or `getpeereid(3)` (macOS). Up to 256 concurrent client connections are supported.

### Socket path resolution and environment variables

`--socket PATH` always wins. Without it, `zmux`, `zmuxd`, `zmux-connect`, and all SDKs resolve the socket path in this exact order:

1. `$ZMUX_SOCKET`
2. `$SMITHERS_SESSION_SOCKET`
3. `$XDG_RUNTIME_DIR/smithers-sessions.sock`
4. `$HOME/.smithers/sessions.sock`
5. `/tmp/zmux-<euid>/sessions.sock` (when `HOME` is unset)

UNIX socket paths must be 103 bytes or fewer on macOS and 107 bytes or fewer on Linux.

| Variable | Consumer | Purpose |
|----------|----------|---------|
| `ZMUX_SOCKET` | CLI, daemon, MCP, SDKs | Highest-priority socket path override via environment |
| `SMITHERS_SESSION_SOCKET` | CLI, daemon, MCP, SDKs | Secondary socket path override |
| `XDG_RUNTIME_DIR` | CLI, daemon, MCP, SDKs | Resolves `<dir>/smithers-sessions.sock` when higher overrides are unset |
| `HOME` | CLI, daemon, MCP, SDKs | Resolves `<home>/.smithers/sessions.sock` when higher overrides are unset |
| `ZMUX_LOG_LEVEL` | `zmuxd` | Structured stderr JSON log level: `error`, `warn` (default), `info`, or `debug` |
| `ZMUX_BIN` | `@smithers/zmux-cli` | Explicit path to a native `zmux` executable |
| `ZMUX_CACHE_DIR` | `@smithers/zmux-cli` | Override binary cache root (default `~/.cache/zmux`, stores under `bin/<version>/`) |
| `ZMUX_VERSION` | `@smithers/zmux-cli`, `install.sh` | Pin release version tag to download |
| `ZMUX_RELEASE_BASE_URL` | `@smithers/zmux-cli` | Override release tarball base URL for mirrors or offline setups |
| `ZMUX_INSTALL_DIR` | `scripts/install.sh` | Target install directory (default `~/.local/bin`) |
| `ZMUX_REPO` | `scripts/install.sh` | Override GitHub `owner/repo` source (default `smithersai/zmux`) |
| `ZMUX_BASE_URL` | `scripts/install.sh` | Override release asset base URL in POSIX installer |
| `ZMUX_WS_TOKEN` | `zmux-ws` | Bearer token for WebSocket/HTTP/SSE bridge (random 32-byte token if unset) |

## 2. Install and setup

### Install the native binary

```sh
# SHA-256 verified POSIX installer (installs zmux, zmuxd, zmux-connect into ~/.local/bin)
curl -fsSL https://raw.githubusercontent.com/smithersai/zmux/main/scripts/install.sh | sh

# Homebrew
brew install https://github.com/smithersai/zmux/releases/latest/download/zmux.rb

# Nix flakes
nix run github:smithersai/zmux -- doctor --json

# Run the Node or Bun launcher
bunx @smithers/zmux-cli doctor --json
```

The launcher uses `ZMUX_BIN` first. If that path is missing or not executable, it exits with status 1.
Without an override, it looks for a native `zmux` on `PATH`, then in the versioned cache.
Only a download triggers SHA-256 verification.

### Register the native MCP server (`zmux mcp`)

```sh
# Claude Code (native binary or zero-install launcher)
claude mcp add zmux -- zmux mcp
claude mcp add zmux -- bunx @smithers/zmux-cli mcp

# Codex
codex mcp add zmux -- zmux mcp
codex mcp add zmux -- bunx @smithers/zmux-cli mcp
```

For Cursor (`.cursor/mcp.json`) or Antigravity (`~/.gemini/antigravity/mcp_config.json`):

```json
{
  "mcpServers": {
    "zmux": {
      "command": "zmux",
      "args": ["mcp"]
    }
  }
}
```

To run without pre-installing the binary, set `"command": "bunx"` and `"args": ["@smithers/zmux-cli", "mcp"]`.

## 3. Native stdio MCP server (`zmux mcp`)

`zmux mcp` is compiled directly into the native `zmux` binary with zero Node or Python dependencies.

- **Transport:** Newline-delimited JSON-RPC 2.0 over stdin and stdout (max incoming request line: 1 MiB).
- **Protocol versions:** Negotiates `2024-11-05` (default) and `2025-03-26`.
- **Server identity:** `{"name": "zmux", "version": "0.5.0"}`, capabilities `{"tools": {}}`.
- **Supported MCP methods:** `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- **CLI flags:** `zmux mcp [--socket PATH] [--no-spawn]`.
- **Tool result envelope:** Every `tools/call` returns `{"content":[{"type":"text","text":"..."}],"isError":false}` on success. Protocol or schema violations return JSON-RPC errors (`-32700` parse, `-32600` invalid request, `-32601` method not found, `-32602` unknown tool or invalid arguments). Daemon connection errors (`failed to connect to zmuxd: ...`) and daemon RPC errors (`RPC error: ...`) return MCP tool outcomes with `"isError": true`.

### Verified MCP tool catalog (9 tools)

All 9 tool names, input schemas, and backing RPCs are verified directly from `src/cli/mcp_tools.zig`. Every tool enforces `additionalProperties: false`.

| Tool | Backing RPC | Required args | Optional args | Returns (`content[0].text` JSON) |
|------|-------------|---------------|---------------|----------------------------------|
| `zmux_list_sessions` | `session.list` | none | none | Array of session/pane objects (`id`, `title`, `pid`, `state`, `cwd`, `shell`, `scrollbackBytes`, `exitStatus`, `exitCode`, `signal`, `generation`, `sessionId`, `sessionName`, `windowId`, `paneId`, `paneTitle`) |
| `zmux_create_session` | `session.create` | none | `name` (string), `command` (string), `cwd` (string), `rows` (int `1..65535`), `cols` (int `1..65535`) | Created session object (`id`, `title`, `pid`, `state`, `cwd`, `shell`, `scrollbackBytes`, `exitStatus`, `exitCode`, `signal`, `generation`, `sessionId`, `windowId`, `paneId`) |
| `zmux_send_input` | `session.send` | `target` (string, minLen 1), `text` (string) | `enter` (bool, default `false`) | `{"ok": true}` |
| `zmux_send_key` | `session.sendKey` | `target` (string, minLen 1), `key` (string, minLen 1) | none | `{"ok": true}` |
| `zmux_read_screen` | `session.screen` (v0.4.0 fallback: `session.capture`) | `target` (string, minLen 1) | `scrollback` (int `>= 0`, default `0`), `includeCells` (bool, default `false`) | `ScreenSnapshot` (`paneId`, `generation`, `semanticStatus`, `rows`, `cols`, `cursor`, `altScreen`, `title`, `cwd`, `promptState`, `lastCommandExitCode`, `commandSeq`, `agentStatus`, `modes`, `text`, `lines`, plus `cells` when requested) |
| `zmux_wait` | `pane.wait` | `target` (string, minLen 1) plus at least one condition | `pattern` (string), `exit` (bool), `idleMs` (int `>= 1`), `commandDone` (bool), `timeoutMs` (int `>= 1`, default `30000`) | `PaneWaitResult` (`matched`, `reason`, `matchText`, `exitCode`, `signal`, `generation`, `offset`, `screenText`) |
| `zmux_exec` | `pane.exec` | `target` (string, minLen 1), `command` (string, minLen 1) | `timeoutMs` (int `>= 1`, default `30000`) | `PaneExecResult` (`paneId`, `exitCode`, `signal`, `output`, `outputBase64`, `timedOut`, `durationMs`) |
| `zmux_signal` | `pane.signal` | `target` (string, minLen 1), `signal` (string, minLen 1) | none | `{"ok": true, "paneId": "...", "signal": "SIG..."}` |
| `zmux_terminate` | `session.terminate` | `target` (string, minLen 1) | none | `{"ok": true}` |

Important tool semantics:

- **`zmux_wait` timeouts are structured results, not MCP errors:** When `timeoutMs` elapses without matching, `isError` is `false` and the JSON payload has `"matched": false` and `"reason": "timeout"` alongside the latest `"screenText"`. Always inspect `matched` and `reason` (`pattern`, `exit`, `idle`, `prompt`, `status`, or `timeout`). The MCP client RPC timeout scales to `min(timeoutMs + 5000, 600000)` ms.
- **`zmux_exec` expects a POSIX shell pane:** It wraps `command` in split-`printf` sentinel framing so PTY input echo never triggers false completion matches, capturing up to 2 MiB of output (`output` plus exact `outputBase64`) and returning `exitCode`, `signal`, `timedOut`, and `durationMs`. Never call `zmux_exec` while a full-screen TUI or non-shell program owns the pane.
- **`zmux_read_screen` degrades cleanly:** On v0.5.0+ daemons it calls `session.screen` with `includeScrollback: scrollback` and `includeCells: includeCells`. On v0.4.0 daemons returning `-32601 MethodNotFound`, it automatically falls back to `session.capture` with `lines: 200 + scrollback`.
- **`zmux_signal` delivers to the foreground process group by default (`group: true`):** Accepted signal names (case-insensitive, with or without `SIG` prefix): `INT`, `TERM`, `KILL`, `HUP`, `STOP`, `CONT`, `WINCH`, `USR1`, `USR2`.

## 4. Agent-native CLI verbs

When using `zmux` via a shell tool (pure Skill mode), pass `--json` on any verb for machine-readable JSON-RPC responses.

### Global flags and exit codes

- Global flags (accepted before or after subcommands, except `-V`/`--version` before subcommands): `--socket PATH`, `--no-spawn`, `--json`, `-V`/`--version`, `-h`/`--help`.
- Exit codes: `0` on success, `1` on runtime, RPC, wait timeout, or non-zero `run`/`exec` command exit, `2` on CLI argument usage errors.

### Complete subcommand reference

| Command | Flags and syntax | Behavior |
|---------|------------------|----------|
| `zmux new [name]` | `--command CMD`, `--cwd DIR`, `--rows N`, `--cols N` | Create a new session and pane (defaults `cwd` to caller's current directory) |
| `zmux ls` | `--json` | List sessions and panes (`SESSION`, `PANE`, `STATE`, `PID`, `TITLE`) |
| `zmux run <id> [--] <cmd...>` | `--timeout-ms N` (default `30000`), `--json` | Alias `zmux exec`. Execute a shell command inside a live shell pane, print output to stdout, exit 1 on timeout or non-zero status |
| `zmux screen <id>` | `--format plain\|ansi\|cells\|json`, `--scrollback N` | Read rendered VT screen state (`plain` default). Falls back to `session.capture` on v0.4.0 daemons |
| `zmux wait <id>` | `--pattern STR`, `--exit`, `--idle-ms N`, `--command-done`, `--timeout-ms N` (default `30000`), `--json` | Block server-side with zero polling until any condition matches. Prints matched reason and exits 1 on timeout |
| `zmux send <id> [text]` | `--enter`, `--key KEY`, `--stdin` | Send UTF-8 text, a named key, or up to 4 MiB of raw bytes from stdin (`--stdin`, exits 1 if more input remains) |
| `zmux capture <id>` | `--lines N` / `-n N` (default `200`), `--follow` / `-f`, `--json` | Alias `zmux tail`. Dump recent scrollback lines or follow live output read-only without affecting pane size |
| `zmux signal <id> <SIG>` | Signal: `INT`, `TERM`, `KILL`, `HUP`, `STOP`, `CONT`, `WINCH`, `USR1`, `USR2` | Send a POSIX signal to the pane's foreground process group |
| `zmux split <id>` | `-h` (horizontal), `-v` (vertical, default), `--command CMD` | Split an existing pane and return the new `paneId` |
| `zmux close <id>` | `--json` | Close one pane (falls back to `session.terminate` on v0.4.0 daemons) |
| `zmux kill <id>` | `--json` | Terminate a session (`SIGHUP`+`SIGCONT` -> `SIGTERM` after 100 ms -> `SIGKILL`) |
| `zmux rename <id> <name>` | `--json` | Rename a session |
| `zmux record <id> <action>` | `<action>`: `start\|stop\|status`, `--out FILE` | Manage asciicast v2 `.cast` recording for a pane (`start --out session.cast`, `status`, `stop`). The CLI also parses `export`, but the daemon rejects it |
| `zmux events` | `--panes a,b` (default `*`) | Subscribe via `events.subscribe` and stream live NDJSON notifications (`pane_output`, OSC changes, exits) |
| `zmux [attach] <name>` | `--no-create`, `--command CMD`, `--detach-key KEY` (default `ctrl-\`), `--readonly`, `--replay raw\|vt` | Interactive attach (`--replay vt` restores full-screen TUI state losslessly). With piped stdin, it sends the input and exits once the pane has been quiet for 2 seconds. `--readonly` ignores piped stdin and follows until the session ends |
| `zmux ssh <host> [name]` | `--remote-socket PATH`, `--ssh-opt OPT` (up to 16), `--detach-key KEY`, `--readonly` | Forward a remote `zmuxd` UNIX socket over SSH with automatic reconnect (up to 8 attempts, backoff 250 ms to 8000 ms) and `resumeFromOffset` recovery. Requires a running remote `zmuxd` and never starts one. The default remote socket is `/tmp/zmux-remote.sock` |
| `zmux mcp` | `--socket PATH`, `--no-spawn` | Start the built-in stdio MCP server |
| `zmux doctor` | `--socket PATH`, `--json` | Inspect CLI version, socket path length, parent dir mode and ownership, `zmuxd` binary discovery, and live `daemon.ping` telemetry without spawning a daemon |
| `zmux daemon [args...]` | Forwarded to `zmuxd`: `--socket PATH`, `--idle-seconds SECONDS`, `--log-level error\|warn\|info\|debug` | Exec sibling `zmuxd` directly |
| `zmux shutdown` | `--socket PATH`, `--json` | Gracefully stop the local `zmuxd` daemon (never auto-spawns) |

### Supported named keys (`zmux send --key` and `zmux_send_key`)

All key names are case-insensitive (`src/native/keys.zig`):

- **Control chords:** `C-a` through `C-z` (mapped to `0x01`..`0x1A`, for example `C-c` interrupt, `C-d` EOF, `C-l` redraw, `C-z` suspend)
- **Editing and navigation:** `Enter` / `Return`, `Tab`, `Backspace`, `Escape` / `Esc`, `Space`, `ArrowUp` / `Up`, `ArrowDown` / `Down`, `ArrowRight` / `Right`, `ArrowLeft` / `Left`, `Home`, `End`, `PageUp`, `PageDown`, `Insert`, `Delete`
- **Function keys:** `F1` through `F12`

## 5. Multi-turn interactive TUI driving and playbooks

### Playbook A: Deterministic shell work (`zmux_exec` / `zmux run`)

Use a named shell session to preserve working directory, environment variables, virtualenvs, and build state across turns:

```sh
zmux new build --command "/bin/sh" --cwd "$PWD" --rows 40 --cols 120
zmux run build --timeout-ms 60000 -- zig build test
zmux screen build --format plain
zmux kill build
```

With MCP:

1. `zmux_create_session` with `{"name": "build", "command": "/bin/sh", "rows": 40, "cols": 120}`
2. `zmux_exec` with `{"target": "build", "command": "zig build test", "timeoutMs": 60000}`
3. Check `exitCode` and `timedOut` in the returned JSON.
4. `zmux_terminate` with `{"target": "build"}` when finished.

### Playbook B: Driving full-screen TUIs and interactive REPLs

Never use `zmux_exec` / `zmux run` inside a TUI (`vim`, `less`, `htop`, database consoles, `python`, interactive CLI wizards, nested coding agents). Drive them through the VT screen loop:

1. **Launch with explicit dimensions:** `zmux_create_session` (`rows: 40, cols: 120`, `command: "vim file.txt"` or `"python3"`).
2. **Wait for ready state:** `zmux_wait` with a known `pattern` (such as `">>> "` or a UI header) or `idleMs: 300` so the initial draw settles.
3. **Inspect rendered state:** `zmux_read_screen` (or `zmux screen <id> --format json`). Inspect:
   - `text` and `lines` for clean ANSI-free viewport text
   - `altScreen` (`true` when a full-screen TUI owns the alternate buffer)
   - `cursor` (`row`, `col`, `visible`) to verify focus and input location
   - `title`, `cwd`, `promptState`, `agentStatus`, and `modes` (`bracketedPaste`, `decckm`, `mouseMode`)
   - Pass `includeCells: true` only when you need color or bold/inverse highlight state (for example detecting which menu item is selected via `inverse: true`).
4. **Act with text or named keys:** Use `zmux_send_input` (`enter: false` for TUI hotkeys or raw typing, `enter: true` to submit) and `zmux_send_key` (`Escape`, `ArrowDown`, `Tab`, `Enter`, `C-c`).
5. **Re-wait and verify:** Call `zmux_wait` (`pattern` or `idleMs`) and `zmux_read_screen` after each turn so you never race ahead of TUI rendering.
6. **Clean exit and cleanup:** Exit the TUI cleanly (for example `Escape` then `:wq` + `enter: true`) and wait with `zmux_wait` (`{"target": "...", "exit": true, "timeoutMs": 5000}`), or call `zmux_terminate`.

### Playbook C: Parallel background server plus test runner

```sh
# 1. Start a dev server in pane 1 and wait for its readiness log
zmux new app --command "bun run dev" --cwd "$PWD"
zmux wait app --pattern "listening on" --timeout-ms 15000

# 2. Optional: record the session for post-mortem debugging
zmux record app start --out /tmp/app-run.cast

# 3. Split a sibling pane or create a second session to run integration checks
zmux new tests --command "/bin/sh" --cwd "$PWD"
zmux run tests --timeout-ms 60000 -- bun test

# 4. Stop recording and clean up both sessions
zmux record app stop
zmux kill tests
zmux kill app
```

### Playbook D: Failure, timeout, and recovery playbook

| Symptom | Diagnosis | Recovery action |
|---------|-----------|-----------------|
| `zmux_wait` returns `matched: false`, `reason: "timeout"` | Command is still running, waiting on an interactive prompt (`[y/N]`, password), or exited early | Read `screenText` in the wait result or call `zmux_read_screen` with `scrollback: 100`. Answer the prompt with `zmux_send_input`, wait longer, or interrupt with `zmux_send_key(C-c)` or `zmux_signal(INT)`. |
| `zmux_exec` returns `timedOut: true` or hangs | Foreground command stalled or entered a TUI/pager | Send `zmux_signal(INT)` (or `zmux_send_key(C-c)`), then `zmux_wait(idleMs: 300)` and `zmux_read_screen` to confirm the shell prompt returned. Escalate to `zmux_signal(TERM)` or `zmux_terminate` if stuck. |
| `RPC error: DuplicateSessionName` | A session with that `name` already exists in `zmuxd` | Call `zmux_list_sessions` to inspect existing panes. Reuse the existing target, pick a unique name, or call `zmux_terminate` first. |
| `RPC error: SessionTerminated` | Child process already exited | Check `exitCode` and `signal` in `zmux_list_sessions` and inspect final output with `zmux_read_screen` (`scrollback: 200`). Create a new session or respawn the pane via JSON-RPC `pane.respawn`. |
| `failed to connect to zmuxd` or permission failure | Missing `zmuxd`, stale/foreign socket dir, or over-long socket path (> 103 B macOS / > 107 B Linux) | Run `zmux doctor --json` and inspect `socketPathOk`, `parentSecure`, `daemonBinaryFound`, `daemonReachable`, and `versionMatches`. Fix permissions (`chmod 0700 ~/.smithers`) or pass a shorter `--socket /tmp/z.sock`. |
| Corrupted or clipped TUI when a human attaches | Raw scrollback replay on an alternate-screen app | Attach with `zmux attach <name> --replay vt` (and `--readonly` when observing an agent pane without stealing focus or resizing). |

## 6. SDK and embedding quick-reference

All SDKs share exact socket path precedence, same-UID peer authentication, and the OpenRPC 1.3.2 contract in `protocol/openrpc.json` (39 RPC methods, 13 push notifications, 11 error kinds).

### TypeScript / Bun / Node (`@smithers/zmux`)

```ts
import { ZmuxClient } from "@smithers/zmux"

const client = await ZmuxClient.connect({ spawnDaemon: true })
const pane = await client.createSession({ id: "agent", command: "/bin/sh" })
const res = await client.execPane({ paneId: pane.paneId, command: "uname -a", timeoutMs: 10000 })
const screen = await client.screen({ paneId: pane.paneId })
console.log(res.exitCode, screen.title, screen.cwd, screen.text)
await client.terminateSession(pane.paneId)
client.close()
```

Browser and WebSocket bridge (`@smithers/zmux/xterm` and `zmux-ws`):

```sh
zmux-ws --spawn-daemon --port 7681 --demo
```

### Effect v4 and VibeLang (`@smithers/zmux-effect`)

```vibe
import { ZmuxClient } from "@smithers/zmux-effect"

provide ZmuxClient.unix() {
  const pane = ZmuxClient.createSession({ name: "agent", shell: "/bin/sh" })
  const res = ZmuxClient.execPane(pane.paneId, "uname -a")
  Console.log(res.exitCode, res.output)

  Effect.scoped {
    const attached = ZmuxClient.attach(pane.paneId, { readOnly: true })
    const chunks = Stream.runCollect(attached.output.take(1))
    Console.log(chunks)
  }
}
```

### Python 3.10+ (`zmux`, zero dependencies, sync and `asyncio`)

```python
from zmux import ZmuxClient

with ZmuxClient.connect(spawn_daemon=True) as client:
    pane = client.create_session("agent", command="/bin/sh", rows=30, cols=100)
    res = client.exec_pane(pane.pane_id, "uname -a", timeout_ms=10000)
    snap = client.screen(pane.pane_id)
    print(res.exit_code, snap.text)
    client.terminate_session(pane.pane_id)
```

For `asyncio`, import `AsyncZmuxClient` from `zmux` and `await` the same methods (`connect`, `create_session`, `exec_pane`, `wait_pane`, `screen`, `send`, `send_key`, `signal_pane`, `attach`, `terminate_session`).

### C99 static library (`libzmux.a` + `include/zmux.h`)

Link `zig-out/lib/libzmux.a` with `include/zmux.h` for C, Swift, Rust, or Go embeddings:

- **Client:** `zmux_client_connect(socket_path, timeout_ms, &client)`, `zmux_client_ping(...)`, `zmux_client_call_raw(client, method, params_json, timeout_ms, &out_json, &out_len)`, `zmux_client_read_frame(...)`, `zmux_client_close(client)`.
- **VT engine:** `zmux_vt_new(rows, cols, max_scrollback)`, `zmux_vt_feed(...)`, `zmux_vt_resize(...)`, `zmux_vt_plain_text(...)`, `zmux_vt_ansi_restore(...)`, `zmux_vt_screen_json(...)`, `zmux_vt_free(vt)`.
- **Scrollback ring:** `zmux_scrollback_new(cap)`, `zmux_scrollback_append(...)`, `zmux_scrollback_capture_lines(...)`, `zmux_scrollback_free(sb)`.
- Always free returned strings with `zmux_string_free(ptr)`.

### Further references

- Pure Skill and Pure MCP setup guide: [docs/agents.md](https://github.com/smithersai/zmux/blob/main/docs/agents.md)
- Complete OpenRPC 1.3.2 wire contract: [protocol/openrpc.json](https://github.com/smithersai/zmux/blob/main/protocol/openrpc.json)
- MCP server and tool catalog implementation: [src/cli/mcp.zig](https://github.com/smithersai/zmux/blob/main/src/cli/mcp.zig) and [src/cli/mcp_tools.zig](https://github.com/smithersai/zmux/blob/main/src/cli/mcp_tools.zig)
