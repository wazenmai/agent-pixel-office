// Server + ssh tunnel management for the media panel and its link handler.
// The server (herdr-media-serve.py) runs on the remote machine as a hidden hc terminal named
// `herdr-media`; the tunnel is a hidden local hc terminal `herdr-media-tunnel-<machine>`.
// Nothing here downloads media: players and ffmpeg read the stream URL directly.
import { exec, hc, appHome, readTextFile } from "herdr";

export const VIDEO = ["mp4", "mov", "mkv", "webm", "avi", "m4v"];
export const IMAGE = ["png", "jpg", "jpeg", "gif", "webp"];
export const AUDIO = ["wav", "mp3", "m4a", "flac", "ogg"];
export const HTML = ["html", "htm"];
export const kindOf = (name) => {
  const ext = String(name).split(".").pop().toLowerCase();
  return VIDEO.includes(ext) ? "video" : IMAGE.includes(ext) ? "image" : AUDIO.includes(ext) ? "audio" : HTML.includes(ext) ? "html" : null;
};

const inflight = globalThis[Symbol.for("herdr.media.inflight")] ??= new Map();
const slug = (m) => String(m).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 12);
export const tunnelName = (machine) => `herdr-media-tunnel-${slug(machine)}`;

export function hash(text) { // FNV-1a, 2 x 32 bit: a cache key, not security
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

const store = (machine) => `stream:${machine}`;
const load = (machine) => { try { return JSON.parse(localStorage.getItem(store(machine)) || "null"); } catch { return null; } };

export function streamUrl(s, path, container) {
  const p = encodeURIComponent(path);
  return container
    ? `http://127.0.0.1:${s.lport}/c?name=${encodeURIComponent(container)}&path=${p}&t=${s.token}`
    : `http://127.0.0.1:${s.lport}/f?path=${p}&t=${s.token}`;
}

// A web page for the browser: the path sits in the URL itself (not ?path=), so the page's
// relative links (css, js, images, other pages) load through the tunnel too.
export function pageUrl(s, path, container) {
  const p = String(path).replace(/^\/+/, "").split("/").map(x => x === "~" ? x : encodeURIComponent(x)).join("/");
  return container
    ? `http://127.0.0.1:${s.lport}/wc/${s.token}/${encodeURIComponent(container)}/${p}`
    : `http://127.0.0.1:${s.lport}/w/${s.token}/${p}`;
}

// GET a JSON endpoint through the tunnel. Rejects with the server's error message.
export async function api(s, route, query = {}, { timeout = 20 } = {}) {
  const q = Object.entries(query).filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).concat(`t=${s.token}`).join("&");
  const r = await exec("curl", ["-s", "-m", String(timeout), `http://127.0.0.1:${s.lport}${route}?${q}`], { timeout: (timeout + 5) * 1000 });
  let body = null;
  try { body = JSON.parse(r.stdout); } catch { /* fall through */ }
  if (r.code !== 0 || body === null) throw new Error(`stream server unreachable (curl ${r.code})`);
  if (body && !Array.isArray(body) && body.error) throw new Error(body.error);
  return body;
}

async function healthy(s, wait = false) {
  if (!s?.lport || !s?.token) return false;
  const args = ["-s", "-m", "2"];
  if (wait) args.push("--retry", "6", "--retry-all-errors", "--retry-delay", "1");
  const r = await exec("curl", [...args, `http://127.0.0.1:${s.lport}/health?t=${s.token}`], { timeout: 20000 }).catch(() => null);
  try { return JSON.parse(r?.stdout ?? "").ok === true; } catch { return false; }
}

const INSTALL = `
d="$HOME/.local/share/herdr-media"; mkdir -p "$d"; chmod 700 "$d"
if [ "$(cat "$d/VERSION" 2>/dev/null)" != "$2" ]; then
  printf '%s' "$1" > "$d/herdr-media-serve.py.new" && mv "$d/herdr-media-serve.py.new" "$d/herdr-media-serve.py"
  printf '%s' "$2" > "$d/VERSION"; echo NEW
fi
echo "HOME=$d"
pid=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' "$d/info.json" 2>/dev/null)
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "INFO=$(cat "$d/info.json")"; fi
`;
const WAIT_INFO = `for i in $(seq 1 60); do [ -s "$1" ] && { cat "$1"; exit 0; }; sleep 0.1; done; exit 1`;

