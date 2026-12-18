#!/usr/bin/env python3
"""herdr-media-serve: stream media files (host or Docker container) over HTTP for the Herdr media panel.

Binds 127.0.0.1 only and needs ?t=<token> on every request. Reach it through an ssh -L tunnel.
Prints {"port": ..., "token": ..., "version": ...} as its first line. Exits after IDLE seconds without requests.

Usage: herdr-media-serve.py [port] [--idle SECONDS] [--root DIR]...
"""
import hmac, json, mimetypes, os, secrets, subprocess, sys, tarfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

VERSION = 2
CHUNK = 256 * 1024
MEDIA = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".png", ".jpg", ".jpeg", ".gif", ".webp",
         ".wav", ".mp3", ".m4a", ".flac", ".ogg"}
for ext, mime in ((".mkv", "video/x-matroska"), (".webm", "video/webm"), (".m4v", "video/mp4"),
                  (".webp", "image/webp"), (".m4a", "audio/mp4"), (".flac", "audio/flac"),
                  (".html", "text/html"), (".htm", "text/html"), (".js", "text/javascript"),
                  (".mjs", "text/javascript"), (".css", "text/css"), (".svg", "image/svg+xml"),
                  (".json", "application/json"), (".wasm", "application/wasm")):
    mimetypes.add_type(mime, ext)

args = sys.argv[1:]
PORT, IDLE, ROOTS, INFO = 0, 1800, [], None
i = 0
while i < len(args):
    a = args[i]
    if a == "--idle": IDLE = int(args[i + 1]); i += 2; continue
    if a == "--info": INFO = args[i + 1]; i += 2; continue
    if a == "--root": ROOTS.append(args[i + 1]); i += 2; continue
    PORT = int(a); i += 1
ROOTS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "roots")  # per server, one folder per line
if not ROOTS and os.path.isfile(ROOTS_FILE):
    with open(ROOTS_FILE) as f:
        ROOTS = [l.strip() for l in f if l.strip() and not l.lstrip().startswith("#")]
if not ROOTS:
    ROOTS = ["~", "/tmp"]
ROOTS = [os.path.realpath(os.path.expanduser(r)) for r in ROOTS]
TOKEN = secrets.token_hex(16)
last_request = time.time()


class Refused(Exception):
    def __init__(self, code, msg):
        super().__init__(msg); self.code = code


def host_path(path):
    """Resolve symlinks, then refuse anything outside the allowed roots."""
    real = os.path.realpath(os.path.expanduser(path))
    for root in ROOTS:
        if real == root or real.startswith(root.rstrip("/") + "/"):
            return real
    raise Refused(403, "outside allowed roots")


# ---------- docker ----------
_mounts = {}  # name -> (time, [(dest, source)])

def docker(*a, **kw):
    return subprocess.run(["docker", *a], capture_output=True, timeout=kw.get("timeout", 20))

def mounts(name):
    hit = _mounts.get(name)
    if hit and time.time() - hit[0] < 10:
        return hit[1]
    r = docker("inspect", "--format", "{{json .Mounts}}", name)
    if r.returncode != 0:
        raise Refused(404, "no such container")
    ms = [(m["Destination"].rstrip("/") or "/", m["Source"]) for m in json.loads(r.stdout or "[]") or []
          if m.get("Type") == "bind" and m.get("Source")]
    ms.sort(key=lambda m: -len(m[0]))  # longest prefix wins
    _mounts[name] = (time.time(), ms)
    return ms

def container_to_host(name, path):
    """Map a container path to its host file when it lies on a bind mount (no roots check: the container sees it)."""
    path = os.path.normpath(path)
    for dest, src in mounts(name):
        if path == dest or path.startswith(dest.rstrip("/") + "/"):
            return os.path.join(src, os.path.relpath(path, dest)) if path != dest else src
    return None

def container_stat(name, path):
    r = docker("exec", name, "stat", "-L", "-c", "%s %Y %F", path)
    if r.returncode != 0:
        raise Refused(404, (r.stderr or b"not found").decode(errors="replace").strip())
    size, mtime, kind = r.stdout.decode().strip().split(" ", 2)
    return {"size": int(size), "mtime": int(mtime), "dir": kind == "directory"}

