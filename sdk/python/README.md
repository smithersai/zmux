# zmux Python SDK

Official zero-dependency Python 3.10+ SDK for the [zmux](https://github.com/smithersai/zmux) PTY session multiplexer daemon (`zmuxd`).

## Features

- Zero runtime dependencies (Python standard library only)
- Full PEP 561 type annotations (`py.typed`)
- Exact socket path resolution parity with `src/socket_path.zig` and `sun_path` byte-length checks
- Both synchronous (`ZmuxClient`) and `asyncio` (`AsyncZmuxClient`) clients over `AF_UNIX`
- Auto-spawn support for `zmuxd` with retry backoff and same-UID peer authentication
- Bounded 16 MiB NDJSON framing with request ID correlation and clean notification queuing
- Typed RPCs and notifications for sessions, windows and panes, including server-side waits and command execution
- High-level `AttachedPane` and `AsyncAttachedPane` helpers with scrollback replay and offset deduplication, pattern or exit or idle waiting, and reconnect support

## Installation

On macOS or Linux, run these commands from the repository root in a Python 3.10+ virtual environment. The Python package does not include the native daemon.

```sh
python3 -m pip install ./sdk/python
python3 - <<'PYTHON'
import zmux
print(zmux.__version__)
PYTHON
```

The printed SDK version should match `[project].version` in `sdk/python/pyproject.toml`. To import from source without installing, run `export PYTHONPATH="$PWD/sdk/python"` from the repository root.

The quickstarts use `spawn_daemon=True` to start `zmuxd` if the client cannot connect. Put the daemon on `PATH` or build it locally with Zig 0.17.1 and point the SDK at it.

```sh
zig build
export ZMUXD_BIN="$PWD/zig-out/bin/zmuxd"
```

## Synchronous quickstart

```python
from zmux import ZmuxClient

with ZmuxClient.connect(spawn_daemon=True) as client:
    info = client.ping()
    print(f"Connected to zmuxd {info.version} (pid {info.pid})")

    created = client.create_session(
        "work",
        command="/bin/sh",
        rows=30,
        cols=100,
    )

    try:
        with client.attach(created.pane_id) as pane:
            pane.send("printf 'READY_FROM_%s\\n' ZMUX", enter=True)
            match = pane.wait_for(pattern="READY_FROM_ZMUX", timeout=5.0)
            print("Matched:", match.match)
    finally:
        client.terminate_session(created.session_id)
```

Expect the daemon version and PID, then `Matched: READY_FROM_ZMUX`. The shell assembles the marker so the terminal echo of the command cannot satisfy the wait.

## Asyncio quickstart

```python
import asyncio
from zmux import AsyncZmuxClient


async def main() -> None:
    async with await AsyncZmuxClient.connect(spawn_daemon=True) as client:
        created = await client.create_session("async-demo", command="/bin/sh")
        try:
            async with await client.attach(created.pane_id) as pane:
                await pane.send("printf 'HELLO_%s\\n' ASYNC", enter=True)
                result = await pane.wait_for(pattern="HELLO_ASYNC", timeout=5.0)
                print("Matched:", result.match)
        finally:
            await client.terminate_session(created.session_id)


asyncio.run(main())
```

The async example prints `Matched: HELLO_ASYNC`. Both examples detach from the pane and terminate the session, even if the wait times out.

## Choosing a timeout

`pane.wait_for(pattern="READY", timeout=5.0)` waits locally on the attached stream for up to five **seconds**. If the deadline expires, it raises `ZmuxTimeoutError`. A pane that exits first can return `matched=False`.

If a wait times out, you can read the unmatched output or wait for another pattern. Cancelling an async wait also preserves the output.

Use `client.send(pane_id, data=b"ls", enter=True)` to send raw bytes followed by a carriage return.

For a server-side wait or command, use `client.wait_pane(pane_id, exit=True)` or `client.exec_pane(pane_id, "pwd")`. Both clients accept `timeout_ms` in **milliseconds**. The daemon defaults to 30 seconds. The SDK gives the daemon five extra seconds to reply and keeps at least the configured client timeout.

| `timeout_ms` | Daemon limit | RPC limit with a 10-second client timeout |
| --- | --- | --- |
| `1_000` | 1 second | 10 seconds |
| Omitted | 30 seconds | 35 seconds |
| `60_000` | 60 seconds | 65 seconds |

## Streaming pane output

Inside an async function with a connected client and a pane ID, `pane.output()` yields byte chunks and suppresses duplicate replay data.

```python
async with await client.attach(pane_id) as pane:
    async for chunk in pane.output():
        print(chunk.decode("utf-8", errors="replace"), end="", flush=True)
```

If several panes share a closed connection, reconnecting one pane reopens the client. Other panes return any buffered output and then report end of stream until you call `reconnect()` on each of them.

If a listener registered with `client.on_notification()` raises an exception, the synchronous client logs the traceback through `zmux.client` and continues delivering notifications and replies. Interrupts still propagate.

## Socket path resolution

`resolve_socket_path` follows the exact precedence implemented in `src/socket_path.zig`:

1. Explicit `socket_path` override
2. `$ZMUX_SOCKET`
3. `$SMITHERS_SESSION_SOCKET`
4. `$XDG_RUNTIME_DIR/smithers-sessions.sock`
5. `$HOME/.smithers/sessions.sock`
6. `/tmp/zmux-<euid>/sessions.sock`

Relative paths are resolved against the current working directory. Paths are validated for NUL bytes, trailing slashes, and the kernel `sockaddr_un.sun_path` limit (103 bytes on macOS and 107 bytes on Linux).

## Error handling

All SDK exceptions inherit from `ZmuxError`:

- `ZmuxRpcError(code, kind, message)` for JSON-RPC error responses from `zmuxd`
- `ZmuxConnectionError` for socket connection failures, unexpected disconnects, peer UID mismatches, and daemon spawn errors
- `ZmuxTimeoutError` for connect, RPC, read, and `wait_for` timeouts
- `ZmuxProtocolError` for malformed JSON frames or frames exceeding the 16 MiB cap
- `ZmuxSocketPathError` for invalid or over-long socket paths

Exceptions raised by async client notification callbacks go to the event loop's exception handler. The connection stays open.

## Running tests

From the repository root, build the CLI and daemon before running the unit and integration tests.

```sh
zig build
PYTHONPATH=sdk/python python3 -m unittest discover -s sdk/python/tests -v
```
