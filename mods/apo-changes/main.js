import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, shared, setShared } from "herdr";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

// The focused pane's own folder (what the panel follows when nothing is pinned).
function ownLocation() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on: on ?? null, space: space?.id ?? null };
}
// Folder choice: a pinned folder per space (persisted via shared), plus recently shown repos.
const PINS = "apo-changes.pins", RECENT = "apo-changes.recent", RECENT_MAX = 12;
const pins = () => { const p = shared(PINS); return p && typeof p === "object" ? p : {}; };
const recents = () => { const r = shared(RECENT); return Array.isArray(r) ? r : []; };
function location() {
  const own = ownLocation(), pin = own.space ? pins()[own.space] : null;
  return pin?.dir && (pin.on ?? null) === own.on ? { ...own, cwd: pin.dir, pinned: true } : { ...own, pinned: false };
}
const key = () => JSON.stringify(location());
// Paths compare with forward slashes and no trailing slash (git prints C:/x on Windows).
const norm = (p) => { const s = String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, ""); return !s ? (String(p || "").trim() ? "/" : "") : /^[A-Za-z]:$/.test(s) ? s + "/" : s; };
const same = (a, b) => norm(a).toLowerCase() === norm(b).toLowerCase();
const tail = (p) => { const s = norm(p); return s.slice(s.lastIndexOf("/") + 1) || s; };

// Git repos at or below a folder (4 levels down, skipping node_modules), enclosing repo first.
async function findRepos(base, on) {
  const out = [];
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: base, on }).catch(() => null);
  if (top?.code === 0) out.push(norm(top.stdout));
  const windowsFind = async () => {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) Get-ChildItem -LiteralPath $p -Recurse -Depth 3 -Force -Filter .git -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '[\\\\/]node_modules[\\\\/]' } | Select-Object -First 60 | ForEach-Object { Split-Path -Parent $_.FullName } }", base]);
    return r.stdout.split(/\r?\n/);
  };
  let lines;
  if (!on && window()?.platform === "windows" && !settings()?.wsl) lines = await windowsFind();
  else {
    const script = 'find "$1" -maxdepth 4 \\( -name node_modules -o -name .cache \\) -prune -o -name .git -print -prune 2>/dev/null | head -60';
    try { lines = (await exec("sh", ["-c", script, "repos", base], { on })).stdout.split("\n").map(l => l.replace(/\/\.git$/, "")); }
    catch (e) { if (on && String(e).includes("program not found")) lines = await windowsFind(); else throw e; }
  }
  for (const l of lines) if (l.trim() && !out.some(o => same(o, l))) out.push(norm(l));
  return out;
}
// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie):
// the folder watch would see it, and every refresh would start the next one.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = size => Math.ceil(size * 1.8), charWidth = size => size * 0.64;

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Numbers each diff line once, so a frame only draws the rows on screen.
function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

