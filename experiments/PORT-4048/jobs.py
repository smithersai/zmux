"""Deterministic pane workloads. Usage: jobs.py count|tui|flood|tick ARGS"""

import os
import sys
import time


def count(lines, delay, code):
    """Numbered lines, then a chosen exit code. Any lost or repeated byte is visible."""
    for i in range(int(lines)):
        os.write(1, b"line %08d %s\n" % (i, b"x" * (i % 60)))
        if float(delay):
            time.sleep(float(delay))
    sys.exit(int(code))


def tui_bytes(frames, alt, rows=24, cols=80):
    """A full-screen redraw workload: truecolor, wide text, scroll regions, titles, modes."""
    out = [b"\x1b[31mprimary\x1b[0m\r\n"]
    if alt:
        out.append(b"\x1b[?1049h\x1b[?2004h\x1b[?1h")
    for f in range(frames):
        out.append(b"\x1b]2;frame %d\x07\x1b[H" % f)
        for r in range(rows - 2):
            color = (f * 7 + r * 11) % 256
            text = ("\u754c\u9762 row %d frame %d" % (r, f)).encode()
            out.append(b"\x1b[%d;1H\x1b[2K\x1b[38;2;%d;80;%dm%s\x1b[0m" % (r + 1, color, 255 - color, text))
        out.append(b"\x1b[3;%dr\x1b[3;1H\x1bM\x1b[r" % (rows - 4))
        out.append(b"\x1b[%d;5H\x1b[7mstatus %d\x1b[0m" % (rows, f))
    out.append(b"\x1b[%d;%dH\x1b[1;4;35m" % (rows // 2, cols // 3))
    return b"".join(out)


def tui(frames, alt):
    os.system("stty raw -echo")
    data = tui_bytes(int(frames), int(alt))
    while data:
        data = data[os.write(1, data):]
    time.sleep(3600)


def flood(megabytes):
    block = b"".join(b"%07d the quick brown fox jumps over the lazy dog 0123456789 abcdefg\n" % i for i in range(1000))
    for _ in range(int(float(megabytes) * 1e6 / len(block))):
        view = memoryview(block)
        while view:
            view = view[os.write(1, view):]


def tick(path, seconds, width):
    """Real work with terminal output: append a timestamp to a file for each printed line."""
    with open(path, "ab", buffering=0) as f:
        end = time.monotonic() + float(seconds)
        while time.monotonic() < end:
            os.write(1, b"." * int(width) + b"\n")
            f.write(b"%.4f\n" % time.monotonic())
            time.sleep(0.002)


if __name__ == "__main__":
    globals()[sys.argv[1]](*sys.argv[2:])
