// Media panel: browse a remote machine (or one of its Docker containers) for videos, images and audio,
// show a poster / image made locally by ffmpeg from the stream, and play it in mpv, driven from the panel.
// Videos are streamed (HTTP Range through an ssh tunnel), never downloaded. Only thumbnails are cached.
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, SliderState, Slider, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { spaces, panes, focused, exec, theme, appHome, checking, window, settings, props, layout, run, shared, setShared } from "herdr";
import * as fs from "fs/promises";
import { ensureStream, stopStream, streamUrl, pageUrl, api, kindOf, hash } from "./stream.js";
import { connectPlayer, messages, send, quitPlayer, SPEEDS } from "./player.js";

const SL = 10000, CACHE_REL = "data/media-cache", CACHE_CAP = 300 * 1024 * 1024, MAX_ROWS = 500;

function location() { // as mods/files: the focused pane's folder and machine
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: cleanPath(pane?.cwd || f?.cwd || space?.folder), on, space: space?.id };
}
const cleanPath = p => /^[A-Za-z]:[\\/]/.test(p) ? p.replace(/[\\/]+/g, "\\") : p;
const folderKey = () => JSON.stringify(location());
const folderState = k => shared("apo.files-media.folders")?.[k];
function rememberFolder(k, dir, source = null) {
  const folders = { ...shared("apo.files-media.folders") };
  const host = source ? folders[k]?.host : dir;
  delete folders[k];
  folders[k] = { dir, source, host };
  setShared("apo.files-media.folders", Object.fromEntries(Object.entries(folders).slice(-64)));
}

const join = (dir, name) => `${dir.replace(/[\\/]+$/, "")}${dir.includes("\\") && !dir.includes("/") ? "\\" : "/"}${name}`;
const parent = (p) => { if (/^[A-Za-z]:[\\/]$/.test(p)) return p; const s = p.replace(/[\\/]+$/, ""); const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")); return i <= 0 ? (s.startsWith("/") ? "/" : s) : s.slice(0, i + (i === 2 && s[1] === ":" ? 1 : 0)); };
const size = (n) => n == null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
function ago(sec) {
  if (!sec) return "";
  const d = Date.now() / 1000 - sec;
  return d < 60 ? "now" : d < 3600 ? `${Math.floor(d / 60)}m` : d < 86400 ? `${Math.floor(d / 3600)}h` : d < 86400 * 30 ? `${Math.floor(d / 86400)}d` : new Date(sec * 1000).toISOString().slice(0, 10);
}
const clock = (s) => { // 1:02.345
  if (s == null || !isFinite(s)) return "--:--";
  const m = Math.floor(s / 60), x = s - m * 60;
  return `${m}:${x.toFixed(3).padStart(6, "0")}`;
};
const dur_ = (s) => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return `${h ? h + ":" : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(x).padStart(2, "0")}`; };

// Open a file on this PC with its default app. cx.open_url takes only http(s), so file:/// URLs can't go through it.
async function openLocal(path) {
  const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Invoke-Item -ErrorAction Stop -LiteralPath '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot open this file");
}

async function localList(dir) { // this computer (Windows): name, dir, size, mtime
  const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Select-Object -First 2000 | ForEach-Object { @{ name=$_.Name; dir=$_.PSIsContainer; size=[int64]($_.Length); mtime=[int64](([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeSeconds()) } }) | ConvertTo-Json -Compress } '" + dir.replace(/['‘’‚‛]/g, "$&$&") + "'"]);
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot list this folder");
  const out = JSON.parse(r.stdout || "[]");
  return Array.isArray(out) ? out : [out];
}

