#!/usr/bin/env python3
"""The guest agent of a desktop microVM (docs/security/desk-isolation.md, packages/desk/src/guest-protocol.ts).

In a Firecracker VM there is no `docker exec`: the desk host opens a virtio-vsock connection per exec, MCP session
or screen stream, and this agent (started by izdesk-init, as root inside the guest) answers it. It listens on vsock
port 5005 only; the VM's one network card reaches nothing but the egress proxy (nftables on the host).

Header line (JSON) then:
  config {env}    start the desktop (start.sh) as uid 65534 with that environment, answer when it is ready
  ready           {"ok":true,"ready":bool}
  ps              the processes (pid, uid, comm): the desk host's abnormal-process check
  vnc             raw bytes to 127.0.0.1:6080 (noVNC)
  mcp             raw bytes to `deskctl mcp` (uid 65534)
  exec {argv}     framed; only deskctl's file/home commands and desk-run (uid 65534)
  shell {cols,rows} framed, `desk-run --shell` on a pty (uid 65534)
Everything the agent starts runs as uid 65534 with no supplementary groups. Nothing here trusts the desk host's
input beyond what the protocol allows: an unknown op or command closes the connection.
"""
import fcntl
import json
import os
import pty
import select
import signal
import socket
import struct
import subprocess
import termios
import threading
import time

PORT = 5005
MAX_HEADER = 64 * 1024
MAX_FRAME = 1024 * 1024
STDIN, STDIN_EOF, RESIZE, OUTPUT, EXIT = 0, 1, 2, 16, 17
DESK_UID = 65534
DESKCTL_EXEC = {
    "home-snapshot", "home-restore", "home-size", "home-clean-apps",
    "recording", "cat-download", "status", "put-upload",
}
BASE_ENV = {
    "HOME": "/home/desk", "DISPLAY": ":99", "XAUTHORITY": "/tmp/run/xauth",
    "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8",
}
state = {"env": None, "proc": None}


def as_desk():
    os.setgroups([])
    os.setgid(DESK_UID)
    os.setuid(DESK_UID)
    os.chdir("/home/desk")


def exec_allowed(argv):
    if not isinstance(argv, list) or not argv or len(argv) > 8:
        return False
    if not all(isinstance(a, str) and len(a) <= 16384 and "\0" not in a for a in argv):
        return False
    if argv[0] == "deskctl":
        return len(argv) > 1 and argv[1] in DESKCTL_EXEC
    if argv[0] == "desk-run":
        return (len(argv) >= 7 and argv[1] == "--timeout" and argv[2].isdigit() and len(argv[2]) <= 3
                and argv[3] == "--cwd" and argv[5] == "--")
    return False


def desk_env():
    env = dict(BASE_ENV)
    env.update(state["env"] or {})
    return env


def read_header(conn):
    buf = b""
    while b"\n" not in buf:
        c = conn.recv(4096)
        if not c:
            return None, b""
        buf += c
        if len(buf) > MAX_HEADER:
            return None, b""
    line, rest = buf.split(b"\n", 1)
    return json.loads(line.decode("utf-8")), rest


def answer(conn, obj):
    conn.sendall((json.dumps(obj) + "\n").encode())


def frame(t, payload=b""):
    return struct.pack(">BI", t, len(payload)) + payload


class Frames:
    def __init__(self, first=b""):
        self.buf = first

    def feed(self, data):
        self.buf += data
        out = []
        while len(self.buf) >= 5:
            t, n = struct.unpack(">BI", self.buf[:5])
            if t not in (STDIN, STDIN_EOF, RESIZE) or n > MAX_FRAME:
                raise ValueError("bad frame")
            if len(self.buf) < 5 + n:
                break
            out.append((t, self.buf[5:5 + n]))
            self.buf = self.buf[5 + n:]
        return out


def pipe_raw(conn, rest, sock_or_proc):
    """Join the vsock stream to a TCP socket or a process's stdin/stdout, both ways, until either side ends."""
    if isinstance(sock_or_proc, socket.socket):
        other_r, other_w = sock_or_proc.fileno(), sock_or_proc.fileno()
    else:
        other_r, other_w = sock_or_proc.stdout.fileno(), sock_or_proc.stdin.fileno()
    if rest:
        os.write(other_w, rest)
    fds = [conn.fileno(), other_r]
    try:
        while True:
            r, _, _ = select.select(fds, [], [], 3600)
            if not r:
                break
            if conn.fileno() in r:
                d = conn.recv(65536)
                if not d:
                    break
                os.write(other_w, d)
            if other_r in r:
                d = os.read(other_r, 65536)
                if not d:
                    break
                conn.sendall(d)
    except OSError:
        pass


def run_exec(conn, rest, argv):
    p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         preexec_fn=as_desk, env=desk_env(), close_fds=True)
    frames = Frames(rest)
    stdin_open = True

    def feed(items):
        nonlocal stdin_open
        for t, payload in items:
            if t == STDIN and stdin_open:
                try:
                    p.stdin.write(payload)
                    p.stdin.flush()
                except BrokenPipeError:
                    stdin_open = False
            elif t == STDIN_EOF and stdin_open:
                p.stdin.close()
                stdin_open = False

    def reader():
        try:
            feed(frames.feed(b""))
            while stdin_open:
                d = conn.recv(65536)
                if not d:
                    break
                feed(frames.feed(d))
        except (OSError, ValueError):
            p.kill()
        if stdin_open:
            try:
                p.stdin.close()
            except OSError:
                pass

    threading.Thread(target=reader, daemon=True).start()
    while True:
        d = p.stdout.read1(MAX_FRAME) if hasattr(p.stdout, "read1") else p.stdout.read(65536)
        if not d:
            break
        conn.sendall(frame(OUTPUT, d))
    code = p.wait()
    conn.sendall(frame(EXIT, struct.pack(">i", code if code >= 0 else 128 - code)))


