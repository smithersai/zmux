"""Shared helpers: drive the real zmuxd through its CLI and JSON-RPC socket."""

import base64
import json
import os
import select
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ZMUX_BIN = Path(os.environ["ZMUX_BIN"]).resolve()  # directory with the original zmux and zmuxd
KEEP = Path(os.environ["KEEP_BIN"]).resolve() / "zmux-keep"
ESCROW = Path(os.environ["KEEP_BIN"]).resolve() / "escrow-model"


def until(check, timeout=20.0, step=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(step)
    raise TimeoutError(getattr(check, "__name__", "condition"))


class Rpc:
    def __init__(self, path):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(60)
        self.sock.connect(str(path))
        self.file = self.sock.makefile("rb")
        self.next_id = 0
        self.events = []

    def call(self, method, **params):
        self.next_id += 1
        frame = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}
        self.sock.sendall(json.dumps(frame).encode() + b"\n")
        while True:
            line = self.file.readline()
            if not line:
                raise ConnectionError(method)
            reply = json.loads(line)
            if reply.get("id") != self.next_id:
                self.events.append(reply)
            elif "error" in reply:
                raise RuntimeError(reply["error"])
            else:
                return reply["result"]

    def event(self):
        return self.events.pop(0) if self.events else json.loads(self.file.readline())

    def close(self):
        self.file.close()
        self.sock.close()


class Daemon:
    """An original zmuxd on a private socket, plus a private keep directory."""

    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.socket = self.root / "z.sock"
        self.keep_dir = self.root / "k"
        self.env = {**os.environ, "ZMUX_SOCKET": str(self.socket), "TERM": "xterm-256color",
                    "PATH": f"{ZMUX_BIN}:{os.environ['PATH']}"}
        self.env.pop("XDG_RUNTIME_DIR", None)

    def zmux(self, *args, check=True, **env):
        r = subprocess.run([ZMUX_BIN / "zmux", *map(str, args)], env={**self.env, **env},
                           capture_output=True, text=True, timeout=120)
        if check and r.returncode:
            raise RuntimeError(f"zmux {args}: {r.stdout}{r.stderr}")
        return r

    def keep(self, *args, check=True, **env):
        r = subprocess.run([KEEP, "--dir", self.keep_dir, *map(str, args)], env={**self.env, **env},
                           capture_output=True, timeout=120)
        if check and r.returncode:
            raise RuntimeError(f"keep {args}: {r.stderr.decode()}")
        return r

    def pid(self):
        return int(Path(f"{self.socket}.pid").read_text())

    def rpc(self):
        return Rpc(self.socket)

    def new(self, name, command, kept=False, rows=24, cols=80, ring=None, **env):
        if kept:
            size = f"--ring {ring} " if ring else ""
            quoted = command.replace("'", "'\\''")
            command = f"exec '{KEEP}' --dir '{self.keep_dir}' run {size}{name} -- /bin/sh -c '{quoted}'"
        self.zmux("new", name, "--rows", rows, "--cols", cols, "--command", command, **env)

    def sessions(self):
        return json.loads(self.zmux("--json", "ls").stdout)["result"]

    def screen(self, name):
        reply = json.loads(self.zmux("--json", "screen", name).stdout)
        return reply["result"]

    def cells(self, name):
        rpc = self.rpc()
        try:
            return rpc.call("session.screen", paneId=self.pane(name), includeCells=True)
        finally:
            rpc.close()

    def pane(self, name):
        return next(s["paneId"] for s in self.sessions() if s["sessionName"] == name)

    def kept(self):
        rows = {}
        for line in self.keep("list").stdout.decode().splitlines():
            name, state, *fields = line.split("\t")
            rows[name] = {"state": state, **dict(f.split("=") for f in fields)}
        return rows

    def crash(self):
        pid = self.pid()
        fd = os.pidfd_open(pid)  # readable only once every thread is gone and the socket is closed
        os.kill(pid, signal.SIGKILL)
        assert select.select([fd], [], [], 20)[0], "daemon did not die"
        os.close(fd)
        until(lambda: all(v["state"] != "attached" for v in self.kept().values()))

    def restore(self):
        return self.keep("restore", "--zmux", ZMUX_BIN / "zmux").stdout.decode()

    def stop(self):
        self.zmux("shutdown", check=False)
        for name, row in self.kept().items():
            if row["state"] in ("attached", "detached"):
                self.keep("kill", name, 9, check=False)
        for name, row in self.kept().items():
            if row["state"] != "lost":
                self.keep("attach", name, check=False)  # collect the status so the holder exits


def alive(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except (FileNotFoundError, ProcessLookupError):
        return False


def b64(text):
    return base64.b64decode(text)


def log(*args):
    print(*args, file=sys.stderr, flush=True)
