# Using zmux Purely as an AI Agent Skill or MCP

`zmux` gives coding agents persistent, inspectable POSIX PTY sessions with a pure-Zig VT100/xterm/OSC screen engine, server-side waits, structured command execution, and zero runtime dependencies. You can adopt `zmux` standalone for any AI coding agent in three ways:

1. **Pure Skill** (`SKILL.md` + `zmux` CLI verbs): teach an agent that already has a shell tool how to drive `zmux` with zero MCP configuration.
2. **Pure MCP** (`zmux mcp` stdio server): give any MCP host 9 structured terminal tools directly from the single native binary (or zero-install via `bunx @smithers/zmux-cli mcp`).
3. **Skill + MCP together**: combine `zmux mcp` for structured tool calls with `SKILL.md` for multi-turn TUI driving, timeout recovery, and CLI workflows like `zmux record`, `zmux split`, `zmux events`, and `zmux doctor`.

## Architecture

```text
                       AI Agent Host (Claude Code, Codex, Cursor, Antigravity)
                         |                                                 |
         [Pure Skill Mode]                                          [Pure MCP Mode]
         Reads SKILL.md, invokes                                    Speaks MCP JSON-RPC 2.0
         `zmux` CLI verbs (--json)                                  over stdin/stdout (`zmux mcp`)
                         |                                                 |
                         v                                                 v
              +--------------------+                           +------------------------+
              |  zmux CLI (verbs)  |                           | zmux mcp (9 tools)     |
              |  new/run/screen/   |                           | zmux_list_sessions ... |
              |  wait/send/record  |                           | zmux_exec / zmux_wait  |
              +---------+----------+                           +-----------+------------+
                        |                                                  |
                        +----------------------+  +------------------------+
                                               |  |
                                               v  v
                                  UNIX Socket (mode 0600, 0700 dir)
                                  Same-UID auth (SO_PEERCRED / getpeereid)
                                  Newline-delimited JSON-RPC 2.0 (OpenRPC 1.3.2)
                                                  |
                                                  v
                        +---------------------------------------------------+
                        |               zmuxd (Zig daemon)                  |
                        |  - Mux tree: sessions -> windows -> panes         |
                        |  - Pure-Zig VT100/xterm/OSC cell grid + modes     |
                        |  - Zero-poll reactor (kqueue / epoll + pidfd)     |
                        |  - Bounded scrollback ring (10 MiB default)       |
                        |  - Condition-variable pane.wait + pane.exec       |
                        |  - Asciicast v2 (.cast) recorder                  |
                        +-------------------------+-------------------------+
                                                  |
                                                  v
                        +---------------------------------------------------+
                        |  OS PTYs: shells, build loops, dev servers, TUIs  |
                        +---------------------------------------------------+
```

## Choosing a mode

| Mode | Best when | Requirements | Surface available |
|------|-----------|--------------|-------------------|
| **Pure Skill** | Your agent already has a Bash or shell tool and you want full CLI coverage without registering an MCP server | `SKILL.md` + `zmux` binary (or `bunx @smithers/zmux-cli`) | All CLI verbs (`new`, `ls`, `run`/`exec`, `screen`, `wait`, `send`, `capture`/`tail`, `signal`, `split`, `close`, `kill`, `rename`, `record`, `events`, `attach`, `ssh`, `doctor`, `shutdown`) with `--json` |
| **Pure MCP** | You want typed JSON Schema tool calls in Claude Code, Codex, Cursor, Antigravity, or a sandboxed MCP host with no shell tool | `zmux mcp` (or `bunx @smithers/zmux-cli mcp`) | All 9 built-in stdio MCP tools verified in [`src/cli/mcp_tools.zig`](../src/cli/mcp_tools.zig) |
| **Skill + MCP** | You want structured MCP tools by default plus reliable TUI/timeout playbooks and advanced CLI/SDK fallback | Both `SKILL.md` and `zmux mcp` | Full MCP toolset + full CLI + playbooks |

## Part 1: Pure Skill setup and usage

### Install the Skill

Using the Skills CLI (installs from [`skills/zmux/SKILL.md`](../skills/zmux/SKILL.md)):

```sh
npx skills add smithersai/zmux
```

Or install directly from the raw GitHub URL into your agent's global skills folder:

