# Agent Pixel Office

A pixel-art office strip above your terminals where every coding agent is a chibi coworker, plus a working side panel: an editable file browser, a git diff viewer, a pull request / CI panel that can hand failing checks to a fresh agent, and two optional extras, a media previewer and a cron-job panel. It grew out of [herdr-office](https://github.com/DustyPolk/herdr-office): same office and art, with remote agents at real desks, account names under each coworker, usage-limited agents on break, in-process subagents as interns, a clock alarm, and a calmer pizza party.

![Agent Pixel Office](preview.png)

## What you see

Left to right: Herdr's sidebar (268px, spaces list only), then the work column. Top to bottom in the work column:

- **Tab bar**, 42px (`apo-tabs`, a clone of Herdr's `tabs` 0.1.20). Tabs on the left; on the right `+`, **Files**, **Changes**, **PR/CI**, **Cron** (only when the `cron-panel` block exists), and on Windows the minimize / maximize / close buttons, since the system title bar is off (`"titlebar": "none"`).
- **The office**, 250px tall by default, resizable from 170 to 520px (`pixel-office`).
- **The body**, padded 8px with 8px gaps: the active tab's terminals, then up to three side columns, all hidden until opened:
  - `panel`, 368px (280–1600px): a stack of **Files**, **Media** and **Changes**. Files and Media share one header switch `[Files | Media]`.
  - `pr-ci-panel`, 380px (280–900px): **PR/CI**.
  - `cron-panel`, 360px (280–900px): **Cron**.
- **Status bar**, 28px (Herdr's `workspace-status`).

The layout has no theme of its own: colors come from the person's Herdr theme, except the office (its own pastel palette) and the Files editor (fixed GitHub Dark syntax colors).

### The office

The office is the herdr-office scene: cream wall `#f8ecdb`, wainscot `#f0dcc2`, wood floor `#dcae7e`, windows whose sky follows the hour, pictures with brass plates ("SHIP IT", "LGTM", "BE KIND TO YOUR AGENTS"), hanging plants, a DAYS SINCE LAST INCIDENT sign, an EMPLOYEE OF THE MONTH portrait, a cat-shaped clock, a whiteboard, a door with an EXIT sign, a fig, a row of pastel desks, a kitchen (coffee counter, water cooler, couch), a lamp, a cat tree and a monstera. Wider strips fill the wall with more furniture. At least 3 desks; past 6 agents a second row appears. Eight coworkers (Berry, Biscuit, Jazz, Kuma, Mochi, Plum, Pops, Ribbit), 49 kinds of animal interns, and a cat.

What differs from herdr-office:

- **Every agent gets a desk, remote ones too.** There is no REMOTE video call. A remote agent (address `machine/tN`) sits, walks and naps like a local one; its desk nameplate carries a small dark badge with the machine name, colored per machine from `#2b3a55 #1f4d45 #3b2f5c #5a2a3a #2a4a6b #4a3b1f #33473a #3a3f4b` (hash of the name).
- **A name pill under each coworker's feet**: the program's logo (`a.program.icon`, so Claude Code and Codex are told apart anywhere in the room) followed by the Claude account the agent is logged in as, the email without `@…`, at most 10 characters (else 9 + "…"), text size 10, pill 14px tall. The focused agent's pill is cream `#fff6dd` with bold `#5b4a5e` text. An agent with no known account gets a logo-only pill.
- **A larger clock** (1.2x) with an **alarm**: a gold tag "⏰ HH:MM · Nm" in `#f6d98a` left of the clock while it's set.
- **Background shells**: a tiny dark "$_" terminal with a blinking cursor (and "×n") on the monitor's top-right corner; its tooltip lists the commands. The whiteboard adds `SHELLS n` and switches to two columns past 5 rows, with its heart and star stickers moved to the top edge.

### The side panels

- **Files** (`apo-files`, a clone of Herdr's `files` 0.1.20). A path bar (↑ parent, an editable path, ⌂ back to the pane's folder) over a tree of the focused pane's folder, with git marks (A green, D/U red, others amber). Clicking a folder enters it; its chevron expands it in place. Opening a file shows an editor: **Save**, **Wrap**, **Copy path** in the header, ● on rows with unsaved edits, and a find bar.
- **Media** (`apo-media`, optional). A browser of the same folder (or a Docker container on a remote machine) listing folders, then videos, images, audio and HTML pages (◇). Footer toggle `Name A→Z` / `Newest first`. Selecting a video shows a poster frame (as wide as the panel, height min(16:9, panel height − 360), at least 120) and a transport row: |◀ ▶ ▶| frame step, a playhead slider, `m:ss.mmm`, the frame number and speed 0.25x–2x. HTML pages get **Open in browser** and **Copy page URL**.
- **Changes** (`apo-changes`, a clone of Herdr's `changes` 0.1.20). Herdr's changed-files list and diff, plus a folder row: a folder box, `pinned ×`, and a `▾` menu with "Follow focused pane", RECENT repos and REPOS IN the pane's folder.
- **PR/CI** (`apo-pr-ci`). For the focused space: the branch, its open pull request (or, with no PR, the newest Actions run per workflow), each check as ✓ ✗ ⟳ – ⊘, and the review state (approved / changes requested / review required). When the repo has more than one worktree, a **Worktree** chip row sits under the header: main checkout first, then by newest commit, each with its age; ● marks the focused pane's own checkout. **Fix with agent** opens an editable prompt and **Launch**.
- **Cron** (`apo-cron`, optional, Windows). The herdr-cron jobs on this PC: each job's next run and last 5 runs (click one for its result), **Run now**, **Pause** / **Resume**, and **Start** when the scheduler is stopped.

## How it behaves

### Agents in the office

- **working**: sits at the desk typing, code lines moving on the screen.
- **idle**: walks to the water cooler with a cup and small talk; after 10 minutes idle, naps on the couch (2 seats) with "zZz".
- **blocked**: stands and waves with a blinking "!"; after 5 minutes, a siren, the room pulses red and the agent yells "HELP!!". The incident sign resets to a blinking red 0.
- **Usage limit = on break, not blocked.** A blocked agent's screen is read (`hc read --lines 0 <address>`, again every 60 s while blocked). If its last 14 lines match `/usage limit reached|hit your [^\n]*limit|limit resets/i`, it's drawn as idle with a "⏳ 8pm" bubble (the reset time from the screen), counted ON BREAK, with no hand-up, no HELP!! and no incident reset. Herdr's own "needs you" signals are unchanged.
- **done**: jumps with ✓, desk bell "ding!", confetti until you look.
- **Arrivals / departures**: walks in through the door; leaves carrying a box.
- **Desks re-pack**: when agents leave, anyone sitting past `max(3, agent count)` moves to the lowest free desk, so 3 agents never hold 5 desks.
- **Interns**: subagents started with `hc run`, plus Claude Code's in-process subagents (from the terminal's `records`, ids starting with "a"), sit on stools in front of their parent's desk. Up to 3 show, then "+N". Other `records` entries are background shells: the "$_" badge, not interns.
- **Pizza party**: when 6 agents finish within 10 minutes, a courier brings pizza; for 5 minutes idle agents gather at the counter. At most one party an hour.
- **Hover** shows a 💭 cloud with the terminal title. **Click** a person or desk to focus their pane; click an intern to peek at it.
- **Account names** refresh when the set of agents changes and every 3 minutes. If one can't be found, the last known name stays.
- Night dimming, seasons (Halloween, December tree and string lights, New Year and Valentine's banners), the cat, the vacuum and the fish are as in herdr-office. Weather is off.

### Clock alarm

Click the clock for a menu (5m … 2h, Cancel). When it's due, it notifies (warning) and plays the "blocked" sound every 10 s for 2 minutes while the clock and tag flash red; click the clock to stop. It survives reloads. From a terminal: `herdr-app do pixel-office.alarm-20`, `pixel-office.alarm-off`, `pixel-office.alarm` (toggle the menu).

### Panels and keys

- **Files** button opens the panel on whichever half (Files or Media) was used last. Whether the panel is open, and on which half, is remembered per space.
- **Files editor**: `ctrl-s` or **Save** writes the file. Local files use a check-and-write; remote files are written through a temp file beside the original after comparing `cksum` with the one taken at open. If the file changed on disk, the panel offers Reload / Overwrite. CRLF stays CRLF. Files over 400k characters open read-only.
  - `ctrl-f` opens find (prefilled with a one-line selection), `enter` / `f3` next, `shift-enter` / `shift-f3` previous, `esc` closes, "Aa" toggles case. No match highlighting; the match is selected.
  - Selecting text in the editor copies it (unless settings.json has `copy_on_select: false`).
  - **Wrap** toggles soft wrap (remembered).
  - Hovering a tree row shows **Delete**: the item moves to a trash folder on the same machine (`${XDG_DATA_HOME:-~/.local/share}/herdr-trash/` on Unix, `%LOCALAPPDATA%\herdr-trash\` or `<drive>:\.herdr-trash` on Windows). A banner offers **Undo** (`ctrl-z` in the file list restores the newest; a stack of 50, in memory). Trash older than 7 days is purged on the next delete.
  - Right-click a row: **Copy path**, **Copy relative path**, **Copy file/folder name**.
- **Changes**: the diff scrolls both ways: wheel = vertical, `shift`+wheel or a trackpad = horizontal, with its own draggable scrollbars. Enter a folder in the folder box to pin it for this space; an empty box or the pane's own folder unpins.
- **Media**: clicking a video plays it in mpv, streamed over HTTP through an ssh tunnel for remote files, never downloaded. Dragging the slider scrubs keyframes; releasing seeks exactly. Before playback, releasing opens mpv paused on that frame. Ctrl-click a video, image or audio path printed in a terminal to open it in the panel (`mod.json` `link_handlers`). Closing the panel, switching layout or quitting closes mpv. **Stop** ends the remote server and tunnel.
- **PR/CI**: **Fix with agent** collects failing-check log excerpts (from the failure start to just after the last error, ≤120 lines; job and step names when logs have expired), each reviewer's latest verdict with text, and unresolved review threads, into a prompt capped at 20,000 characters. The prompt tells the agent not to commit or push. **Launch** opens a background tab in that checkout running the agent command (default `claude`, remembered). Nothing runs on its own. Links open only if they're https.
- **Cron**: refreshes every 15 s while open.

| Key (while this layout is shown) | Does |
| --- | --- |
| `ctrl-shift-i` | hide / show the office strip |
| `ctrl-shift-m` | open / close the Media half of the panel |
| `ctrl-shift-g` | open / close PR/CI |
| `ctrl-shift-j` | open / close Cron |
| `ctrl-f`, `f3`, `shift-f3` (in Files) | find, next, previous |

## Built from

- **`layouts/agent-pixel-office.json`**, root `title: "Agent Pixel Office"`, `"titlebar": "none"`, `traffic_lights: [12, 16]`, `terminal_padding: [14, 12]`, `link_handlers: ["apo-media"]`, `preview: "layouts/agent-pixel-office.svg"`. Tree:

  ```
  root row
  ├─ sidebar column 268px (44–480): brand (workspace-chrome, 46px) · sidebar-lists [spaces] · sidebar-footer (workspace-chrome {footer:true}, 69px)
  └─ work column
     ├─ tabs        apo-tabs, 42px
     ├─ office      pixel-office, 250px (170–520)
     ├─ work-body row (padding 8, gap 8)
     │  ├─ body-pr-ci row (gap 8)
     │  │  ├─ body-files row (gap 8)
     │  │  │  ├─ main      { tab: active } with pane frames
     │  │  │  └─ panel     column 368px (280–1600), hidden
     │  │  │     └─ panel-body stack, active "files": files (apo-files) · media (apo-media) · changes (apo-changes)
     │  │  └─ pr-ci-panel apo-pr-ci, 380px (280–900), hidden
     │  └─ cron-panel     apo-cron, 360px (280–900), hidden
     └─ status      workspace-status, 28px
  ```

  Shipped mods used: `workspace-chrome`, `spaces`, `pane`, `workspace-status`, plus `mods/files/*.svg`, `mods/changes/*.svg` and `mods/agents` icons for buttons and logos.
- **`mods/pixel-office/`**: herdr-office's `main.js`, `decor.js`, `art.js`, `sprites.js` and `assets/` (PixelLab sprites, MIT). Reads `agents()`, `terminals()` (including the `records` field for in-process subagents and shells), `spaces()`, `panes()`, `shared("space.icons")` / `shared("space.colors")`. Runs `hc read` (usage limits, account fallback), `hc get <t> --json` (shell pid) and `pwsh` with an inline script that walks the process tree to a pid with `~/.claude*/sessions/<pid>.json` and reads that config dir's `.claude.json` `emailAddress`. Commands via `nextCommand()`: `alarm`, `alarm-off`, `alarm-<minutes>`. `WEATHER = false`.
- **`mods/apo-tabs/`**: the tab bar. Reads `shared("workspace.panels")` (default `["files", "changes"]`) and the layout tree for `panel-body`, `media`, `pr-ci-panel` and `cron-panel`; runs `layout.select` / `show` / `hide` / `toggle`. Per-space panel state in its localStorage (`panels`, `files-view`). Command `media` (from `ctrl-shift-m`).
- **`mods/apo-files/`**: runs `git` (marks), `sh` on Unix/remote and `powershell` on local Windows (save, trash, restore). `filesMedia()` draws the `[Files | Media]` switch; the same function is copied into `apo-media` because mods can't import across folders. Commands `find`, `find-next`, `find-prev`. Shared state `apo.files-media.folders`.
- **`mods/apo-changes/`**: runs `git` with `--no-optional-locks`. Shared state `apo-changes.pins`, `apo-changes.recent`.
- **`mods/apo-media/`** (optional): `main.js` (panel), `link.js` (`handleLink` for Ctrl-click), `stream.js` (remote server + tunnel), `player.js` (client for the player bridge), `herdr-media-serve.py` (Python 3 stdlib HTTP server for the remote machine), `player-bridge.py` (local, runs mpv). Runs `ssh -N -L`, `sh`, `python3` (remote), `python`, `ffmpeg` / `ffprobe` (posters, GIFs), `curl` and `powershell` (local folder listing, opening local HTML). Thumbnails in `data/media-cache/` (capped at 300 MB).
- **`mods/apo-pr-ci/`**: `lib.js` (pure helpers), `gh.js` (git on the space's machine with `on`; `gh` always on this PC with `-R owner/repo`), `main.js`. If the active `gh` account can't see a repo, it tries the other logged-in accounts by running `python -c` to set `GH_TOKEN` for that one `gh` process (it never runs `gh auth switch`). Tests: `node --test mods/apo-pr-ci/lib.test.mjs mods/apo-pr-ci/gh.test.mjs`.
- **`mods/apo-cron/`** (optional): finds the `huketo.herdr-cron` plugin via `herdr plugin list --json` and calls `<plugin>\bin\herdr-cron.exe` JSON commands. Tests: `node --test mods/apo-cron/lib.test.mjs`.
- **`keys.json`**: a `layout:agent-pixel-office` section (`ctrl-shift-i`, `ctrl-shift-m`, `ctrl-shift-g`, `ctrl-shift-j`) and `mod:apo-files` (`ctrl-f`, `f3`, `shift-f3`).

## Installing the optional parts

Ask the person before installing whether they want **Media**, and install **Cron** only on Windows (and only if they use herdr-cron). For each part left out:

- **Media**: don't copy `mods/apo-media/`; delete the `media` block from the `panel-body` stack and remove `"apo-media"` from the root's `link_handlers` (leave `[]`). The Files header then shows a plain "Files" title, and `ctrl-shift-m` does nothing.
- **Cron**: don't copy `mods/apo-cron/`; delete the `cron-panel` block. `work-body` then has only `body-pr-ci`; leave that nesting as it is. The Cron button disappears on its own.

Requirements by part:

- **Office**: Herdr desktop app with `hc`. Account names need `pwsh` (PowerShell 7) for local agents; without it, the name is taken from an email printed in the bottom 8 lines of the agent's screen (e.g. by a status line), else the pill shows only the logo.
- **PR/CI**: `git`, and `gh` logged in on this PC. `python` only for the multi-account fallback.
- **Media**: Windows on the local side (the player bridge uses a Windows named pipe and job object), `mpv` (on PATH, in `C:\Program Files\MPV Player\` or `C:\Program Files\mpv\`, `%LOCALAPPDATA%\Programs\mpv\`, or set `HERDR_MEDIA_MPV`), local `python`, `ffmpeg`, `ssh`; on remote machines `python3` and `sh`.
- **Cron**: the terminal `herdr` with the plugin installed (`herdr plugin install huketo/herdr-cron`, which builds with Go). On Windows, copy the plugin's `bin\herdr-cron` to `bin\herdr-cron.exe` beside it: its daemon can't relaunch itself without the extension, and the panel calls the `.exe`. Redo this after a plugin update.

## Watch out

- **Network and programs.** Media runs a small HTTP server on remote machines (`~/.local/share/herdr-media/herdr-media-serve.py`, bound to 127.0.0.1 only, random token, exits after 30 minutes idle) and an ssh tunnel to it, both as hidden hc terminals (`<machine>/herdr-media`, `herdr-media-tunnel-<machine>`), plus the local `herdr-media-player`. The server serves only allowed folders: `~` and `/tmp` by default; per machine, list others one per line in `~/.local/share/herdr-media/roots`. PR/CI talks to GitHub through `gh`. The office reads every agent's screen while it's blocked and reads `~/.claude*/` config files to find account emails. The office shows those account names on screen, so mind screenshots and screen shares.
- **Nested side columns are deliberate.** `work-body` → `body-pr-ci` → `body-files` exists because, in Herdr 0.1.21, the border between two fixed-px siblings resizes the earlier one relative to a left edge that moves, so dragging Files|Media made Files run away to its widest. With a flexible node on each border's left, every border resizes the panel on its right. Don't flatten these rows.
- **Media can't be its own column.** It shares the `panel-body` stack with Files so the tab bar has one Files button; `apo-tabs` treats Files and Media as one panel only when `panel-body` has a `media` child.
- **Mods can't import each other's files.** `filesMedia()` and `location()` are duplicated on purpose. A new mod folder needs `mod.json` written before `main.js`, or Herdr docks it with the default place.
- The built-in Editor swallows `ctrl-f`, so find comes through `keys.json` `mod:apo-files` → `nextCommand()`. It draws its selection only while focused, so `enter` in the find box moves focus into the editor.
- **The `records` field is undocumented** (from `hc get <t> --json`). If an update renames it, in-process subagents and shells stop showing; `hc run` interns still work.
- Remote file saves pass text as argv chunks (30k characters, 8 per call) to a temp file beside the original. Very large remote files are slow to save.
- `herdr-app check` renders with no agents; try the office with real agents running.
- Built and used on Windows 11. macOS and Linux are untested: the office, Files, Changes and PR/CI are written to work there; Media's player and Cron are Windows-only.

## Done when

- `herdr-app check` passes for each copied mod, and `herdr-app do layout.switch --name agent-pixel-office` shows the office strip with the tab bar above and the terminals below.
- A working Claude Code agent sits typing at a desk, and its name pill shows the Claude logo and the account name.
- An agent on a remote machine sits at a desk whose nameplate has its machine badge.
- A blocked agent showing "You've hit your limit · resets 8pm" sits on break with "⏳ 8pm", and the incident sign doesn't reset.
- Clicking the clock and choosing 5m shows the gold "⏰" tag; 5 minutes later the clock flashes red and the sound plays.
- **Files** opens the panel; opening a file, editing and pressing `ctrl-s` saves it; `ctrl-f` finds text; deleting a file and pressing `ctrl-z` brings it back.
- **Changes** shows the diff, and `shift`+wheel scrolls it sideways.
- In a repo with a pull request, `ctrl-shift-g` opens PR/CI with its checks; **Fix with agent** shows a prompt, and **Launch** opens a new background tab running the agent.
- With Media installed: the `[Files | Media]` switch flips the panel; selecting a video shows a poster and ▶ plays it in mpv.
- With Cron installed on Windows: `ctrl-shift-j` lists the herdr-cron jobs and **Run now** runs one.
- `ctrl-shift-i` hides and shows the office strip.
