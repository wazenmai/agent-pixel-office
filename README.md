# Agent Pixel Office for Herdr

A [Herdr](https://herdr.dev) layout: a pixel-art office above your terminals where every coding agent is a chibi coworker, plus a side panel that does real work: an editable file browser, a sideways-scrolling diff viewer, a PR/CI panel that turns failing checks and review comments into a prompt for a new agent, and optional Media and Cron panels.

![Agent Pixel Office](preview.png)

## Changelog

One line per change, newest first.

<!-- Format: add a line "YYYY-MM-DD  One-line summary" at the top of the box. No links or bold inside it; details go in RECIPE.md. -->

```text
2026-12-18  🎉 First release: the pixel office plus the Files, Changes, PR/CI, Media and Cron panels.
```

## What it adds

It builds on [herdr-office](https://github.com/DustyPolk/herdr-office) by DustyPolk (same office and pixel art) and adds:

- remote agents at real desks with a machine badge, instead of a video call
- a name pill under each coworker: its program's logo and Claude account name
- usage-limited agents go on break ("⏳ 8pm") instead of setting off the fire alarm
- Claude Code's in-process subagents as interns, background shells as a "$_" badge on the monitor
- a clickable clock alarm, desks that re-pack when agents leave, a rarer pizza party
- Files: edit and save (local and remote), find, delete with undo, copy paths
- Changes: pin a repo per space, scroll diffs sideways
- PR/CI: checks, reviews and worktrees for the focused space, with **Fix with agent**
- Media (optional, Windows): preview and stream videos, images, audio and HTML from remote machines in mpv
- Cron (optional, Windows): the herdr-cron jobs on this PC

## Install

Ask the agent in your Herdr window:

> Add the layout herdr.dev/layouts/wazenmai/agent-pixel-office

It reads [RECIPE.md](RECIPE.md), asks whether you want Media, and adds Cron only on Windows.

By hand:

1. Copy `layouts/agent-pixel-office.json` and `layouts/agent-pixel-office.svg` into `~/.config/herdr-app/layouts/`.
2. Copy the folders in `mods/` into `~/.config/herdr-app/mods/`. Leave out `apo-media` or `apo-cron` if you don't want them, and edit the layout as described in RECIPE.md under "Installing the optional parts".
3. Merge `keys.json` into your `~/.config/herdr-app/keys.json`.
4. Run `herdr-app check ~/.config/herdr-app/mods/<name>` for each mod, then `herdr-app do layout.switch --name agent-pixel-office`.

`ctrl-shift-l` switches back to your previous layout.

## Keys (while this layout is shown)

| Key | Does |
| --- | --- |
| `ctrl-shift-i` | hide / show the office |
| `ctrl-shift-m` | Media |
| `ctrl-shift-g` | PR/CI |
| `ctrl-shift-j` | Cron |
| `ctrl-f` / `f3` / `shift-f3` | find in the Files editor |

## What it runs and reads

- **Office**: `hc read` on blocked agents (to spot usage limits) and `pwsh` to find which Claude account each local agent uses (from `~/.claude*/`). It shows those account names on screen, so mind screenshots and screen shares. Weather is off; nothing contacts the network.
- **Files / Changes**: `git`, plus `sh` or `powershell` to save, delete and restore files.
- **PR/CI**: `git` and `gh` (GitHub). It never commits, pushes or launches anything until you click **Launch**.
- **Media**: `ssh` tunnels and a small Python HTTP server on remote machines (127.0.0.1 only, random token, exits after 30 minutes idle), `mpv`, `ffmpeg`, `python`.
- **Cron**: the `herdr-cron` plugin of the terminal `herdr`.

Made and used on Windows 11; macOS and Linux are untested.

## Credits

Office scene and sprites: [herdr-office](https://github.com/DustyPolk/herdr-office) by DustyPolk (MIT), drawn with [PixelLab](https://pixellab.ai). `apo-tabs`, `apo-files` and `apo-changes` started as clones of Herdr's own `tabs`, `files` and `changes` mods.
