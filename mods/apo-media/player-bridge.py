"""herdr media player bridge (Windows): runs one mpv and lets the Herdr media panel drive it.

mpv's IPC on Windows is a named pipe, which Herdr mods cannot open; this bridge exposes it on
127.0.0.1:<port> as JSON lines. A client sends "<token>\n" first, then {"command": [...]} lines.
The bridge pushes {"state": {...}} whenever playback state changes (polled every 200 ms) and
{"error": "..."} when a command fails. mpv is tied to this process with a kill-on-close job
object, so ending the bridge closes the player; closing mpv's window ends the bridge.

Usage: python player-bridge.py <port> <token>
"""
import ctypes, json, os, select, shutil, socket, subprocess, sys, threading, time

PORT, TOKEN = int(sys.argv[1]), sys.argv[2]
PIPE = r"\\.\pipe\herdr-media-mpv-%d" % os.getpid()
PROPS = ["path", "media-title", "time-pos", "duration", "pause", "speed", "estimated-frame-number",
         "container-fps", "eof-reached", "idle-active", "vid", "aid"]


def find_mpv():
    for p in (os.environ.get("HERDR_MEDIA_MPV"), shutil.which("mpv"),
              r"C:\Program Files\MPV Player\mpv.exe", r"C:\Program Files\mpv\mpv.exe",
              os.path.expandvars(r"%LOCALAPPDATA%\Programs\mpv\mpv.exe")):
        if p and os.path.isfile(p):
            return p
    sys.exit("mpv not found: install it or set HERDR_MEDIA_MPV")


def kill_with_me(proc):
    """Put mpv in a job object that is killed when this process's handle closes."""
    k = ctypes.windll.kernel32
    job = k.CreateJobObjectW(None, None)

    class LIMIT(ctypes.Structure):
        _fields_ = [("a", ctypes.c_int64), ("b", ctypes.c_int64), ("flags", ctypes.c_uint32),
                    ("c", ctypes.c_size_t), ("d", ctypes.c_size_t), ("e", ctypes.c_uint32),
                    ("f", ctypes.c_size_t), ("g", ctypes.c_uint32), ("h", ctypes.c_uint32)]

    class EXT(ctypes.Structure):
        _fields_ = [("basic", LIMIT), ("io", ctypes.c_uint64 * 6), ("p1", ctypes.c_size_t),
                    ("p2", ctypes.c_size_t), ("p3", ctypes.c_size_t), ("p4", ctypes.c_size_t)]

    info = EXT()
    info.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
    h = k.OpenProcess(0x1F0FFF, False, proc.pid)
    k.AssignProcessToJobObject(job, h)
    return job  # keep a reference: the handle must live as long as we do


mpv = subprocess.Popen([find_mpv(), "--idle=yes", "--force-window=yes", "--keep-open=yes",
                        "--hr-seek=yes", "--osd-level=1", "--osd-fractions=yes", "--autofit-larger=80%x80%",
                        "--image-display-duration=inf", "--title=${media-title} - herdr media",
                        "--input-ipc-server=" + PIPE])
_job = kill_with_me(mpv)

pipe = None
for _ in range(200):
    try:
        pipe = open(PIPE, "r+b", buffering=0)
        break
    except OSError:
        if mpv.poll() is not None:
            sys.exit("mpv exited")
        time.sleep(0.05)
if pipe is None:
    mpv.kill(); sys.exit("mpv IPC pipe did not appear")

lock, buf, rid = threading.Lock(), b"", 0
clients, clients_lock = [], threading.Lock()


def request(cmd):
    """Send one mpv command and wait for its reply (events in between are dropped)."""
    global buf, rid
    with lock:
        rid += 1
        pipe.write((json.dumps({"command": cmd, "request_id": rid}) + "\n").encode())
        while True:
            while b"\n" not in buf:
                chunk = pipe.read(65536)
                if not chunk:
                    raise EOFError
                buf += chunk
            line, buf = buf.split(b"\n", 1)
            msg = json.loads(line)
            if msg.get("request_id") == rid:
                return msg


def broadcast(obj):
    # Never block on a client: one that stopped reading (a panel left behind by a mod reload)
    # used to fill its socket buffer and hang sendall while holding clients_lock, freezing the bridge.
    data = (json.dumps(obj) + "\n").encode()
    with clients_lock:
        targets = list(clients)
    for c in targets:
        try:
            # A timeout on the socket would also hit serve()'s reads, so check writability instead.
            if not select.select([], [c], [], 0.5)[1]:
                raise OSError("client not reading")
            c.sendall(data)
        except (OSError, ValueError):
            with clients_lock:
                if c in clients:
                    clients.remove(c)
            try:
                c.close()
            except OSError:
                pass


def state():
    out = {}
    for p in PROPS:
        r = request(["get_property", p])
        out[p] = r.get("data") if r.get("error") == "success" else None
    return out


def serve(conn):
    f = conn.makefile("rb")
    if f.readline().strip().decode(errors="replace") != TOKEN:
        conn.close(); return
    try:
        conn.sendall((json.dumps({"state": last}) + "\n").encode())
        with clients_lock:
            clients.append(conn)
        for line in f:
            try:
                cmd = json.loads(line)["command"]
                r = request(cmd)
                if r.get("error") != "success":
                    conn.sendall((json.dumps({"error": "%s: %s" % (cmd[0], r.get("error"))}) + "\n").encode())
            except (ValueError, KeyError):
                pass
    except (OSError, EOFError):
        pass
    finally:
        with clients_lock:
            if conn in clients:
                clients.remove(conn)
        conn.close()


def accept(srv):
    while True:
        c, _ = srv.accept()
        threading.Thread(target=serve, args=(c,), daemon=True).start()


def watch_mpv():
    # Exit as soon as mpv is gone, even if the poll loop is stuck, so the panel starts a fresh player.
    mpv.wait()
    try:
        broadcast({"closed": True})
    finally:
        os._exit(0)


threading.Thread(target=watch_mpv, daemon=True).start()

last = {}
srv = socket.socket()
srv.bind(("127.0.0.1", PORT))
srv.listen(8)
threading.Thread(target=accept, args=(srv,), daemon=True).start()
print("READY", flush=True)
try:
    while mpv.poll() is None:
        s = state()
        if s != last:
            last = s
            broadcast({"state": s})
        time.sleep(0.2)
except (OSError, EOFError):
    pass
broadcast({"closed": True})
os._exit(0)