```sh
# Universal / Codex / Antigravity (~/.agents/skills/zmux/SKILL.md)
mkdir -p ~/.agents/skills/zmux
curl -fsSL https://raw.githubusercontent.com/smithersai/zmux/main/SKILL.md \
  -o ~/.agents/skills/zmux/SKILL.md

# Claude Code (~/.claude/skills/zmux/SKILL.md)
mkdir -p ~/.claude/skills/zmux
curl -fsSL https://raw.githubusercontent.com/smithersai/zmux/main/SKILL.md \
  -o ~/.claude/skills/zmux/SKILL.md
```

Both [`SKILL.md`](../SKILL.md) at the repository root and [`skills/zmux/SKILL.md`](../skills/zmux/SKILL.md) carry identical content and are verified in CI.

### Install the `zmux` binary

```sh
# One-line SHA-256 verified POSIX installer (~/.local/bin/zmux, zmuxd, zmux-connect)
curl -fsSL https://raw.githubusercontent.com/smithersai/zmux/main/scripts/install.sh | sh

# Or run the launcher via Bun or Node
bunx @smithers/zmux-cli doctor --json
```

The launcher uses `ZMUX_BIN` first. If that path is missing or not executable, it exits with status 1.
Without an override, it looks for a native `zmux` on `PATH`, then in the versioned cache.
Only a download triggers SHA-256 verification.

### Pure Skill agent workflow (CLI cookbook)

Session commands can start `zmuxd` on demand. Pass `--no-spawn` to disable this. The `doctor` and `shutdown` commands never start a daemon.

```sh
# 1. Verify environment and daemon health (never auto-spawns)
zmux doctor --json

# 2. Create a persistent shell pane with explicit dimensions
zmux new dev --command "/bin/sh" --cwd "$PWD" --rows 40 --cols 120 --json

# 3. Execute a command and get structured exit code, output, and duration
zmux run dev --timeout-ms 60000 --json -- zig build test

# 4. Inspect rendered VT screen state (plain, ansi, cells, or json)
zmux screen dev --format json

# 5. Drive an interactive TUI or REPL with text, keys, and zero-poll waits
zmux new repl --command "python3" --rows 30 --cols 100
zmux wait repl --pattern ">>> " --timeout-ms 5000 --json
zmux send repl "print(6 * 7)" --enter
zmux wait repl --pattern "42" --timeout-ms 5000 --json
zmux send repl --key C-d
zmux wait repl --exit --timeout-ms 5000 --json

# 6. Record a session to asciicast v2 (.cast) and stream live NDJSON events
zmux record dev start --out /tmp/dev.cast
zmux events --panes dev

# 7. Clean up
zmux record dev stop
zmux kill dev
zmux kill repl
```

## Part 2: Pure MCP setup and reference

`zmux mcp` embeds a zero-dependency stdio Model Context Protocol server directly in the native `zmux` binary (`src/cli/mcp.zig` and `src/cli/mcp_tools.zig`).

- **Transport:** newline-delimited JSON-RPC 2.0 over stdin/stdout (1 MiB max line).
- **Protocol versions:** `2024-11-05` (default) and `2025-03-26`.
- **Flags:** `zmux mcp [--socket PATH] [--no-spawn]`.
- **Auto-spawn:** automatically starts `zmuxd` on the first `tools/call` unless `--no-spawn` is set.
- **Zero-install support:** `@smithers/zmux-cli` forwards `mcp` and stdio directly to the selected native `zmux` binary, so `bunx @smithers/zmux-cli mcp` and `npx -y @smithers/zmux-cli mcp` work without a prior binary install.

### Client configurations

#### Claude Code

```sh
# With native binary installed
claude mcp add zmux -- zmux mcp

# Zero-install via bunx
claude mcp add zmux -- bunx @smithers/zmux-cli mcp
```

#### Codex

```sh
# With native binary installed
codex mcp add zmux -- zmux mcp

# Zero-install via bunx
codex mcp add zmux -- bunx @smithers/zmux-cli mcp
```

#### Cursor (`.cursor/mcp.json`)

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

Zero-install variant for Cursor:

```json
{
  "mcpServers": {
    "zmux": {
      "command": "bunx",
      "args": ["@smithers/zmux-cli", "mcp"]
    }
  }
}
```

#### Antigravity (`~/.gemini/antigravity/mcp_config.json`)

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

Zero-install variant for Antigravity:

