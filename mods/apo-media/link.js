// Ctrl-click a media path printed in a remote terminal: open it in the mpv player (host file first,
// then the container the terminal runs `docker exec` in, then any running container that has it).
// HTML pages open in the system browser through the same tunnel. Local paths pass, so Windows opens them as usual.
import { terminals, notify, exec } from "herdr";
import { ensureStream, streamUrl, pageUrl, api, kindOf } from "./stream.js";
import { openInPlayer } from "./player.js";

function remotePath(link, cwd) {
  let p = String(link.raw ?? "");
  if (p.startsWith("file://")) p = decodeURIComponent(p.replace(/^file:\/\/[^/]*/, ""));
  p = p.replace(/(:\d+){1,2}$/, "").replace(/^['"]|['"]$/g, "");
  if (!p.startsWith("/") && !p.startsWith("~") && cwd) p = `${cwd.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}`;
  return p;
}

function execContainer(address) { // `docker exec [opts] <name> …` in the terminal's argv or foreground
  const t = terminals().find(t => t.address === address);
  for (const argv of [t?.foreground?.argv, t?.argv]) {
    if (!Array.isArray(argv)) continue;
    const i = argv.findIndex((a, k) => /(^|\/)docker$/.test(a) && argv[k + 1] === "exec");
    if (i < 0) continue;
    for (let k = i + 2; k < argv.length; k++) {
      const a = argv[k];
      if (/^-(e|u|w|-env|-user|-workdir)$/.test(a)) { k++; continue; }
      if (!a.startsWith("-")) return a;
    }
  }
  return null;
}

export async function handleLink({ link, source }) {
  const machine = source?.machine;
  if (!machine) return "pass";
  const path = remotePath(link, source.cwd), kind = kindOf(path);
  if (!kind) return "pass";
  try {
    const s = await ensureStream(machine);
    let container = null;
    const found = await api(s, "/stat", { path }).then(() => true, () => false);
    if (!found) {
      const first = execContainer(source.terminal);
      const names = [first, ...(await api(s, "/ps")).map(c => c.name).filter(n => n !== first)].filter(Boolean);
      for (const n of names) {
        if (await api(s, "/stat", { path, name: n }).then(() => true, () => false)) { container = n; break; }
      }
      if (!container) throw new Error(`${path} not found on ${machine} or in its containers`);
    }
    if (kind === "html") {
      const r = await exec("powershell", ["-NoProfile", "-Command", "Start-Process -ErrorAction Stop -FilePath '" + pageUrl(s, path, container).replace(/['‘’‚‛]/g, "$&$&") + "'"]); // -Command ignores extra args: inline it
      if (r.code !== 0) throw new Error(r.stderr.trim() || "cannot open the browser");
    } else await openInPlayer(streamUrl(s, path, container));
    return "handled";
  } catch (e) {
    notify({ title: "Media", body: String(e.message ?? e), level: "error" });
    return "handled";
  }
}
