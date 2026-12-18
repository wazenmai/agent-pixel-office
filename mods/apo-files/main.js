// A lazy file browser for the focused pane's folder, with an editor: Ctrl+S saves, Ctrl+F finds.
// Clone of the shipped `files` mod (see AGENTS.local.md). Unsaved edits survive focus changes;
// a save refuses to overwrite a file that changed on disk since it was opened.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState } from "gpui-base";
import { spaces, panes, focused, nextCommand, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, props, layout, run, shared, setShared } from "herdr";

// Remote files: writeTextFile is local only, so a remote save runs sh on the machine.
// The "expected" snapshot is the file's cksum (or "missing") when it was opened.
const SUM = 'if [ -e "$1" ]; then cksum < "$1"; else echo missing; fi';
const WRITE = [
  'f=$1 exp=$2 tmp=$3 step=$4; shift 4',
  'sum() { if [ -e "$f" ]; then cksum < "$f"; else echo missing; fi; }',
  'fail() { [ -n "$tmp" ] && rm -f "$tmp"; echo "$1" >&2; exit "${2:-1}"; }',
  'if [ "$step" = start ]; then',
  '  [ "$(sum)" = "$exp" ] || fail stale 3',
  '  tmp=$(mktemp "$(dirname "$f")/.herdr-save.XXXXXX") || fail "cannot create a file next to it"',
  '  printf "%s\\n" "$tmp"',
  'fi',
  'for c; do printf "%s" "$c"; done >> "$tmp" || fail "cannot write"',
  'if [ "$step" = end ]; then',
  '  [ "$(sum)" = "$exp" ] || fail stale 3',
  '  [ -e "$f" ] && chmod "$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")" "$tmp" 2>/dev/null',
  '  mv -f "$tmp" "$f" || fail "cannot replace the file"',
  '  sum',
  'fi',
].join("\n");
const stale = () => Object.assign(new Error("Changed on disk since you opened it"), { stale: true });

async function remoteSum(abs, on) {
  const r = await exec("sh", ["-c", SUM, "sum", abs], { on });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot check the file");
  return r.stdout.trim();
}

// Splits text into argument-sized pieces without cutting a surrogate pair.
function pieces(text, size = 30000) {
  const out = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + size);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    out.push(text.slice(i, end)); i = end;
  }
  return out;
}

// Writes `text` if the file still matches `expected`; resolves with the new snapshot.
async function writeFile(abs, text, expected, on) {
  if (!on) {
    try { await writeTextFile(abs, text, expected); }
    catch (e) { if ((await readTextFile(abs).catch(() => undefined)) !== expected) throw stale(); throw e; }
    return text;
  }
  const run = async (tmp, step, chunk) => {
    const r = await exec("sh", ["-c", WRITE, "save", abs, expected, tmp, step, ...chunk], { on, timeout: 120000 });
    if (r.code === 3) throw stale();
    if (r.code !== 0) throw new Error(r.stderr.trim() || "Save failed");
    return r.stdout.trim();
  };
  const all = pieces(text), batches = [];
  for (let i = 0; i < all.length; i += 8) batches.push(all.slice(i, i + 8));
  const tmp = await run("", "start", batches[0] ?? []);
  for (const batch of batches.slice(1)) await run(tmp, "add", batch);
  return run(tmp, "end", []);
}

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