def container_ls(name, path):
    r = docker("exec", name, "find", path, "-mindepth", "1", "-maxdepth", "1", "-printf", "%y\t%s\t%T@\t%f\n")
    if r.returncode != 0 and b"printf" in r.stderr + r.stdout:
        script = ('for f in "$0"/* "$0"/.[!.]*; do [ -e "$f" ] || continue; '
                  'if [ -d "$f" ]; then t=d; else t=f; fi; '
                  'printf "%s\\t%s\\t%s\\t%s\\n" $t "$(stat -L -c %s "$f")" "$(stat -L -c %Y "$f")" "${f##*/}"; done')
        r = docker("exec", name, "sh", "-c", script, path)
    if r.returncode != 0 and not r.stdout:
        raise Refused(404, (r.stderr or b"cannot list").decode(errors="replace").strip())
    out = []
    for line in r.stdout.decode(errors="replace").splitlines():
        parts = line.split("\t", 3)
        if len(parts) == 4:
            out.append({"name": parts[3], "dir": parts[0] == "d", "size": int(parts[1] or 0),
                        "mtime": int(float(parts[2] or 0))})
    return out


# ---------- host ----------
def host_stat(real):
    st = os.stat(real)
    return {"size": st.st_size, "mtime": int(st.st_mtime), "dir": os.path.isdir(real)}

def host_ls(real):
    out = []
    with os.scandir(real) as it:
        for e in it:
            try:
                st = e.stat()
                out.append({"name": e.name, "dir": e.is_dir(), "size": st.st_size, "mtime": int(st.st_mtime)})
            except OSError:
                pass
    return out