// Files and Media share one side panel (the layout's "panel-body" stack): this switch in both headers flips between
// them. In a layout without that pair it is just the panel's name. Same code in mods/apo-files and mods/apo-media.
function filesMedia(t, here, title) {
  const stack = (function find(n) {
    if (n?.id === "panel-body") return n;
    for (const c of n?.children ?? []) { const f = find(c); if (f) return f; }
    return null;
  })(layout());
  const ids = (stack?.children ?? []).map(c => c.id);
  if (!ids.includes("files") || !ids.includes("media")) return title;
  return h_flex().flex_none().p(2).gap(2).rounded(7).bg(t.surface).border_1().border_color(t.border).text_size(12)
    .children([["files", "Files"], ["media", "Media"]].map(([id, label]) => div().id(`switch-${id}`).px(8).py(1).rounded(5)
      .text_color(id === here ? t.foreground : t.muted)
      .when(id === here, el => el.bg(t.selected).font_medium())
      .when(id !== here, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(() => run("layout.select", { stack: "panel-body", child: id })))
      .child(label)));
}

export default class Media extends View {
  init(_props, cx) {
    this.width = 360; this.height = 700;
    this.entries = []; this.containers = []; this.source = null;
    this.input = InputState.new({ placeholder: "Paste a folder or file path, Enter" });
    this.input.on("submit", (_e, cx) => this.go(this.input.value().trim(), cx));
    // Playhead: 0..SL of the duration. Dragging scrubs (keyframes); letting go seeks to the exact frame.
    this.ps = null; this.sock = null; this.drag = null; this.speed = 1; this.names = {}; this.scrubAt = 0;
    this.slider = SliderState.new({ min: 0, max: SL, step: 1, value: 0 });
    this.slider.on("change", (v, cx) => this.scrub(Number(v), false, cx));
    this.slider.on("release", (v, cx) => this.scrub(Number(v), true, cx));
    if (checking()) return;
    this.reset(cx);
    cx.spawn(async cx => { const s = await connectPlayer({ start: false }).catch(() => null); if (s) this.listen(s, cx); });
  }

  // ---------- where we look ----------
  reset(cx) {
    const { cwd, on } = location();
    this.key = folderKey(); this.on = on; this.cwd = cwd;
    const saved = folderState(this.key);
    this.source = saved?.source ?? null; // null: the machine itself; else a container name
    this.dir = saved?.dir ?? cwd ?? (on ? "~" : null);
    this.entries = []; this.error = null; this.selected = null; this.stream = null; this.containers = this.on ? this.containers : [];
    this.input.set_value(this.dir ?? "");
    this.load(cx);
  }

  setDir(dir, cx) {
    this.dir = dir = cleanPath(dir);
    rememberFolder(this.key, dir, this.source);
    this.selected = null; this.input.set_value(dir); this.load(cx);
  }

  go(path, cx) {
    if (!path) return;
    cx.spawn(async cx => {
      try {
        const st = this.on ? await api(await this.connect(), "/stat", { path, name: this.source }) : null;
        if (st && !st.dir) {
          this.dir = parent(path); rememberFolder(this.key, this.dir, this.source); this.input.set_value(this.dir); await this.list();
          this.select(this.entries.find(e => join(this.dir, e.name) === path) ?? { name: path.split("/").pop(), size: st.size, mtime: st.mtime }, cx);
        } else this.setDir(path, cx);
      } catch (e) { this.error = String(e.message ?? e); }
      cx.notify();
    });
  }

  async connect() {
    this.stream = await ensureStream(this.on);
    return this.stream;
  }

  load(cx) {
    const key = this.key, dir = this.dir;
    if (!dir) return;
    this.loading = true;
    cx.spawn(async cx => {
      try {
        if (this.on && !this.containers.length) this.containers = await api(await this.connect(), "/ps").catch(() => []);
        await this.list();
        if (this.key === key && this.dir === dir) this.error = null;
      } catch (e) { if (this.key === key) this.error = String(e.message ?? e); }
      finally { if (this.key === key) this.loading = false; cx.notify(); }
    });
  }