// Install (if changed) and start (if not running) the server on `machine`. Returns {port, token}.
async function localScript() {
  const script = await readTextFile(`${appHome()}/mods/apo-media/herdr-media-serve.py`);
  if (!script) throw new Error("mods/apo-media/herdr-media-serve.py is missing");
  return { script, version: hash(script) };
}

async function server(machine, { script, version }) {
  const r = await exec("sh", ["-c", INSTALL, "herdr-media", script, version], { on: machine, timeout: 20000 });
  if (r.code !== 0) throw new Error(`install on ${machine} failed: ${r.stderr.trim()}`);
  const out = r.stdout, dir = out.match(/^HOME=(.*)$/m)?.[1];
  const fresh = /^NEW$/m.test(out), running = out.match(/^INFO=(.*)$/m)?.[1];
  if (running && !fresh) return JSON.parse(running);
  await hc(["kill", `${machine}/herdr-media`]).catch(() => null);
  await exec("rm", ["-f", `${dir}/info.json`], { on: machine }).catch(() => null);
  const started = await hc(["run", "--on", machine, "--bg", "--no-parent", "--no-notify", "--rm", "--name", "herdr-media", "--json",
    "--", "python3", `${dir}/herdr-media-serve.py`, "0", "--info", `${dir}/info.json`]);
  if (started.code !== 0) throw new Error(`cannot start the stream server: ${started.stderr || started.stdout}`);
  const info = await exec("sh", ["-c", WAIT_INFO, "wait", `${dir}/info.json`], { on: machine, timeout: 15000 });
  if (info.code !== 0) throw new Error("the stream server did not start (is python3 on PATH?)");
  return JSON.parse(info.stdout);
}

async function sshTarget(machine) {
  const r = await hc(["machine", "ls", "--json"]);
  const m = JSON.parse(r.stdout || "{}").machines?.find(m => m.name === machine);
  if (!m) throw new Error(`unknown machine ${machine}`);
  if (m.via) throw new Error(`${machine} is reached through a command, not ssh: no tunnel`);
  return m.target || m.host;
}

async function tunnel(machine, info) {
  const target = await sshTarget(machine), name = tunnelName(machine);
  for (let attempt = 0; attempt < 3; attempt++) {
    await hc(["kill", name]).catch(() => null);
    const lport = 20000 + Math.floor(Math.random() * 25000);
    await hc(["run", "--bg", "--no-parent", "--no-notify", "--rm", "--name", name, "--json", "--",
      "ssh", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
      "-N", "-L", `${lport}:127.0.0.1:${info.port}`, target]);
    const s = { machine, lport, port: info.port, token: info.token };
    if (await healthy(s, true)) return s;
  }
  throw new Error(`ssh tunnel to ${target} did not come up (try: ssh -o BatchMode=yes ${target})`);
}

// A working {machine, lport, port, token} for `machine`, starting or repairing server and tunnel.
export function ensureStream(machine) {
  if (!machine) return Promise.reject(new Error("this computer needs no stream"));
  if (inflight.has(machine)) return inflight.get(machine);
  const p = (async () => {
    const saved = load(machine), local = await localScript();
    if (saved?.version === local.version && await healthy(saved)) return saved;
    const info = await server(machine, local); // reinstalls and restarts when the script changed
    const s = { ...await tunnel(machine, info), version: local.version };
    localStorage.setItem(store(machine), JSON.stringify(s));
    return s;
  })().finally(() => inflight.delete(machine));
  inflight.set(machine, p);
  return p;
}

export async function stopStream(machine) {
  localStorage.removeItem(store(machine));
  await hc(["kill", tunnelName(machine)]).catch(() => null);
  await hc(["kill", `${machine}/herdr-media`]).catch(() => null);
}