def parse_range(header, size):
    if not header or not header.startswith("bytes=") or "," in header:
        return None
    a, _, b = header[6:].strip().partition("-")
    if a == "":
        n = int(b); start, end = max(0, size - n), size - 1
    else:
        start = int(a); end = int(b) if b else size - 1
    end = min(end, size - 1)
    if start > end or start >= size:
        raise Refused(416, "bad range")
    return start, end


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "herdr-media/%d" % VERSION

    def log_message(self, *a):
        pass

    def do_HEAD(self):
        self.handle_req(head=True)

    def do_GET(self):
        self.handle_req(head=False)

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def handle_req(self, head):
        global last_request
        last_request = time.time()
        self.no_cache = False
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path.startswith(("/w/", "/wc/")):
            return self.web_page(u.path, head)
        try:
            if not hmac.compare_digest(q.get("t", ""), TOKEN):
                raise Refused(403, "bad token")
            route = u.path
            if route == "/health":
                return self.send_json({"ok": True, "version": VERSION, "roots": ROOTS})
            if route == "/ps":
                return self.send_json(self.ps())
            path, name = q.get("path", ""), q.get("name") or None
            if not path.startswith("/") and not path.startswith("~"):
                raise Refused(400, "path must be absolute")
            if route in ("/ls", "/stat"):
                return self.send_json(self.listing(route, name, path))
            if route == "/f":
                return self.stream_host(host_path(path), head, "host")
            if route == "/c":
                if not name:
                    raise Refused(400, "name required")
                mapped = container_to_host(name, path)
                if mapped and os.path.isfile(mapped):
                    return self.stream_host(mapped, head, "host")
                return self.stream_container(name, path, head)
            raise Refused(404, "unknown endpoint")
        except Refused as e:
            self.send_json({"error": str(e)}, e.code)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except FileNotFoundError:
            self.send_json({"error": "not found"}, 404)
        except Exception as e:  # keep serving
            try:
                self.send_json({"error": repr(e)}, 500)
            except Exception:
                pass

    def ps(self):
        r = docker("ps", "--format", "{{.Names}}\t{{.Image}}")
        out = []
        for line in r.stdout.decode().splitlines():
            n, _, img = line.partition("\t")
            try:
                ms = mounts(n)
            except Refused:
                ms = []
            out.append({"name": n, "image": img, "mounts": [{"dest": d, "source": s} for d, s in ms]})
        return out

    def listing(self, route, name, path):
        if name:
            mapped = container_to_host(name, path)
            if mapped and os.path.exists(mapped):
                return host_stat(mapped) if route == "/stat" else host_ls(mapped)
            return container_stat(name, path) if route == "/stat" else container_ls(name, path)
        real = host_path(path)
        return dict(host_stat(real), path=real) if route == "/stat" else host_ls(real)

    def web_page(self, raw, head):
        """Path-style URLs for web pages opened in a browser, so a page's relative links (css, js,
        images, other pages) resolve against its folder:
          /w/<token>/abs/path/page.html   (a leading ~ segment means the home folder)
          /wc/<token>/<container>/abs/path/page.html
        A folder serves its index.html."""
        try:
            parts = raw.split("/")  # ["", "w"|"wc", token, ...]
            if len(parts) < 4 or not hmac.compare_digest(parts[2], TOKEN):
                raise Refused(403, "bad token")
            self.no_cache = True
            if parts[1] == "wc":
                if len(parts) < 5 or not parts[3]:
                    raise Refused(400, "container name required")
                name, path = unquote(parts[3]), "/" + unquote("/".join(parts[4:]))
                mapped = container_to_host(name, path)  # no roots check, as /c: the container sees it
                if mapped and os.path.exists(mapped):
                    real = mapped
                    if os.path.isdir(real):
                        real = os.path.join(real, "index.html")
                    return self.stream_host(real, head, "host")
                if container_stat(name, path)["dir"]:
                    path = path.rstrip("/") + "/index.html"
                return self.stream_container(name, path, head)
            rest = unquote("/".join(parts[3:]))
            real = host_path(rest if rest == "~" or rest.startswith("~/") else "/" + rest)
            if os.path.isdir(real):
                real = os.path.join(real, "index.html")
            return self.stream_host(real, head, "host")
        except Refused as e:
            self.send_json({"error": str(e)}, e.code)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except FileNotFoundError:
            self.send_json({"error": "not found"}, 404)
        except Exception as e:  # keep serving
            try:
                self.send_json({"error": repr(e)}, 500)
            except Exception:
                pass

    def headers_for(self, size, mime, source, rng):
        if rng:
            self.send_response(206)
            self.send_header("Content-Range", "bytes %d-%d/%d" % (rng[0], rng[1], size))
            self.send_header("Content-Length", str(rng[1] - rng[0] + 1))
        else:
            self.send_response(200)
            self.send_header("Content-Length", str(size))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", mime)
        self.send_header("X-Source", source)
        if getattr(self, "no_cache", False):  # web pages: a browser refresh always shows the newest file
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()

    def stream_host(self, real, head, source):
        if not os.path.isfile(real):
            raise Refused(404, "not a file")
        size = os.path.getsize(real)
        rng = parse_range(self.headers.get("Range"), size)
        self.headers_for(size, mimetypes.guess_type(real)[0] or "application/octet-stream", source, rng)
        if head:
            return
        start, end = rng or (0, size - 1)
        left = end - start + 1
        with open(real, "rb") as f:
            f.seek(start)
            while left > 0:
                b = f.read(min(CHUNK, left))
                if not b:
                    break
                self.wfile.write(b)
                left -= len(b)

    def stream_container(self, name, path, head):
        st = container_stat(name, path)
        if st["dir"]:
            raise Refused(400, "is a directory")
        size = st["size"]
        rng = parse_range(self.headers.get("Range"), size)
        mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
        start, end = rng or (0, size - 1)
        p = subprocess.Popen(["docker", "exec", name, "tail", "-c", "+%d" % (start + 1), path],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        first = p.stdout.read(min(CHUNK, end - start + 1)) if size else b""
        if size and not first:
            p.wait()
            # no tail in this image: stream the whole file through `docker cp` (no seeking)
            return self.stream_docker_cp(name, path, size, mime, head)
        self.headers_for(size, mime, "container", rng)
        try:
            if head:
                return
            left = end - start + 1
            b = first
            while b and left > 0:
                b = b[:left]
                self.wfile.write(b)
                left -= len(b)
                if left > 0:
                    b = p.stdout.read(min(CHUNK, left))
        finally:
            p.kill()
            p.wait()

    def stream_docker_cp(self, name, path, size, mime, head):
        self.send_response(200)
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Type", mime)
        self.send_header("X-Source", "container-cp")
        self.end_headers()
        if head:
            return
        p = subprocess.Popen(["docker", "cp", "%s:%s" % (name, path), "-"], stdout=subprocess.PIPE)
        try:
            with tarfile.open(fileobj=p.stdout, mode="r|") as tar:
                for m in tar:
                    f = tar.extractfile(m)
                    if f:
                        while True:
                            b = f.read(CHUNK)
                            if not b:
                                break
                            self.wfile.write(b)
                        break
        finally:
            p.kill()
            p.wait()


def leave(*_):
    if INFO:
        try:
            with open(INFO) as f:
                if json.load(f).get("pid") == os.getpid():
                    os.unlink(INFO)
        except Exception:
            pass
    os._exit(0)


def idle_watch():
    while True:
        time.sleep(30)
        if time.time() - last_request > IDLE:
            leave()


if __name__ == "__main__":
    import signal
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    info = json.dumps({"port": srv.server_address[1], "token": TOKEN, "version": VERSION, "pid": os.getpid()})
    if INFO:
        fd = os.open(INFO + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.write(fd, info.encode()); os.close(fd)
        os.replace(INFO + ".tmp", INFO)
    print(info, flush=True)
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        signal.signal(sig, leave)
    threading.Thread(target=idle_watch, daemon=True).start()
    srv.serve_forever()
