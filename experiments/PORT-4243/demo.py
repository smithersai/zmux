"""Three builds print 8 MB each while this script is busy. Which one failed?

    ZMUXD_BIN=... PYTHONPATH=<repo>/sdk/python python3 demo.py
"""

import tempfile
import time
from pathlib import Path

from zmux import ZmuxClient, ZmuxTimeoutError
from zmux_watch import Watch
from zmux_watch.engine import build

FILL = "yes 'cc -c some/long/path/to/a/source/file.c' | head -c 4000000"

with tempfile.TemporaryDirectory() as home:
    path = f"{home}/s"
    with ZmuxClient.connect(path, spawn_daemon=True) as client:
        for name, line in ("api", "ok"), ("web", r"\033[31merror\033[0m: undefined symbol"), ("docs", "ok"):
            client.create_session(name, command=f"stty -echo; read x; {FILL}; printf '{line}\\n'; {FILL}; exit")
        names = ["api", "web", "docs"]
        with Watch(names, ["error: "], socket_path=path, library=build(Path(home) / "engine.so")) as watch:
            panes = {name: client.attach(name) for name in names}
            for name in names:
                client.send(name, "", enter=True)
            time.sleep(2)  # the script is busy with something else

            print("AttachedPane.wait_for:")
            for name, pane in panes.items():
                try:
                    result = pane.wait_for(pattern="error", timeout=5)
                    print(f"  {name}: matched={result.matched} ({result.reason})")
                except ZmuxTimeoutError as exc:
                    print(f"  {name}: {exc}")
            print("Watch:")
            for name in names:
                verdict = watch.verdict(name, "error: ")
                where = f' at byte {verdict.match.offset}: "{verdict.match.line}"' if verdict.match else ""
                print(f"  {name}: {verdict.answer}{where} (read all {verdict.checked_to} bytes)")
        client.shutdown()