export default class Changes extends View {
  init(_props, cx) {
    this.files = []; this.rows = []; this.longest = 0; this.gutterChars = 4; this.message = "";
    // The diff draws its own viewport (see diffView): sx/sy scroll offsets, view = its size, drag = a held scrollbar thumb.
    this.sx = 0; this.sy = 0; this.view = { w: 0, h: 0 }; this.drag = null; this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Commit message" });
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    // Folder row: Enter pins the typed folder for this space; empty (or the pane's own folder) follows the pane.
    this.folderInput = InputState.new({ placeholder: "Repo folder (empty: follow focused pane), Enter" });
    this.folderInput.on("submit", (_e, cx) => this.setDir(this.folderInput.value(), cx));
    this.folderInput.on("focus", (_e, cx) => { this.folderTyping = true; cx.notify(); });
    this.folderInput.on("blur", (_e, cx) => { this.folderTyping = false; this.syncFolderInput(); cx.notify(); });
    this.menuOpen = false; this.repos = null;
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0 }; this.root = null; this.files = []; this.open = null;
      this.setLines([]); this.message = ""; this.input.set_value(""); this.error = null; this.note = null; this.closed = false; this.limited = false;
      this.loading = false;
      this.syncFolderInput();
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading || this.busy) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (!this.current(context)) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.setLines([]); this.open = null; this.error = "Not a git repository"; return; }
        const root = top.stdout.trim(), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        this.watch(root, context, cx);
        const scan = await repoStatus(root, on, request, cx, () => this.context === context);
        if (!scan || !this.current(context)) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) throw new Error(status.stderr);
        if (request.urgent && request.after > started) context.catchUp = true;
        const entries = status.stdout.split("\0").filter(Boolean), shown = entries.slice(0, 1000);
        const tracked = shown.some(entry => !entry.startsWith("??"));
        const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
        const stats = {};
        const results = !tracked ? [] : hasHead ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        for (const entry of shown) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, ...stat });
        }
        if (!this.current(context)) return;
        this.root = root; this.on = on; this.hasHead = hasHead; this.files = files; this.limited = entries.length > 1000; this.error = null;
        this.remember(root, on);
        if (this.open && !files.some((f) => f.path === this.open)) { this.open = null; this.setLines([]); }
        // The first file's diff shows until you pick another.
        if (!this.open && !this.closed && files.length) this.open = files[0].path;
        if (this.open) {
          try { await this.load(this.open, context); }
          catch { if (this.current(context)) this.setLines(["Cannot preview this diff (too large or unreadable)"]); }
        }
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  async load(path, context) {
    const file = this.files.find((f) => f.path === path), root = this.root, on = this.on;
    if (!file) return;
    let lines;
    if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) lines = ["Cannot preview this file (binary, too large, or unreadable)"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [`@@ -0,0 +1,${file.add} @@`, ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map(l => `+${l}`)];
      }
    } else {
      const r = await exec("git", [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr);
      const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
      lines = first < 0 ? [file.binary ? "Binary file changed" : "No text diff available"] : all.slice(first);
    }
    if (this.current(context) && this.open === path) this.setLines(lines.slice(0, 1500).map(line => line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line));
  }

  // The folder box shows the pinned folder, else the pane's own; never while you type in it.
  syncFolderInput() {
    if (!this.folderTyping) this.folderInput.set_value(location().cwd ?? "");
  }

  // Pin a folder for the active space (null, empty or the pane's own folder: follow the pane again).
  setDir(dir, cx) {
    const own = ownLocation(), d = norm(dir);
    if (!own.space) return;
    const next = { ...pins() };
    if (!d || same(d, own.cwd)) delete next[own.space];
    else next[own.space] = { on: own.on, dir: d };
    setShared(PINS, next);
    this.menuOpen = false; this.folderTyping = false;
    this.refresh(cx); this.syncFolderInput(); cx.notify();
  }

  // Repos shown recently go first in the menu's Recent list (written only when the order changes).
  remember(root, on) {
    const list = recents(), dir = norm(root);
    if (list[0] && same(list[0].dir, dir) && (list[0].on ?? null) === (on ?? null)) return;
    setShared(RECENT, [{ on: on ?? null, dir }, ...list.filter(r => !(same(r.dir, dir) && (r.on ?? null) === (on ?? null)))].slice(0, RECENT_MAX));
  }

  toggleMenu(cx) {
    this.menuOpen = !this.menuOpen;
    const { cwd, on } = ownLocation(), k = JSON.stringify([on, cwd]);
    if (this.menuOpen && cwd && this.repos?.key !== k) {
      const repos = this.repos = { key: k, list: [], loading: true };
      cx.spawn(async (cx) => {
        try { repos.list = await findRepos(cwd, on); }
        catch (e) { repos.error = String(e); }
        finally { repos.loading = false; cx.notify(); }
      });
    }
    cx.notify();
  }

  folderMenu(t) {
    const { on, cwd } = ownLocation(), loc = location();
    const row = (id, label, sub, onClick, active = false) => h_flex().id(id).h(26).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .when(active, e => e.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => onClick(cx))
      .child(div().flex_none().max_w(160).truncate().child(label))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(sub));
    const heading = (text) => div().px(8).pt(6).pb(2).text_size(10).text_color(t.muted).child(text);
    const isShown = (dir) => Boolean(this.root) && same(dir, this.root);
    const recent = recents().filter(r => (r.on ?? null) === on);
    const repos = this.repos?.key === JSON.stringify([on, cwd]) ? this.repos : null;
    return v_flex().id("changes-folders").flex_none().max_h(240).overflow_y_scroll().p(6).border_b(1).border_color(t.border).bg(t.raised)
      .when(loc.pinned, e => e.child(row("folder-follow", "Follow focused pane", cwd ?? "", cx => this.setDir(null, cx))))
      .child(heading("RECENT"))
      .children(recent.length ? recent.map((r, i) => row(`folder-recent-${i}`, tail(r.dir), r.dir, cx => this.setDir(r.dir, cx), isShown(r.dir)))
        : [div().px(8).py(4).text_size(11).text_color(t.dim).child("None yet")])
      .child(heading(`REPOS IN ${cwd ? tail(cwd).toUpperCase() : "…"}`))
      .children(!repos || repos.loading ? [div().px(8).py(4).text_size(11).text_color(t.dim).child("Searching…")]
        : repos.error ? [div().px(8).py(4).text_size(11).text_color(t.ansi1).child(repos.error)]
        : repos.list.length ? repos.list.map((dir, i) => row(`folder-repo-${i}`, tail(dir), dir, cx => this.setDir(dir, cx), isShown(dir)))
        : [div().px(8).py(4).text_size(11).text_color(t.dim).child("No git repos found")]);
  }

  setLines(lines) {
    this.rows = diffRows(lines);
    this.longest = Math.max(0, ...this.rows.map(row => displayColumns(row.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map(row => row.number ?? 0))).length);
  }

  pick(path, cx) {
    this.open = this.open === path ? null : path; this.setLines([]); this.note = null; this.sx = 0; this.sy = 0;
    this.closed = !this.open;
    const context = this.context;
    if (this.open) cx.spawn(async (cx) => {
      try { await this.load(path, context); }
      catch (e) { if (this.current(context) && this.open === path) this.note = `Cannot preview this diff (too large or unreadable): ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  commit(cx) {
    if (!this.message.trim() || !this.root || this.busy || this.loading || this.context?.key !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim();
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        for (const args of [["add", "-A"], ["commit", "-m", message]]) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        if (this.current(context)) { this.message = ""; this.input.set_value(""); }
      } catch (e) { if (this.current(context)) this.note = `Commit failed: ${e}`; }
      finally { this.busy = false; this.refresh(cx, true); cx.notify(); }
    });
    cx.notify();
  }

  gutter(size) { return Math.ceil(this.gutterChars * charWidth(size)) + 2; }

  diffRow({ kind, number, text }, t, size) {
    const height = rowHeight(size);
    if (kind === "@") return div().w_full().px(12).h(height).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    return h_flex().w_full().h(height).flex_none().gap(10).when(kind === "+", (e) => e.bg(t.ansi2 + "18")).when(kind === "-", (e) => e.bg(t.ansi1 + "18"))
      .child(div().w(this.gutter(size)).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_1().min_w(0).truncate().child(text));
  }

  // The diff's own two-axis viewport. It used to be a vertical virtual list inside an
  // overflow_x_scrollbar() area, but GPUI hands any horizontal wheel delta to a vertical-only
  // scroller as vertical scroll and stops it there, so the outer area could never scroll sideways.
  // Wheel = vertical, Shift+wheel / tilt wheel / trackpad = horizontal; both thumbs can be dragged.
  diffView(t, size) {
    const rh = rowHeight(size), z = settings().zoom || 1;
    const contentW = Math.max(300, this.longest * charWidth(size) + this.gutter(size) + 20), contentH = this.rows.length * rh;
    const vw = this.view.w, vh = this.view.h;
    const maxX = Math.max(0, contentW - vw), maxY = Math.max(0, contentH - vh);
    const clamp = (v, max) => Math.min(max, Math.max(0, v));
    this.sx = clamp(this.sx, maxX); this.sy = clamp(this.sy, maxY);
    const first = Math.max(0, Math.floor(this.sy / rh)), last = Math.min(this.rows.length, Math.ceil((this.sy + vh) / rh) + 1);
    const bar = 8, minThumb = 24;
    const vThumb = maxY > 0 ? Math.max(minThumb, vh * vh / contentH) : 0, hThumb = maxX > 0 ? Math.max(minThumb, vw * vw / contentW) : 0;
    const thumbColor = this.drag ? t.dim : t.border;
    const startDrag = (axis) => (e, cx) => {
      this.drag = { axis, from: axis === "x" ? e.position.x / z : e.position.y / z, start: axis === "x" ? this.sx : this.sy };
      cx.stop_propagation(); cx.notify();
    };
    return div().id("changes-diff").size_full().relative().overflow_hidden()
      .on_size_change((s, cx) => { const w = s.width / z, h = s.height / z; if (w !== this.view.w || h !== this.view.h) { this.view = { w, h }; cx.notify(); } })
      .on_scroll_wheel((e, cx) => {
        let dx = e.delta.x / z, dy = e.delta.y / z;
        if (e.modifiers.shift && dx === 0) { dx = dy; dy = 0; }
        const sx = clamp(this.sx - dx, maxX), sy = clamp(this.sy - dy, maxY);
        if (sx !== this.sx || sy !== this.sy) { this.sx = sx; this.sy = sy; cx.notify(); }
        cx.stop_propagation();
      })
      .on_window_mouse_move((e, cx) => {
        const d = this.drag; if (!d) return;
        const delta = (d.axis === "x" ? e.position.x : e.position.y) / z - d.from;
        if (d.axis === "x") this.sx = clamp(d.start + delta * maxX / Math.max(1, vw - hThumb), maxX);
        else this.sy = clamp(d.start + delta * maxY / Math.max(1, vh - vThumb), maxY);
        cx.notify();
      })
      .on_window_mouse_up("left", (_e, cx) => { if (this.drag) { this.drag = null; cx.notify(); } })
      .child(div().absolute().left(-this.sx).top(first * rh - this.sy).w(contentW)
        .children(this.rows.slice(first, last).map((row) => this.diffRow(row, t, size))))
      .when(maxY > 0, (el) => el.child(div().id("changes-diff-vbar").absolute().right(0).top(0).w(bar).h(vh).on_mouse_down("left", startDrag("y"))
        .child(div().absolute().right(2).w(bar - 4).h(vThumb).top(this.sy / maxY * (vh - vThumb)).rounded(3).bg(thumbColor))))
      .when(maxX > 0, (el) => el.child(div().id("changes-diff-hbar").absolute().left(0).bottom(0).h(bar).w(vw).on_mouse_down("left", startDrag("x"))
        .child(div().absolute().bottom(2).h(bar - 4).w(hThumb).left(this.sx / maxX * (vw - hThumb)).rounded(3).bg(thumbColor))));
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme(), size = settings().font_size, add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const enabled = Boolean(this.message.trim() && this.root && !this.busy && !this.loading);
    const bare = props()?.bare === true, pinned = location().pinned;
    return v_flex().id("changes").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && (this.typing || this.folderTyping)) { this.typing = false; this.folderTyping = false; this.syncFolderInput(); this.handle.focus(); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "escape" && this.menuOpen) { this.menuOpen = false; cx.stop_propagation(); cx.notify(); }
      })
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Changes"))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(`${this.files.length} files`))
        .child(div().flex_1()).child(div().text_size(11).text_color(t.ansi2).child(`+${add}`)).child(div().text_size(11).text_color(t.ansi1).child(`−${del}`)))
      .child(h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().id("folder-path").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1()
          .border_color(this.folderTyping ? t.accent : pinned ? t.blocked : t.border).cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.folderInput).h_full().w_full().text_size(11.5).text_color(t.foreground)))
        .when(pinned, e => e.child(div().id("folder-unpin").h(26).px(8).flex().items_center().rounded(6).text_size(11).text_color(t.blocked)
          .cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => this.setDir(null, cx)).child("pinned ×")))
        .child(div().id("folder-menu").h(26).w(26).flex().items_center().justify_center().rounded(6).text_size(11)
          .cursor_pointer().when(this.menuOpen, e => e.bg(t.selected)).hover(s => s.bg(t.hover)).on_click((_e, cx) => this.toggleMenu(cx)).child("▾")))
      .when(this.menuOpen, el => el.child(this.folderMenu(t)))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).max_h(this.files.length * 28 + 12).relative().border_b(1).border_color(t.border)
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(this.files.map((f) => {
        const parts = f.path.split("/"), name = parts.pop();
        return h_flex().id(`change-${f.path}`).h(28).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer().when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
          .child(div().w(14).text_size(11).text_color(f.status === "A" ? t.ansi2 : f.status === "D" ? t.ansi1 : f.status === "U" ? t.ansi1 : t.blocked).child(f.status))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().child(name)))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? "No uncommitted changes" : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .child(div().flex_1().min_h(0).relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
        .child(this.diffView(t, size))
        .when(!this.open && this.files.length > 0, (e) => e.child(div().absolute().top(6).px(12).text_size(11).text_color(t.dim).child("Select a file to view its changes"))))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      .child(h_flex().flex_none().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-message").flex_1().min_w(0).h(32).px(10).flex().items_center().rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground)))
        .child(div().id("commit").h(32).px(14).flex().items_center().rounded(8).bg(enabled ? t.solid : t.raised).text_color(enabled ? t.solid_foreground : t.dim).text_size(12).when(enabled, (e) => e.cursor_pointer()).on_click((_e, cx) => this.commit(cx)).child(this.busy ? "Committing…" : "Commit")));
  }
}
