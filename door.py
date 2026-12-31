"""Host-side door into desk-bot.

Runs on the host, in the host user namespace. Listens on a Unix socket in the
shared folder and turns each connection into `podman exec -i desk-bot sh`.
The bot never calls podman itself.
"""

import os
import socket
import subprocess

WORK = os.environ.get("DESK_COMPUTER_WORK", os.path.join(os.path.expanduser("~"), "desk-bot"))
SOCK = os.environ.get("DESK_COMPUTER_SOCK", os.path.join(WORK, "exec.sock"))
CONTAINER = os.environ.get("DESK_COMPUTER_NAME", "desk-bot")
MAX_BYTES = 256 * 1024

if os.path.exists(SOCK):
    os.remove(SOCK)

server = socket.socket(socket.AF_UNIX)
server.bind(SOCK)
os.chmod(SOCK, 0o666)
server.listen(8)
server.settimeout(1)

while True:
    try:
        conn, _addr = server.accept()
    except socket.timeout:
        continue
    try:
        proc = subprocess.Popen(
            ["podman", "exec", "-i", CONTAINER, "sh"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        chunks = []
        total = 0
        while total < MAX_BYTES:
            block = conn.recv(65536)
            if not block:
                break
            chunks.append(block)
            total += len(block)
        out, _err = proc.communicate(b"".join(chunks), timeout=120)
        if len(out) > MAX_BYTES:
            out = out[:MAX_BYTES] + b"\n[truncated]\n"
        conn.sendall(out)
    except (OSError, subprocess.TimeoutExpired):
        try:
            proc.kill()
        except Exception:
            pass
    finally:
        conn.close()