def run_shell(conn, rest, cols, rows):
    pid, fd = pty.fork()
    if pid == 0:
        try:
            as_desk()
            os.execvpe("desk-run", ["desk-run", "--shell"], desk_env())
        finally:
            os._exit(127)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    frames = Frames(rest)
    try:
        while True:
            r, _, _ = select.select([conn.fileno(), fd], [], [], 3600)
            if not r:
                break
            if conn.fileno() in r:
                d = conn.recv(65536)
                if not d:
                    break
                for t, payload in frames.feed(d):
                    if t == STDIN:
                        os.write(fd, payload)
                    elif t == RESIZE:
                        s = json.loads(payload.decode())
                        c, rr = int(s["cols"]), int(s["rows"])
                        if 10 <= c <= 500 and 3 <= rr <= 200:
                            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rr, c, 0, 0))
            if fd in r:
                try:
                    d = os.read(fd, 65536)
                except OSError:
                    d = b""
                if not d:
                    break
                conn.sendall(frame(OUTPUT, d))
    except (OSError, ValueError):
        pass
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    _, status = os.waitpid(pid, 0)
    try:
        conn.sendall(frame(EXIT, struct.pack(">i", os.waitstatus_to_exitcode(status))))
    except OSError:
        pass


def start_desktop(env):
    clean = {k: str(v) for k, v in (env or {}).items()
             if isinstance(k, str) and k.startswith("DESK_") and len(str(v)) < 65536}
    state["env"] = clean
    if state["proc"] is None:
        state["proc"] = subprocess.Popen(["/bin/bash", "/opt/desk/start.sh"], preexec_fn=as_desk,
                                         env=desk_env(), stdin=subprocess.DEVNULL,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(600):
        if os.path.exists("/tmp/run/ready"):
            return True
        if state["proc"].poll() is not None:
            return False
        time.sleep(0.1)
    return False


def processes():
    out = []
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/status") as f:
                st = dict(line.split(":", 1) for line in f if ":" in line)
            out.append({"pid": int(d), "ppid": int(st["PPid"]), "uid": int(st["Uid"].split()[0]),
                        "comm": st["Name"].strip()})
        except (OSError, KeyError, ValueError):
            continue
    return out[:2000]


def probe_tcp(target):
    host, _, port = target.rpartition(":")
    try:
        s = socket.create_connection((host.strip("[]"), int(port)), timeout=2)
        s.close()
        return "open"
    except OSError as e:
        return f"blocked ({e.__class__.__name__})"


def probe_proxy(proxy, target):
    host, _, port = proxy.rpartition(":")
    try:
        s = socket.create_connection((host, int(port)), timeout=5)
        s.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n".encode())
        line = s.recv(200).split(b"\r\n", 1)[0].decode("latin1")
        s.close()
        return line
    except OSError as e:
        return f"error ({e.__class__.__name__})"


def selftest(h):
    """Fixed escape probes, run as root in the guest (an attacker who got root here has exactly this reach). The
    desk host's escape test (infra/desk-host/escape-test.sh) reads the answers; nothing else is run."""
    tcp = [t for t in h.get("tcp", []) if isinstance(t, str)][:64]
    via = [t for t in h.get("via_proxy", []) if isinstance(t, str)][:32]
    out = {"uid": os.getuid(), "tcp": {t: probe_tcp(t) for t in tcp}}
    proxy = h.get("proxy")
    if isinstance(proxy, str):
        out["proxy"] = {t: probe_proxy(proxy, t) for t in via}
    try:
        v = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        v.settimeout(2)
        v.connect((2, 1024))
        out["vsock_to_host"] = "open"
    except OSError as e:
        out["vsock_to_host"] = f"blocked ({e.__class__.__name__})"
    out["dev_kvm"] = os.path.exists("/dev/kvm")
    out["docker_sock"] = os.path.exists("/var/run/docker.sock") or os.path.exists("/run/docker.sock")
    with open("/proc/version") as f:
        out["kernel"] = f.read().strip()[:120]
    return out


def handle(conn):
    try:
        h, rest = read_header(conn)
        if not isinstance(h, dict):
            return
        op = h.get("op")
        if op == "config":
            answer(conn, {"ok": start_desktop(h.get("env"))})
        elif op == "ready":
            answer(conn, {"ok": True, "ready": os.path.exists("/tmp/run/ready")})
        elif op == "selftest":
            answer(conn, {"ok": True, **selftest(h)})
        elif op == "ps":
            answer(conn, {"ok": True, "procs": processes(), "agent": os.getpid()})
        elif op == "vnc":
            s = socket.create_connection(("127.0.0.1", 6080), timeout=10)
            s.settimeout(None)
            pipe_raw(conn, rest, s)
            s.close()
        elif op == "mcp":
            p = subprocess.Popen(["deskctl", "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, preexec_fn=as_desk, env=desk_env(), bufsize=0)
            pipe_raw(conn, rest, p)
            p.kill()
            p.wait()
        elif op == "exec" and exec_allowed(h.get("argv")):
            run_exec(conn, rest, h["argv"])
        elif op == "shell":
            run_shell(conn, rest, max(10, min(500, int(h.get("cols", 100)))), max(3, min(200, int(h.get("rows", 30)))))
    except Exception:  # noqa: BLE001 - one bad connection never stops the agent
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main():
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.bind((socket.VMADDR_CID_ANY, PORT))
    srv.listen(64)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
