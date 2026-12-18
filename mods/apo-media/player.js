// The media player: one mpv on this PC, driven through player-bridge.py (mpv's Windows IPC is a
// named pipe; the bridge exposes it on 127.0.0.1 as JSON lines). The bridge runs as hidden hc
// terminal `herdr-media-player`; killing it closes mpv, closing mpv's window ends it.
import net from "net";
import { hc, appHome } from "herdr";

export const PLAYER_NAME = "herdr-media-player";
export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const KEY = "player:conn";

function utf8(bytes) {
  let s = "", i = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    let c = b;
    if (b >= 0xf0) c = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (b >= 0xe0) c = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (b >= 0xc0) c = ((b & 31) << 6) | (bytes[i++] & 63);
    s += String.fromCodePoint(c);
  }
  return s;
}

// Yields each JSON message the bridge sends; ends when the player closes.
export async function* messages(sock) {
  let pending = [];
  for (;;) {
    const chunk = await sock.read().catch(() => null);
    if (!chunk) return;
    for (const b of chunk) {
      if (b !== 10) { pending.push(b); continue; }
      const line = utf8(pending); pending = [];
      try { yield JSON.parse(line); } catch { /* partial or junk */ }
    }
  }
}

async function attach(c) {
  try {
    const s = await net.connect("127.0.0.1", c.port);
    await s.write(c.token + "\n");
    return s;
  } catch { return null; }
}

// A socket to the running player, starting mpv (idle, window open) if needed.
export async function connectPlayer({ start = true } = {}) {
  let c = null;
  try { c = JSON.parse(localStorage.getItem(KEY) || "null"); } catch { }
  if (c) { const s = await attach(c); if (s) return s; }
  if (!start) return null;
  c = { port: 20000 + Math.floor(Math.random() * 25000), token: Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) };
  await hc(["kill", PLAYER_NAME]).catch(() => null);
  await hc(["rm", PLAYER_NAME]).catch(() => null);
  const r = await hc(["run", "--bg", "--no-parent", "--no-notify", "--name", PLAYER_NAME, "--json", "--",
    "python", `${appHome()}/mods/apo-media/player-bridge.py`, String(c.port), c.token]);
  if (r.code !== 0) throw new Error(r.stderr || r.stdout || "cannot start the player");
  for (let i = 0; i < 80; i++) { // ~ up to 8 s; each hc call doubles as the wait
    const s = await attach(c);
    if (s) { localStorage.setItem(KEY, JSON.stringify(c)); return s; }
    const t = await hc(["get", PLAYER_NAME, "--json"]).catch(() => null);
    const info = (() => { try { return JSON.parse(t?.stdout ?? ""); } catch { return null; } })();
    if (info && info.state !== "live") {
      const out = await hc(["read", PLAYER_NAME]).catch(() => null);
      throw new Error(`player exited: ${(out?.stdout ?? "").trim().split("\n").pop() || "see hc read " + PLAYER_NAME}`);
    }
  }
  throw new Error("the player did not start");
}

export async function send(sock, ...command) {
  await sock.write(JSON.stringify({ command }) + "\n");
}

// Open a file or stream URL. Starts mpv if it isn't running; replaces whatever is playing.
export async function openInPlayer(url, { start = 0, pause = false, speed = 1 } = {}) {
  const sock = await connectPlayer();
  const opts = [`pause=${pause ? "yes" : "no"}`, `speed=${speed}`];
  if (start > 0) opts.push(`start=${start.toFixed(3)}`);
  await send(sock, "loadfile", url, "replace", -1, opts.join(","));
  return sock;
}

export async function quitPlayer() {
  const s = await connectPlayer({ start: false });
  if (s) { await send(s, "quit").catch(() => null); s.close(); }
  await hc(["kill", PLAYER_NAME]).catch(() => null);
}