  async list() {
    const key = this.key, dir = this.dir;
    const raw = this.on ? await api(await this.connect(), "/ls", { path: dir, name: this.source }) : await localList(dir);
    if (this.key !== key || this.dir !== dir) return;
    const dirs = raw.filter(e => e.dir && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name));
    // File order: "name" (A→Z, numbers in order: clip2 before clip10; the default) or "newest" (last modified first).
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    const files = raw.filter(e => !e.dir && (this.all || kindOf(e.name)))
      .sort(this.sortMode() === "newest" ? (a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || byName(a, b) : byName);
    this.entries = [...dirs, ...files];
    this.hidden = raw.filter(e => !e.dir && !kindOf(e.name)).length;
  }

  // Remembered across restarts in the mod's localStorage.
  sortMode() { return localStorage.getItem("media.sort") === "newest" ? "newest" : "name"; }

  pickSource(name, cx) {
    const old = this.source;
    this.source = name;
    // Keep the same folder when it is mounted into the container (or back out to the host).
    let dir = this.dir;
    const c = (n) => this.containers.find(x => x.name === n);
    const toHost = (n, p) => { const m = c(n)?.mounts.find(m => p === m.dest || p.startsWith(m.dest + "/")); return m ? m.source + p.slice(m.dest.length) : null; };
    const toCont = (n, p) => { const m = c(n)?.mounts.find(m => p === m.source || p.startsWith(m.source + "/")); return m ? m.dest + p.slice(m.source.length) : null; };
    const host = old ? toHost(old, dir) : dir;
    dir = name ? (host && toCont(name, host)) || (old ? "/" : "/") : host || this.cwd || "~";
    this.setDir(dir, cx);
  }

  // ---------- details ----------
  url(path) { return this.on ? streamUrl(this.stream, path, this.source) : path; }
  // HTML pages open in the system browser: through the tunnel (path-style URL) or, on this PC, as a file.
  webUrl(path) { return this.on ? pageUrl(this.stream, path, this.source) : `file:///${encodeURI(path.replace(/\\/g, "/").replace(/^\/+/, ""))}`; }
  openPage(sel, cx) {
    cx.spawn(async cx => {
      try {
        if (this.on) { await this.connect(); cx.open_url(sel.url = this.webUrl(sel.path)); }
        else await openLocal(sel.path);
        sel.note = this.on ? "Opened in your browser. Refresh it after the file changes; it works while the stream server runs (Stop ends it)." : "Opened in your browser.";
      } catch (e) { sel.note = String(e.message ?? e); }
      cx.notify();
    });
  }

  cacheDir(e) {
    const k = hash([this.on, this.source, join(this.dir, e.name), e.size, e.mtime].join("|"));
    return { rel: `${CACHE_REL}/${k}`, abs: `${appHome()}/${CACHE_REL}/${k}` };
  }