```json
{
  "mcpServers": {
    "zmux": {
      "command": "bunx",
      "args": ["@smithers/zmux-cli", "mcp"]
    }
  }
}
```

### Complete MCP tool catalog (9 tools)

Every tool enforces `additionalProperties: false` and returns `{"content":[{"type":"text","text":"<JSON>"}],"isError":false}` on success. Daemon connection and RPC errors return `"isError": true`, while invalid tool names or schema mismatches return JSON-RPC `-32602`.

| Tool | Backing RPC | Arguments (`*` = required) | Return payload (`content[0].text` JSON) |
|------|-------------|----------------------------|-----------------------------------------|
| `zmux_list_sessions` | `session.list` | *(none)* | Array of pane/session records (`id`, `title`, `pid`, `state`, `cwd`, `shell`, `scrollbackBytes`, `exitStatus`, `exitCode`, `signal`, `generation`, `sessionId`, `sessionName`, `windowId`, `paneId`, `paneTitle`) |
| `zmux_create_session` | `session.create` | `name`, `command`, `cwd`, `rows` (`1..65535`), `cols` (`1..65535`) | Created session record (`id`, `title`, `pid`, `state`, `cwd`, `shell`, `scrollbackBytes`, `exitStatus`, `exitCode`, `signal`, `generation`, `sessionId`, `windowId`, `paneId`) |
| `zmux_send_input` | `session.send` | `target*`, `text*`, `enter` (default `false`) | `{"ok": true}` |
| `zmux_send_key` | `session.sendKey` | `target*`, `key*` (`C-a`..`C-z`, `Enter`/`Return`, `Tab`, `Backspace`, `Escape`/`Esc`, `Space`, `ArrowUp`/`Up`, `ArrowDown`/`Down`, `ArrowRight`/`Right`, `ArrowLeft`/`Left`, `Home`, `End`, `PageUp`, `PageDown`, `Insert`, `Delete`, `F1`..`F12`) | `{"ok": true}` |
| `zmux_read_screen` | `session.screen` (v0.4.0 fallback: `session.capture`) | `target*`, `scrollback` (`>= 0`, default `0`), `includeCells` (default `false`) | `ScreenSnapshot` (`paneId`, `generation`, `semanticStatus`, `rows`, `cols`, `cursor`, `altScreen`, `title`, `cwd`, `promptState`, `lastCommandExitCode`, `commandSeq`, `agentStatus`, `modes`, `text`, `lines`, optional `cells`) |
| `zmux_wait` | `pane.wait` | `target*`, plus >= 1 of: `pattern`, `exit`, `idleMs` (`>= 1`), `commandDone`, plus optional `timeoutMs` (`>= 1`, default `30000`) | `PaneWaitResult` (`matched`, `reason`: `pattern\|exit\|idle\|prompt\|status\|timeout`, `matchText`, `exitCode`, `signal`, `generation`, `offset`, `screenText`) |
| `zmux_exec` | `pane.exec` | `target*`, `command*`, `timeoutMs` (`>= 1`, default `30000`) | `PaneExecResult` (`paneId`, `exitCode`, `signal`, `output`, `outputBase64`, `timedOut`, `durationMs`) |
| `zmux_signal` | `pane.signal` | `target*`, `signal*` (`INT`, `TERM`, `KILL`, `HUP`, `STOP`, `CONT`, `WINCH`, `USR1`, `USR2`, optional `SIG` prefix) | `{"ok": true, "paneId": "...", "signal": "SIG..."}` |
| `zmux_terminate` | `session.terminate` | `target*` | `{"ok": true}` |

### Protocol smoke test (stdio handshake)

You can verify `zmux mcp` directly from a shell:

```sh
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | zmux mcp --no-spawn
```

## Part 3: Multi-turn TUI patterns and failure playbooks

### Driving full-screen TUIs safely