function location() {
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

const parent = (p) => { if (/^[A-Za-z]:[\\/]$/.test(p)) return p; const s = p.replace(/[\\/]+$/, ""); const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")); return i <= 0 ? (s.startsWith("/") ? "/" : s) : s.slice(0, i + (i === 2 && s[1] === ":" ? 1 : 0)); };
const under = (root, path) => cleanPath((root.endsWith("/") ? root : root + "/") + path);
// The absolute path to copy: Windows paths (this PC) get backslashes throughout.
const isWin = (p) => /^[A-Za-z]:[\\/]/.test(p);
const fullPath = (abs) => isWin(abs) ? abs.replace(/[\\/]+/g, "\\") : abs;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
// GitHub Dark (Primer) syntax colors, fixed whatever the window theme is.
const GITHUB_DARK = {
  keyword: "#ff7b72", operator: "#ff7b72", string: "#a5d6ff", "string.escape": "#79c0ff", comment: "#8b949e",
  function: "#d2a8ff", type: "#ffa657", number: "#79c0ff", constant: "#79c0ff", boolean: "#79c0ff",
  variable: "#e6edf3", punctuation: "#e6edf3",
  heading: "#79c0ff", strong: "#e6edf3", emphasis: "#e6edf3", code: "#79c0ff", quote: "#7ee787", list: "#ffa657", link: "#a5d6ff",
};
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

// Delete = move into a trash folder on the same machine, so Ctrl+Z can move it back.
// Unix: $XDG_DATA_HOME/herdr-trash (~/.local/share). Windows: %LOCALAPPDATA%\herdr-trash, or
// <drive>:\.herdr-trash for another drive (Move-Item cannot move folders across drives).
// Each delete gets its own folder; folders older than 7 days are purged on the next delete.
const TRASH_SH = [
  'p=$1 n=$2 base=${XDG_DATA_HOME:-$HOME/.local/share}/herdr-trash',
  'mkdir -p "$base" || exit 1',
  'find "$base" -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2>/dev/null',
  '[ -e "$p" ] || [ -L "$p" ] || { echo "It no longer exists" >&2; exit 1; }',
  't=$(mktemp -d "$base/XXXXXXXX") || exit 1',
  'mv -- "$p" "$t/$n" || { rmdir "$t"; exit 1; }',
  'printf "%s\\n" "$t"',
].join("\n");
const RESTORE_SH = [
  'p=$1 t=$2 n=$3',
  'if [ -e "$p" ] || [ -L "$p" ]; then echo "Something with that name is there now" >&2; exit 3; fi',
  '[ -e "$t/$n" ] || [ -L "$t/$n" ] || { echo "It is no longer in the trash" >&2; exit 1; }',
  'mkdir -p "$(dirname "$p")" && mv -- "$t/$n" "$p" || exit 1',
  'rmdir "$t" 2>/dev/null; exit 0',
].join("\n");
const PS_HEAD = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
const TRASH_PS = PS_HEAD + `& { param($p, $n)
  if (-not (Test-Path -LiteralPath $p)) { throw 'It no longer exists' }
  $full = [IO.Path]::GetFullPath($p); $drive = [IO.Path]::GetPathRoot($full)
  $base = Join-Path $env:LOCALAPPDATA 'herdr-trash'
  if ([IO.Path]::GetPathRoot($base) -ne $drive) { $base = Join-Path $drive '.herdr-trash' }
  if (-not (Test-Path -LiteralPath $base)) { (New-Item -ItemType Directory -Force $base).Attributes += 'Hidden' }
  Get-ChildItem -LiteralPath $base -Force | Where-Object CreationTime -lt (Get-Date).AddDays(-7) | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  $t = Join-Path $base ([guid]::NewGuid().ToString('N').Substring(0, 12))
  New-Item -ItemType Directory $t | Out-Null
  try { Move-Item -LiteralPath $full -Destination (Join-Path $t $n) -Force } catch { Remove-Item -LiteralPath $t -Force; throw }
  $t }`;
const RESTORE_PS = PS_HEAD + `& { param($p, $t, $n)
  if (Test-Path -LiteralPath $p) { [Console]::Error.WriteLine('Something with that name is there now'); exit 3 }
  $src = Join-Path $t $n
  if (-not (Test-Path -LiteralPath $src)) { throw 'It is no longer in the trash' }
  New-Item -ItemType Directory -Force ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($p))) | Out-Null
  Move-Item -LiteralPath $src -Destination $p -Force
  Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue }`;
const psQuote = s => "'" + s.replace(/['‘’‚‛]/g, "$&$&") + "'";
const firstLine = (r, fallback) => (r.stderr || "").trim().split(/\r?\n/).find(l => l.trim())?.replace(/^.*?:\s*(?=[A-Z])/, "") || fallback;

// Runs the sh script, or the PowerShell one on Windows (a remote without sh counts).
async function shell(sh, ps, args, on) {
  const viaPs = () => exec("powershell", ["-NoProfile", "-Command", ps + " " + args.map(psQuote).join(" ")], { on, timeout: 600000 });
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return viaPs();
  try { return await exec("sh", ["-c", sh, "trash", ...args], { on, timeout: 600000 }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return viaPs();
    throw e;
  }
}

async function trashItem(abs, name, on) {
  const r = await shell(TRASH_SH, TRASH_PS, [abs, name], on);
  const held = r.stdout.trim().split(/\r?\n/).pop();
  if (r.code !== 0 || !held) throw new Error(firstLine(r, "Cannot delete it"));
  return held;
}

async function restoreItem(item) {
  const r = await shell(RESTORE_SH, RESTORE_PS, [item.abs, item.held, item.name], item.on);
  if (r.code !== 0) throw new Error(firstLine(r, "Cannot restore it"));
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

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.buffers = new Map(); // unsaved files, kept while you look elsewhere
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // Find bar: Ctrl+F opens, Enter / Shift+Enter step, Esc closes.
    this.find = { open: false, matches: [], index: -1, caseSensitive: false };
    this.findInput = InputState.new({ placeholder: "Find · Enter jumps · F3 / Shift+F3" });
    this.findInput.on("change", (_e, cx) => { this.landed = false; this.search(true); cx.notify(); });
    // The editor draws its selection only while it has the keyboard, so a jump moves it there.
    this.findInput.on("submit", (_e, cx) => { this.jump(1); cx.notify(); });
    // Folder browsing: the shown folder per pane location (absent = the pane's own folder).
    this.pathInput = InputState.new({ placeholder: "Paste a folder path, Enter" });
    this.pathInput.on("submit", (_e, cx) => { const v = this.pathInput.value().trim(); if (v) this.setDir(v, cx); });
    // Deletes that Ctrl+Z (in the file list) undoes, newest last; `notice` is the banner under the path bar.
    this.trash = []; this.notice = null; this.busy = false; this.hover = null;
    // Right-click menu on a tree row: { path, abs, name, dir, x, y } (x/y in panel px), or null.
    this.menu = null; this.menuRow = null; this.copied = null;
    this.handle = cx.focus_handle();
    // Wrap long lines in the editor (remembered). The editor can't scroll sideways during a drag selection.
    this.wrap = localStorage.getItem("wrap") === "1";
    this.pathInput.on("focus", () => { this.pathFocused = true; });
    this.pathInput.on("blur", () => { this.pathFocused = false; });
    // keys.json "mod:apo-files" sends these: the editor keeps Ctrl+F for itself otherwise.
    cx.spawn(async cx => {
      for (;;) {
        const c = await nextCommand();
        if (c === "find") { if (this.code) this.openFind(); }
        else if (c === "find-next" || c === "find-prev") { if (this.find.open) { this.step(c === "find-next" ? 1 : -1); this.code?.focus(); } else if (this.code) this.openFind(); }
        cx.notify();
      }
    });
    this.refresh(cx);
    cx.timer.every(500, cx => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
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

  current(context) {
    return this.context === context && this.viewKey() === context.key;
  }

  // The pane location plus the folder browsed there.
  viewKey() {
    const k = folderKey();
    return JSON.stringify([k, folderState(k)?.host ?? location().cwd]);
  }

  setDir(dir, cx) {
    const own = location().cwd;
    dir = cleanPath(dir || own);
    this.menu = null;
    rememberFolder(folderKey(), dir);
    this.pathInput.set_value(dir || own || "");
    this.refresh(cx);
    cx.notify();
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const loc = location(), on = loc.on, cwd = folderState(folderKey())?.host ?? loc.cwd, next = this.viewKey();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.error = null; this.limited = false;
      this.loading = false;
      this.pathInput.set_value(cwd ?? "");
      if (saved?.file) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // Moves a row's file or folder to the trash; `undo` brings the newest one back.
  remove(path, entry, cx) {
    if (this.busy || !this.root) return;
    const context = this.context, on = this.on, abs = under(this.root, path), name = entry.name;
    this.busy = true; this.notice = { text: `Deleting ${name}…` }; this.handle.focus(); cx.notify();
    cx.spawn(async cx => {
      try {
        const held = await trashItem(abs, name, on);
        this.trash.push({ abs, held, name, on, dir: entry.dir });
        if (this.trash.length > 50) this.trash.shift(); // older ones stay in the trash until purged
        this.notice = { text: `Deleted ${name}`, undo: true };
        if (this.context === context) {
          const prefix = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          this.entries.set(prefix, (this.entries.get(prefix) ?? []).filter(e => e !== entry));
          for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) { this.folders.delete(folder); this.entries.delete(folder); }
          context.catchUp = true;
        }
      } catch (e) { this.notice = { text: `Not deleted: ${e?.message ?? e}`, error: true }; }
      finally { this.busy = false; cx.notify(); }
    });
  }

  undo(cx) {
    if (this.busy) return;
    const item = this.trash.at(-1);
    if (!item) { this.notice = { text: "Nothing to undo" }; cx.notify(); return; }
    this.busy = true; this.notice = { text: `Restoring ${item.name}…` }; cx.notify();
    cx.spawn(async cx => {
      try {
        await restoreItem(item);
        if (this.trash.at(-1) === item) this.trash.pop();
        this.notice = { text: `Restored ${item.name}`, undo: this.trash.length > 0 };
        if (this.context) this.context.catchUp = true;
      } catch (e) { this.notice = { text: `Not restored: ${e?.message ?? e}`, error: true, undo: true }; }
      finally { this.busy = false; cx.notify(); }
    });
  }

  // Recomputes the matches in the open file; `jump` selects the first one at or after the cursor.
  search(jump) {
    const f = this.find, needle = this.findInput.value(), state = this.code;
    f.matches = []; f.index = -1;
    if (!f.open || !needle || !state) return;
    const text = state.value(), fold = s => f.caseSensitive ? s : s.toLowerCase();
    const hay = fold(text), want = fold(needle);
    for (let i = hay.indexOf(want); i !== -1 && f.matches.length < 10000; i = hay.indexOf(want, i + want.length)) f.matches.push(i);
    if (!f.matches.length) return;
    if (!jump) return;
    const from = state.selected_range().start;
    f.index = Math.max(0, f.matches.findIndex(m => m >= from));
    this.select();
  }

  step(dir) {
    const f = this.find;
    if (!this.code) return;
    if (!f.matches.length) this.search(false);
    if (!f.matches.length) return;
    f.index = f.index < 0 ? (dir > 0 ? 0 : f.matches.length - 1) : (f.index + dir + f.matches.length) % f.matches.length;
    this.select();
  }

  jump(dir) {
    if (!this.code) return;
    const f = this.find, r = this.code.selected_range();
    // From the search box, Enter lands on the match already selected before stepping on.
    if (f.index >= 0 && f.matches[f.index] === r.start && this.landed) this.step(dir);
    else if (f.index < 0) this.step(dir);
    else this.select();
    this.landed = true;
    this.code.focus();
  }

  select() {
    const f = this.find, start = f.matches[f.index];
    if (start === undefined || !this.code) return;
    this.code.set_selected_range({ start, end: start + this.findInput.value().length });
  }

  openFind() {
    const f = this.find, state = this.code;
    if (!state) return;
    const r = state.selected_range();
    if (r.end > r.start) {
      const picked = state.value().slice(r.start, r.end);
      if (!picked.includes("\n") && picked.length <= 200) this.findInput.set_value(picked);
    }
    f.open = true; this.landed = false;
    this.search(false);
    // Start from the current match, if the selection is one.
    f.index = f.matches.indexOf(r.start);
    this.findInput.set_selected_range({ start: 0, end: this.findInput.value().length });
    this.findInput.focus();
  }

  closeFind() {
    this.find.open = false; this.find.matches = []; this.find.index = -1;
    this.code?.focus();
  }

  setWrap(wrap) {
    this.wrap = wrap;
    localStorage.setItem("wrap", wrap ? "1" : "0");
    this.code?.set_soft_wrap(wrap);
  }

  // Leaves the open file: unsaved edits are kept in `buffers`, clean ones are freed.
  park() {
    const buf = this.buf;
    this.buf = null; this.code = null;
    if (!buf) return;
    if (buf.dirty || buf.saving) this.buffers.set(buf.key, buf);
    else { this.buffers.delete(buf.key); buf.state.release(); }
  }

  show(path, cx) {
    this.park(); this.file = path; this.fileError = null;
    if (this.find) { this.find.open = false; this.find.matches = []; this.find.index = -1; }
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on, abs = under(root, path), key = JSON.stringify([on, abs]);
    const kept = this.buffers.get(key);
    if (kept) { this.buf = kept; this.code = kept.state; kept.state.set_soft_wrap(this.wrap); return; }
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(abs, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const truncated = text.length > 400000;
        let expected = text, note = truncated ? "Too large to edit · read-only" : null;
        if (on && !truncated) {
          try { expected = await remoteSum(abs, on); }
          catch { expected = null; note = "Cannot check this file on the machine · read-only"; }
          if (this.file !== path || !this.current(context)) return;
        }
        const ext = path.includes(".") ? path.split(".").pop() : "txt";
        const state = EditorState.new({ language: LANG[ext] ?? ext, readonly: Boolean(note),
          value: truncated ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: GITHUB_DARK, soft_wrap: this.wrap });
        const buf = { key, path, abs, on, state, base: state.value(), crlf: text.includes("\r\n"), expected, note, dirty: false };
        state.on("change", (_e, cx) => {
          const dirty = state.value() !== buf.base;
          if (dirty !== buf.dirty) { buf.dirty = dirty; cx.notify(); }
          if (this.find.open && this.code === state) { this.search(false); cx.notify(); }
        });
        this.buf = buf; this.code = state;
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  save(cx, force = false) {
    const buf = this.buf;
    if (!buf || buf.note || buf.saving || (!buf.dirty && !force)) return;
    buf.saving = true; buf.error = null; cx.notify();
    const raw = buf.state.value();
    const text = buf.crlf && !raw.includes("\r") ? raw.replace(/\n/g, "\r\n") : raw;
    cx.spawn(async cx => {
      try {
        if (force) buf.expected = buf.on ? await remoteSum(buf.abs, buf.on) : await readTextFile(buf.abs);
        buf.expected = await writeFile(buf.abs, text, buf.expected, buf.on);
        buf.base = raw; buf.conflict = false;
        buf.dirty = buf.state.value() !== raw;
        if (!buf.dirty && this.buf !== buf) { this.buffers.delete(buf.key); buf.state.release(); }
      } catch (e) {
        if (e?.stale) buf.conflict = true;
        else buf.error = String(e?.message ?? e);
      } finally { buf.saving = false; cx.notify(); }
    });
  }

  // Throws away unsaved edits and opens the file as it is on disk now.
  reload(cx) {
    const buf = this.buf;
    if (!buf) return;
    buf.dirty = false; buf.saving = false;
    this.show(this.file, cx);
  }

  // settings.json copy_on_select (default true) also covers the file viewer.
  copySelection(e, cx) {
    const state = this.code, b = e.bounds, p = e.position;
    if (!state || settings()?.copy_on_select === false) return;
    if (b && p && (p.x < b.x || p.y < b.y || p.x > b.x + b.width || p.y > b.y + b.height)) return;
    const r = state.selected_range();
    if (r.start === r.end) { this.lastSel = null; return; }
    const key = `${r.start}:${r.end}`;
    if (this.lastSel?.state === state && this.lastSel.key === key) return;
    this.lastSel = { state, key };
    const text = state.value().slice(Math.min(r.start, r.end), Math.max(r.start, r.end));
    if (text.trim()) cx.write_to_clipboard(text);
  }

  copy(text, what, cx) {
    cx.write_to_clipboard(text);
    this.menu = null;
    this.notice = { text: `Copied ${what}: ${text}` };
    cx.notify();
  }

  // Opens the row menu where the right-press landed (rows set `menuRow` first); any other press closes it.
  openMenu(e, cx) {
    const row = this.menuRow;
    this.menuRow = null;
    if (!row || this.file) { if (this.menu) { this.menu = null; cx.notify(); } return; }
    const z = settings()?.zoom || 1, p = e.local_position, b = e.bounds;
    const W = 200, H = 3 * 26 + 10, width = b ? b.width / z : 300, height = b ? b.height / z : 600;
    let x = p ? p.x / z : 24, y = p ? p.y / z : 60;
    x = Math.max(4, Math.min(x, width - W - 4));
    if (y + H > height - 4) y = Math.max(4, y - H);
    this.menu = { ...row, x, y, w: W };
    this.handle.focus();
    cx.notify();
  }

  menuView(t) {
    const m = this.menu;
    const item = (id, label, text, what) => div().id(id).h(26).flex_none().px(9).flex().items_center().rounded(5).cursor_pointer()
      .hover(s => s.bg(t.hover))
      // Acts on press: the panel's own press handler closes the menu before a click would land.
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.copy(text, what, cx); })
      .child(label);
    return v_flex().id("files-menu").absolute().left(m.x).top(m.y).w(m.w).p(4).rounded(8).shadow_lg()
      .bg(t.background).border_1().border_color(t.border).text_size(12.5).text_color(t.foreground)
      .on_mouse_down("right", (_e, cx) => cx.stop_propagation())
      .child(item("files-menu-abs", "Copy path", m.abs, "path"))
      .child(item("files-menu-rel", "Copy relative path", m.rel, "relative path"))
      .child(item("files-menu-name", `Copy ${m.dir ? "folder" : "file"} name`, m.name, "name"));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[under(this.root, path)];
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .on_hover((on, cx) => { if (on) this.hover = path; else if (this.hover === path) this.hover = null; cx.notify(); })
        .on_click((_e, cx) => entry.dir ? this.setDir(under(this.root, path), cx) : this.show(path, cx))
        // The panel root's right-press handler (it runs after this one) places the menu.
        .on_mouse_down("right", () => {
          const abs = fullPath(under(this.root, path));
          this.menuRow = { abs, rel: isWin(abs) ? path.replace(/\//g, "\\") : path, name: entry.name, dir: entry.dir };
        })
        .child(entry.dir
          ? div().id(`fold-${path}`).flex_none().size(16).flex().items_center().justify_center().rounded(4).hover(s => s.bg(t.surface))
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggle(path, cx); })
            .child(svg(`mods/apo-files/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
          : div().w(16).flex_none())
        .child(svg(`mods/apo-files/${entry.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(!entry.dir && this.buffers.has(JSON.stringify([this.on, under(this.root, path)])), el => el.child(div().text_size(11).text_color(t.blocked).child("●")))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)))
        .when(this.hover === path && !this.busy, el => el.child(div().id(`del-${path}`).flex_none().px(5).rounded(4).text_size(11.5).text_color(t.dim)
          .hover(s => s.bg(t.surface).text_color(t.ansi1)).tooltip(`Delete ${entry.dir ? "folder" : "file"} (Ctrl+Z undoes)`)
          .on_click((_e, cx) => { cx.stop_propagation(); this.remove(path, entry, cx); }).child("Delete"))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (this.viewKey() !== this.context?.key) this.refresh(cx);
    else this.refreshIfDue(cx);
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = props()?.bare === true;
    const buf = this.file ? this.buf : null;
    const button = (id, label, run, color = t.muted) => div().id(id).flex_none().px(7).py(1).rounded(5).cursor_pointer()
      .text_size(11.5).text_color(color).border_1().border_color(t.border).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); run(cx); }).child(label);
    const abs = this.file ? fullPath(this.buf?.abs ?? (this.root ? under(this.root, this.file) : this.file)) : null;
    return v_flex().id("files").relative().size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_mouse_down("right", (e, cx) => this.openMenu(e, cx))
      .on_mouse_down("left", (_e, cx) => { if (this.menu) { this.menu = null; cx.notify(); } })
      .on_key_down((e, cx) => {
        const k = e.keystroke;
        if (this.menu && k === "escape") { cx.stop_propagation(); this.menu = null; cx.notify(); return; }
        // In the file list Ctrl+Z undoes a delete; with a file open it stays the editor's undo.
        if (!this.file && (k === "cmd-z" || k === "ctrl-z") && !this.pathFocused) { cx.stop_propagation(); this.undo(cx); }
        else if (buf && (k === "cmd-s" || k === "ctrl-s")) { cx.stop_propagation(); this.save(cx); }
        else if (this.code && (k === "cmd-f" || k === "ctrl-f")) { cx.stop_propagation(); this.openFind(); cx.notify(); }
        else if (this.find.open && (k === "escape")) { cx.stop_propagation(); this.closeFind(); cx.notify(); }
        else if (this.find.open && (k === "shift-enter" || k === "f3" || k === "shift-f3")) { cx.stop_propagation(); this.step(k === "f3" ? 1 : -1); cx.notify(); }
      })
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(filesMedia(t, "files", (bare ? div().font_medium() : div().font_semibold()).child("Files")))
        .child(div().id("files-title").flex_1().min_w(0).truncate().text_right().text_size(bare ? 12.5 : 12).text_color(t.dim)
          .when(Boolean(abs), el => el.tooltip(abs))
          .child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(Boolean(abs), el => el.child(button("files-copy-path", this.copied === abs ? "Copied" : "Copy path", cx => {
          cx.write_to_clipboard(abs); this.copied = abs; cx.notify();
          cx.timer.after(1500, cx => { if (this.copied === abs) { this.copied = null; cx.notify(); } });
        }, this.copied === abs ? t.ansi2 : t.dim).tooltip(`Copy ${abs}`)))
        .when(Boolean(this.code), el => el.child(button("files-wrap", "Wrap", cx => { this.setWrap(!this.wrap); cx.notify(); }, this.wrap ? t.foreground : t.dim)
          .tooltip(this.wrap ? "Long lines wrap · click to scroll sideways instead" : "Wrap long lines (the editor doesn't scroll while you drag a selection)")))
        .when(Boolean(buf?.dirty) && !buf?.saving, el => el.child(div().flex_none().text_color(t.blocked).child("●")).child(button("files-save", "Save", cx => this.save(cx), t.foreground)))
        .when(Boolean(buf?.saving), el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child("Saving…"))))
      .when(Boolean(buf?.note || buf?.error || buf?.conflict), el => el.child(h_flex().flex_none().px(14).py(6).gap(8).items_center().text_size(11.5)
        .border_b(1).border_color(t.border).text_color(buf.note ? t.dim : t.ansi1)
        .child(div().flex_1().min_w(0).child(buf.conflict ? "Changed on disk since you opened it" : buf.note || `Not saved: ${buf.error}`))
        .when(Boolean(buf.conflict), el => el
          .child(button("files-reload", "Reload", cx => this.reload(cx)))
          .child(button("files-overwrite", "Overwrite", cx => this.save(cx, true), t.ansi1)))))
      .when(!this.file, el => el.child(h_flex().flex_none().px(10).py(6).gap(6).items_center()
        .child(button("files-up", "↑", cx => this.root && this.setDir(parent(this.root), cx)))
        .child(div().id("files-path").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.border).bg(t.surface)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.pathInput).h_full().w_full().text_size(12).text_color(t.foreground)))
        .child(button("files-home", "⌂", cx => this.setDir(null, cx)))))
      .when(!this.file && Boolean(this.notice), el => el.child(h_flex().flex_none().px(14).py(5).gap(8).items_center().text_size(11.5)
        .border_b(1).border_color(t.border).text_color(this.notice.error ? t.ansi1 : t.dim)
        .child(div().flex_1().min_w(0).truncate().child(this.notice.text))
        .when(Boolean(this.notice.undo) && this.trash.length > 0 && !this.busy, el => el.child(button("files-undo", "Undo  Ctrl+Z", cx => this.undo(cx), t.foreground)))
        .child(button("files-notice-close", "✕", cx => { this.notice = null; cx.notify(); }))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_mouse_down("left", () => this.handle.focus())
        .children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file && this.code && this.find.open), el => el.child(h_flex().flex_none().h(34).px(10).gap(6).items_center()
        .border_b(1).border_color(t.border)
        .child(div().id("files-find-box").flex_1().min_w(0).h(24).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent)
          .cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.findInput).h_full().w_full().text_size(12).text_color(t.foreground)))
        .child(div().flex_none().min_w(54).text_right().text_size(11.5)
          .text_color(this.findInput.value() && !this.find.matches.length ? t.ansi1 : t.dim)
          .child(!this.findInput.value() ? "" : !this.find.matches.length ? "No results"
            : `${this.find.index < 0 ? "?" : this.find.index + 1}/${this.find.matches.length}${this.find.matches.length >= 10000 ? "+" : ""}`))
        .child(button("files-find-case", "Aa", cx => { this.find.caseSensitive = !this.find.caseSensitive; this.search(true); cx.notify(); },
          this.find.caseSensitive ? t.foreground : t.dim))
        .child(button("files-find-prev", "↑", cx => { this.step(-1); this.code?.focus(); cx.notify(); }))
        .child(button("files-find-next", "↓", cx => { this.step(1); this.code?.focus(); cx.notify(); }))
        .child(button("files-find-close", "✕", cx => { this.closeFind(); cx.notify(); }))))
      .when(Boolean(this.file), el => el.child(this.code
        // Copy on select, like terminals: a mouse release inside the editor copies a new selection.
        ? div().id("files-editor").flex_1().min_h(0).flex().flex_col()
            .on_window_mouse_up("left", (e, cx) => this.copySelection(e, cx))
            .child(Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0))
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")))
      .when(Boolean(this.menu) && !this.file, el => el.child(this.menuView(t)));
  }
}