  select(e, cx) {
    const path = join(this.dir, e.name), kind = kindOf(e.name);
    const sel = this.selected = { ...e, path, kind, info: null, poster: null, busy: kind === "audio" ? null : "Reading…", note: null };
    if (kind === "html") { sel.busy = null; cx.notify(); return; } // nothing to probe: opens in the browser
    const cache = this.cacheDir(e);
    this.syncSlider();
    cx.spawn(async cx => {
      const live = () => this.selected === sel;
      try {
        if (this.on) await this.connect();
        await fs.mkdir(cache.abs, { recursive: true });
        const url = sel.url = this.url(path);
        this.names[url] = sel.name;
        const probe = await exec("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", url], { timeout: 30000 });
        if (!live()) return;
        if (probe.code === 0) sel.info = facts(JSON.parse(probe.stdout));
        cx.notify();
        if (kind === "video") {
          const at = sel.info?.duration ? Math.min(sel.info.duration * 0.1, 30) : 1;
          sel.busy = "Making poster…"; cx.notify();
          sel.poster = await this.ffmpegTo(cache, "poster.png", ["-ss", at.toFixed(2), "-i", url, "-frames:v", "1", "-vf", "scale=640:-2"]);
        } else if (kind === "image") {
          sel.busy = "Loading image…"; cx.notify();
          sel.poster = e.name.toLowerCase().endsWith(".gif") && (e.size ?? 0) < 30e6
            ? await this.fetchGif(cache, url)
            : await this.ffmpegTo(cache, "view.png", ["-i", url, "-frames:v", "1", "-vf", "scale='min(1600,iw)':-2"]);
        }
      } catch (err) { if (live()) sel.note = String(err.message ?? err); }
      finally { if (live()) { sel.busy = null; cx.notify(); } }
    });
    cx.notify();
  }

  async ffmpegTo(cache, file, args) {
    const out = `${cache.abs}/${file}`;
    if (!(await fs.exists(out))) {
      const r = await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, `${cache.abs}/${file}`], { timeout: 120000 });
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "ffmpeg failed");
      this.prune();
    }
    return `${cache.rel}/${file}`;
  }

  async fetchGif(cache, url) {
    const out = `${cache.abs}/view.gif`;
    if (!(await fs.exists(out))) {
      const r = this.on ? await exec("curl", ["-s", "-f", "-o", out, url], { timeout: 120000 }) : await exec("powershell", ["-NoProfile", "-Command", "Copy-Item -ErrorAction Stop -LiteralPath '" + url.replace(/['‘’‚‛]/g, "$&$&") + "' -Destination '" + out.replace(/['‘’‚‛]/g, "$&$&") + "'"]);
      if (r.code !== 0) throw new Error("cannot fetch the GIF");
      this.prune();
    }
    return `${cache.rel}/view.gif`;
  }

  // ---------- playback: mpv on this PC, the panel is its remote ----------
  listen(sock, cx) {
    this.sock = sock;
    cx.spawn(async cx => {
      for await (const m of messages(sock)) {
        if (this.sock !== sock) return;
        if (m.state) { this.ps = m.state; this.syncSlider(); cx.notify(); }
        else if (m.error) { this.perr = m.error; cx.notify(); }
        else if (m.closed) break;
      }
      if (this.sock === sock) { this.sock = null; this.ps = null; this.drag = null; this.syncSlider(); cx.notify(); }
    });
  }

  async player(cx) {
    if (!this.sock) this.listen(await connectPlayer(), cx);
    return this.sock;
  }

  cmd(cx, ...c) {
    cx.spawn(async cx => {
      try { await send(await this.player(cx), ...c); this.perr = null; }
      catch (e) { this.perr = String(e.message ?? e); cx.notify(); }
    });
  }

  // What the controls drive: the selected audio/video (loaded or not), else whatever mpv has open.
  tv() {
    const sel = this.selected, ps = this.ps;
    const open = ps?.path && !ps["idle-active"];
    if (sel && (sel.kind === "video" || sel.kind === "audio")) {
      const loaded = Boolean(open && sel.url && ps.path === sel.url);
      return { sel, loaded, name: sel.name, pos: loaded ? ps["time-pos"] : sel.startAt ?? 0,
        dur: (loaded && ps.duration) || sel.info?.duration || null, fps: (loaded && ps["container-fps"]) || sel.info?.fps || null };
    }
    if (open) return { sel: null, loaded: true, name: this.names[ps.path] ?? ps["media-title"], pos: ps["time-pos"], dur: ps.duration, fps: ps["container-fps"] };
    return null;
  }

  syncSlider() {
    if (this.drag != null) return;
    const v = this.tv();
    this.slider.set_value(v?.dur ? Math.round(Math.min(1, (v.pos ?? 0) / v.dur) * SL) : 0);
  }

  open(sel, start, pause, cx) {
    this.perr = null; sel.opening = true; cx.notify();
    cx.spawn(async cx => {
      try {
        if (this.on) await this.connect();
        const url = sel.url = this.url(sel.path); this.names[url] = sel.name;
        const opts = [`pause=${pause ? "yes" : "no"}`, `speed=${this.speed}`];
        if (start > 0) opts.push(`start=${start.toFixed(3)}`);
        await send(await this.player(cx), "loadfile", url, "replace", -1, opts.join(","));
      } catch (e) { this.perr = String(e.message ?? e); }
      finally { sel.opening = false; cx.notify(); }
    });
  }

  playPause(cx) {
    const v = this.tv(); if (!v) return;
    if (!v.loaded) return this.open(v.sel, v.pos ?? 0, false, cx);
    if (this.ps.pause && this.ps["eof-reached"]) { this.cmd(cx, "seek", 0, "absolute+exact"); this.cmd(cx, "set_property", "pause", false); }
    else this.cmd(cx, "cycle", "pause");
  }

  scrub(value, done, cx) {
    const v = this.tv();
    if (!v?.dur) { this.drag = null; this.syncSlider(); return cx.notify(); }
    const pos = Math.max(0, Math.min(v.dur, (value / SL) * v.dur));
    if (!done) {
      this.drag = value;
      if (v.loaded && Date.now() - this.scrubAt > 120) { this.scrubAt = Date.now(); this.cmd(cx, "seek", pos, "absolute+keyframes"); }
    } else {
      this.drag = null;
      if (v.loaded) this.cmd(cx, "seek", pos, "absolute+exact");
      else { v.sel.startAt = pos; this.open(v.sel, pos, true, cx); } // not open yet: show that exact frame, paused
    }
    cx.notify();
  }

  setSpeed(x, cx) {
    this.speed = x;
    if (this.tv()?.loaded) this.cmd(cx, "set_property", "speed", x);
    cx.notify();
  }

  // Keep the thumbnail cache under its cap: oldest folders first. Sizes come from reading the files.
  prune() {
    if (this.pruning) return;
    this.pruning = true;
    (async () => {
      try {
        const root = `${appHome()}/${CACHE_REL}`, dirs = [];
        let total = 0;
        for (const d of await fs.readdir(root)) {
          let bytes = 0;
          for (const f of await fs.readdir(`${root}/${d}`)) bytes += (await fs.readFile(`${root}/${d}/${f}`)).length;
          const stamp = Number(localStorage.getItem(`used:${d}`) || 0);
          dirs.push({ d, bytes, stamp }); total += bytes;
        }
        dirs.sort((a, b) => a.stamp - b.stamp);
        for (const x of dirs) {
          if (total <= CACHE_CAP) break;
          for (const f of await fs.readdir(`${root}/${x.d}`)) await fs.unlink(`${root}/${x.d}/${f}`);
          await fs.rmdir(`${root}/${x.d}`); localStorage.removeItem(`used:${x.d}`); total -= x.bytes;
        }
      } catch { /* best effort */ }
      finally { this.pruning = false; }
    })();
  }

  // The player stops with the panel (closing its layout block, switching layout, quitting Herdr).
  // Close our own socket too: one left open after a reload stops being read and used to freeze the bridge.
  async close() {
    const s = this.sock; this.sock = null;
    try { s?.close(); } catch { }
    await quitPlayer();
  }

  // ---------- view ----------
  render(cx) {
    if (!checking()) {
      const k = folderKey(), saved = folderState(k);
      if (k !== this.key || (saved && (saved.dir !== this.dir || saved.source !== this.source))) this.reset(cx);
    }
    const t = theme(), sel = this.selected;
    return v_flex().id("media-root").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(props()?.bare !== true, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .on_size_change((s, cx) => { const z = settings()?.zoom || 1, w = s.width / z, h = s.height / z; if (Math.abs(w - this.width) > 4 || Math.abs(h - this.height) > 4) { this.width = w; this.height = h; cx.notify(); } })
      .child(this.header(t, sel))
      .when(Boolean(this.error), el => el.child(div().px(12).py(6).text_size(12).text_color(t.blocked).child(this.error)))
      .child(sel ? this.details(t, sel) : this.browser(t));
  }

  header(t, sel) {
    const where = this.on ? `${this.on}${this.source ? " · " + this.source : ""}` : "this PC";
    const bare = props()?.bare === true; // a layout that draws the frame itself, as for mods/apo-files
    return h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center().when(!bare, el => el.border_b(1).border_color(t.border))
      .when(Boolean(sel), el => el.child(btn(t, "media-back", "←", (_e, cx) => { this.selected = null; this.syncSlider(); cx.notify(); })))
      .child(filesMedia(t, "media", div().font_semibold().child("Media")))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(where))
      .when(Boolean(this.on), el => el.child(btn(t, "media-stop", "Stop", (_e, cx) => {
        const on = this.on; this.stream = null; this.containers = [];
        cx.spawn(async cx => { await stopStream(on); this.error = "Streaming stopped. Refresh to start again."; cx.notify(); });
      }, "Stop the stream server and tunnel")));
  }

  browser(t) {
    const chips = [{ name: null, label: this.on ? "Server" : "This PC" }, ...this.containers.map(c => ({ name: c.name, label: c.name, mounted: c.mounts.some(m => this.cwd && (this.cwd === m.source || this.cwd.startsWith(m.source + "/"))) }))];
    const rows = this.entries.slice(0, MAX_ROWS).map((e, i) => {
      const kind = e.dir ? "dir" : kindOf(e.name);
      const icon = { dir: "▸", video: "▶", image: "▣", audio: "♪", html: "◇" }[kind] ?? "·";
      return h_flex().id(`m-${i}`).h(28).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => e.dir ? this.setDir(join(this.dir, e.name), cx) : kindOf(e.name) ? this.select(e, cx) : null)
        .child(div().w(14).flex_none().text_color(kind === "video" ? t.accent : t.dim).child(icon))
        .child(div().flex_1().min_w(0).truncate().text_color(kind ? t.foreground : t.muted).child(e.name))
        .when(!e.dir, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`${size(e.size)} · ${ago(e.mtime)}`)));
    });
    return v_flex().flex_1().min_h(0)
      // The scroll row sits in a fixed-height box: on its own, overflow_x_scrollbar grows to fill the column.
      .when(Boolean(this.on), el => el.child(div().flex_none().h(34).px(10).pt(8).child(h_flex().id("m-sources").size_full().items_center().gap(6).overflow_x_scrollbar().children(chips.map((c, i) => {
        const on = this.source === c.name;
        return div().id(`src-${i}`).flex_none().px(8).py(3).rounded(6).text_size(12).cursor_pointer()
          .bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.muted).border_1().border_color(c.mounted ? t.accent : t.border)
          .hover(s => s.bg(t.hover)).on_click((_e, cx) => { if (!on) this.pickSource(c.name, cx); }).child(c.label);
      })))))
      .child(h_flex().flex_none().px(10).py(8).gap(6).items_center()
        .child(btn(t, "m-up", "↑", (_e, cx) => this.dir && this.setDir(parent(this.dir), cx), "Parent folder"))
        .child(div().id("m-path").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(7).border_1().border_color(t.border).bg(t.surface)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(btn(t, "m-here", "⌂", (_e, cx) => { this.source = null; this.setDir(this.cwd ?? "~", cx); }, "Back to the pane's folder"))
        .child(btn(t, "m-refresh", "⟳", (_e, cx) => { this.containers = []; this.load(cx); }, "Refresh")))
      .child(v_flex().id("m-list").flex_1().min_h(0).overflow_y_scrollbar().px(6).pb(6).children(rows)
        .when(!this.entries.length, el => el.child(div().p(8).text_size(12).text_color(t.dim)
          .child(this.loading ? (this.on && !this.stream ? `Connecting to ${this.on}…` : "Loading…") : this.dir ? "No media here" : "No folder"))))
      .when(Boolean(this.tv()), el => el.child(div().flex_none().px(10).py(8).border_t(1).border_color(t.border).child(this.transport(t, true))))
      .child(h_flex().flex_none().h(28).px(12).gap(8).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(div().flex_1().child(this.entries.length > MAX_ROWS ? `First ${MAX_ROWS} of ${this.entries.length}` : `${this.entries.filter(e => !e.dir).length} files`))
        .child(div().id("m-sort").cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => { localStorage.setItem("media.sort", this.sortMode() === "name" ? "newest" : "name"); this.load(cx); })
          .child(this.sortMode() === "name" ? "Name A→Z" : "Newest first"))
        .child(div().id("m-all").cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.all = !this.all; this.load(cx); })
          .child(this.all ? "Media only" : `Show all files${this.hidden ? ` (+${this.hidden})` : ""}`)));
  }

  transport(t, compact) {
    const v = this.tv();
    if (!v) return div();
    const ps = this.ps, playing = v.loaded && ps && !ps.pause;
    const pos = this.drag != null && v.dur ? (this.drag / SL) * v.dur : v.pos;
    const frame = v.loaded && this.drag == null && ps["estimated-frame-number"] != null ? ps["estimated-frame-number"]
      : v.fps && pos != null ? Math.round(pos * v.fps) : null;
    const speedChip = (x) => {
      const on = Math.abs((v.loaded && ps?.speed != null ? ps.speed : this.speed) - x) < 0.001;
      return div().id(`sp-${x}`).flex_none().px(6).py(2).rounded(5).text_size(11).cursor_pointer()
        .bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.muted).border_1().border_color(on ? t.accent : t.border)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.setSpeed(x, cx)).child(`${x}x`);
    };
    const step = (id, label, command, tip) => btn(t, id, label, (_e, cx) => { if (v.loaded) this.cmd(cx, command); else if (v.sel) this.open(v.sel, v.pos ?? 0, true, cx); }, tip);
    return v_flex().gap(6)
      .when(compact, el => el.child(div().id("m-now").truncate().text_size(11).text_color(t.muted).cursor_pointer()
        .on_click((_e, cx) => { const e = this.entries.find(x => this.names[ps?.path] === x.name); if (e) this.select(e, cx); })
        .child(`${playing ? "Playing" : "Paused"} · ${v.name ?? ""}`)))
      .child(h_flex().gap(6).items_center()
        .child(step("m-fb", "|◀", "frame-back-step", "Previous frame"))
        .child(btn(t, "m-toggle", v.sel?.opening ? "…" : playing ? "❚❚" : "▶", (_e, cx) => this.playPause(cx), null, true))
        .child(step("m-ff", "▶|", "frame-step", "Next frame"))
        .child(Slider.new(this.slider).flex_1().min_w(60).child(
          SliderTrack.new(this.slider).flex().items_center().h(22).w_full().cursor_pointer().child(
            SliderIndicator.new(this.slider).relative().w_full().h(4).rounded(2).bg(t.surface)
              .range_style(fill => fill.rounded(2).bg(v.dur ? t.accent : t.border))
              .child(SliderThumb.new(this.slider).size(12).rounded(6).bg(v.dur ? t.foreground : t.dim).ml(-6)))))
        .when(v.loaded, el => el.child(btn(t, "m-close-player", "✕", (_e, cx) => cx.spawn(async cx => { this.sock = null; this.ps = null; await quitPlayer(); this.syncSlider(); cx.notify(); }), "Close the player"))))
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().font_family(settings()?.font_family ?? "monospace").text_color(this.drag != null ? t.accent : t.foreground).child(`${clock(pos)} / ${clock(v.dur)}`))
        .child(div().text_size(11).text_color(t.dim).child(frame != null ? `frame ${frame}${v.fps ? ` @ ${v.fps} fps` : ""}` : "")))
      .when(!compact, el => el.child(h_flex().flex_wrap().gap(4).children(SPEEDS.map(speedChip))))
      .when(Boolean(this.perr), el => el.child(div().text_size(11).text_color(t.blocked).child(this.perr)))
      .when(!compact, el => el.child(div().text_size(11).text_color(t.dim).child(v.loaded
        ? "Drag to scrub; letting go lands on the exact frame. |◀ ▶| step one frame (paused)."
        : "▶ plays in mpv. Drag the playhead first to open paused on that exact frame.")));
  }

  details(t, sel) {
    const w = Math.max(160, this.width - 26), i = sel.info;
    const shown = sel.poster;
    const ratio = i?.width && i?.height ? i.height / i.width : 9 / 16;
    // Poster frame: panel width, but never taller than the room left after the name, facts and
    // player controls (~360 px below it), so Play is always visible without scrolling.
    // Portrait videos are fitted inside the frame instead of making it tall.
    const fh = Math.round(Math.min(w * 9 / 16, Math.max(120, this.height - 360)));
    const iw = Math.min(w, fh / ratio), ih = Math.min(fh, w * ratio);
    if (shown) localStorage.setItem(`used:${shown.split("/")[2]}`, String(Date.now()));
    const facts = i ? [
      i.duration ? dur_(i.duration) : null, i.width ? `${i.width}×${i.height}` : null, i.fps ? `${i.fps} fps` : null,
      i.vcodec, i.acodec ? `audio ${i.acodec}` : sel.kind === "video" ? "no audio" : null, size(sel.size),
    ].filter(Boolean) : [size(sel.size)];
    return v_flex().id("m-details").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10)
      .child(div().font_semibold().child(sel.name))
      .child(div().text_size(11).text_color(t.dim).child(sel.path))
      .when(Boolean(shown), el => el.child(div().w(w).h(fh).flex_none().rounded(6).bg(t.surface).flex().items_center().justify_center().overflow_hidden()
        .child(image(shown).w(Math.round(iw)).h(Math.round(ih)))))
      .when(sel.kind === "html", el => el.child(h_flex().gap(8).items_center()
        .child(btn(t, "m-web", "Open in browser", (_e, cx) => this.openPage(sel, cx), "Open this page in your default browser", true))
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child("Relative links (css, js, images) load too."))))
      .when(!shown && sel.kind !== "audio" && sel.kind !== "html", el => el.child(div().w(w).h(fh).flex_none().rounded(6).bg(t.surface).flex().items_center().justify_center()
        .text_size(12).text_color(t.dim).child(sel.busy ?? "No preview")))
      .child(h_flex().flex_wrap().gap(6).children(facts.map((f, k) => div().id(`f-${k}`).px(6).py(2).rounded(5).bg(t.surface).text_size(11).text_color(f === "no audio" ? t.blocked : t.muted).child(f))))
      .when(sel.kind === "video" || sel.kind === "audio", el => el.child(this.transport(t, false)))
      .when(sel.kind === "image", el => el.child(btn(t, "m-play", "Open in mpv", (_e, cx) => this.open(sel, 0, false, cx))))
      .child(h_flex().flex_wrap().gap(6)
        .child(btn(t, "m-url", sel.kind === "html" ? "Copy page URL" : "Copy stream URL", (_e, cx) => { if (this.on && !this.stream) return; cx.write_to_clipboard(sel.kind === "html" ? this.webUrl(sel.path) : this.url(sel.path)); sel.note = "URL copied (works while the tunnel runs)"; cx.notify(); }))
        .child(btn(t, "m-path", "Copy path", (_e, cx) => { cx.write_to_clipboard(sel.path); sel.note = "Path copied"; cx.notify(); })))
      .when(Boolean(sel.busy && shown), el => el.child(div().text_size(12).text_color(t.dim).child(sel.busy)))
      .when(Boolean(sel.note), el => el.child(div().text_size(12).text_color(t.muted).child(sel.note)));
  }
}

function facts(p) {
  const v = p.streams?.find(s => s.codec_type === "video"), a = p.streams?.find(s => s.codec_type === "audio");
  const [n, d] = String(v?.avg_frame_rate || "0/1").split("/").map(Number);
  return {
    duration: Number(p.format?.duration) || null, width: v?.width, height: v?.height,
    fps: d && n ? Math.round((n / d) * 100) / 100 : null, vcodec: v?.codec_name, acodec: a?.codec_name ?? null,
  };
}

function btn(t, id, label, onClick, tip, primary) {
  return div().id(id).flex_none().h(26).px(8).flex().items_center().rounded(6).text_size(12).cursor_pointer()
    .bg(primary ? t.solid : t.surface).text_color(primary ? t.solid_foreground : t.muted).border_1().border_color(primary ? t.solid : t.border)
    .hover(s => s.bg(primary ? t.accent : t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click(onClick).child(label);
}