1. **Always separate shell exec from TUI control:** Use `zmux_exec` (or `zmux run`) only when a POSIX shell prompt owns the pane. `pane.exec` wraps commands in split-`printf` sentinels so PTY echo never causes false completion matches and captures up to 2 MiB of output.
2. **Use the wait-then-read loop for TUIs:** After sending text (`zmux_send_input`) or keys (`zmux_send_key`), call `zmux_wait` with an expected screen `pattern` or a short `idleMs` (200 to 500 ms), then call `zmux_read_screen` to inspect `text`, `lines`, `cursor`, `altScreen`, and `modes`.
3. **Request `includeCells: true` selectively:** Only enable `includeCells` when visual styling matters (for instance checking `inverse: true` or foreground color on a TUI menu highlight). Keeping `includeCells: false` saves context tokens.
4. **Watch `zmux_wait` `matched` and `reason`:** A wait timeout returns `isError: false` with `matched: false`, `reason: "timeout"`, and the current `screenText`. Inspect `screenText` to see if the program is prompting for confirmation, stuck in a pager, or still compiling.
5. **Escalate cleanly on hangs:** Send `zmux_send_key` with `C-c` or `zmux_signal` with `INT`, wait briefly (`idleMs: 300`), and escalate to `TERM` or `zmux_terminate` if the process ignores interrupts.

### Security, sockets, and diagnostics

- **Socket path precedence:** `--socket PATH` > `$ZMUX_SOCKET` > `$SMITHERS_SESSION_SOCKET` > `$XDG_RUNTIME_DIR/smithers-sessions.sock` > `$HOME/.smithers/sessions.sock` > `/tmp/zmux-<euid>/sessions.sock` (maximum 103 bytes on macOS, 107 bytes on Linux).
- **Peer authentication:** Both daemon and client verify matching effective UIDs via `SO_PEERCRED` (Linux) or `getpeereid(3)` (macOS). Managed socket directories require mode `0700` owned by your user and socket files bind with mode `0600`.
- **Instant diagnosis:** Run `zmux doctor --json` whenever connections fail. It checks `cliVersion`, `socketPath`, `socketPathOk`, `parentMode`, `parentOwnedBySelf`, `parentSecure`, `daemonBinaryFound`, `daemonReachable`, `daemonVersion`, `versionMatches`, and live pane/connection counters without spawning a daemon.
- **Human observation alongside an agent:** Humans can watch any agent pane live without interfering using `zmux attach <name> --readonly --replay vt`.

### Interpreting `daemonProbe`

Run `zmux doctor --json` to check the configured socket without starting a daemon. The probe allows 500 ms to connect and one second for `daemon.ping`. Use `daemonProbe` to decide what to do when `daemonReachable` is false.

| `daemonProbe` | What to check |
| --- | --- |
| `ok` | The ping was valid. Check `versionMatches` and the live counters. |
| `absent` | No listener answered at this path. Check `socketPath` before starting a daemon. |
| `rejected` | The daemon reached its connection limit. Close idle clients and retry. |
| `timeout` | The connect or ping deadline expired. Check load and retry before assuming the daemon stopped. |
| `invalid_path` | The probe skipped an invalid path. Check the length and remove any trailing slash. |
| `unverified` | Check the peer UID and managed directory owner and permissions. |
| `connect_error` | Check access to the socket and its parent directory. |
| `io_error` | The connection failed during the ping. Check the daemon logs. |
| `rpc_error` | The daemon returned an RPC error. Check the daemon logs and version. |
| `malformed` | The reply failed validation. Verify that the path belongs to a compatible zmux daemon. |

Only `ok` sets `daemonReachable` to true. Ignore zero counters for failed probes. On success, `rejectedConnections` counts past refusals, while `rejected` describes this probe. A v0.4.0 daemon can omit the newer counters, which then default to zero. When upgrading a script, keep checking `daemonReachable` if an older CLI omits `daemonProbe`.

If `droppedEvents` rises, check the daemon log. For lifecycle broadcasts, pane output and direct detach notices, the daemon counts a preparation failure once before delivery to registered listeners. A closing client can remain registered until it disconnects. It rate-limits `event_preparation_failed` warnings, so the counter can grow faster than the log. A `client_output_dropped` warning points to a slow reader.

## Related documentation

- Agent skill file: [`SKILL.md`](../SKILL.md) (mirrored at [`skills/zmux/SKILL.md`](../skills/zmux/SKILL.md))
- Repository overview and installation: [`README.md`](../README.md)
- Canonical OpenRPC 1.3.2 wire specification: [`protocol/openrpc.json`](../protocol/openrpc.json)
- TypeScript, Effect/VibeLang, and Python SDKs: [`sdk/ts/`](../sdk/ts/README.md), [`sdk/effect/`](../sdk/effect/README.md), [`sdk/python/`](../sdk/python/README.md)
