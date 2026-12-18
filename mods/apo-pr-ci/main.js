// PR / CI panel: the focused space's branch, its pull request, CI checks and review state.
// "Fix with agent" gathers failing-check logs and review comments into a prompt you can edit,
// then launches a new agent tab (in the background) in that repo. Nothing is sent on its own.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { spaces, panes, focused, exec, run, theme, checking, notify, nextCommand } from "herdr";
import { repoOf, worktreesOf, status, collectFix } from "./gh.js";
import { summarize, hasWork, buildPrompt, safeUrl, needsReload, samePath, pickWorktree, ago } from "./lib.js";

const AGENT_KEY = "pr-ci.agent";
// The worktree picked for a space (an agent may work in a sibling worktree, not the pane's folder).
const pickKey = (loc) => `pr-ci.worktree:${loc.on ?? ""}:${loc.space}`;
const base = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop();

function location() { // as mods/media: the focused pane's folder and machine, and the active space
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { space: space?.id ?? null, cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

function btn(t, id, label, onClick, tip, primary, disabled) {
  return div().id(id).flex_none().h(26).px(8).flex().items_center().rounded(6).text_size(12)
    .bg(primary && !disabled ? t.solid : t.surface).text_color(disabled ? t.dim : primary ? t.solid_foreground : t.muted)
    .border_1().border_color(primary && !disabled ? t.solid : t.border)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(primary ? t.accent : t.hover)).on_click(onClick))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(label);
}

const ICON = { pass: "✓", fail: "✗", pending: "⟳", skipping: "–", cancel: "⊘" };
const REVIEW = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };
const openUrl = (url) => { const u = safeUrl(url); if (u) exec("explorer", [u]).catch(() => null); };

export default class PrCi extends View {
  init(_props, cx) {
    this.agent = InputState.new({ placeholder: "agent command, e.g. claude", value: localStorage.getItem(AGENT_KEY) ?? "claude" });
    this.prompt = TextareaState.new({ rows: 14 });
    this.prompt.set_soft_wrap(true);
    this.seq = 0; this.fix = null; this.note = null;
    if (checking()) return;
    this.reload(cx);
    cx.spawn(async cx => { for (;;) { const c = await nextCommand(); if (c === "refresh") { this.reload(cx); cx.notify(); } } });
  }

  // Fetch everything for the focused space; results from an older request are dropped.
  // The pane's checkout and its sibling worktrees are listed; the one picked (else the pane's) is shown.
  reload(cx) {
    const loc = location(), n = ++this.seq;
    if (this.loc?.space !== loc.space || this.loc?.on !== loc.on) this.worktrees = null; // keep the chips on a refresh
    this.loc = loc;
    this.loading = true; this.error = null; this.repo = null; this.st = null; this.fix = null; this.note = null;
    if (!loc.cwd) { this.loading = false; this.error = "No folder for this space"; this.worktrees = null; return; }
    cx.spawn(async cx => {
      const own = await repoOf(exec, loc.cwd, loc.on);
      if (n !== this.seq) return;
      if (own.error) { this.error = own.error; this.loading = false; this.worktrees = null; cx.notify(); return; }
      const list = await worktreesOf(exec, own.root, loc.on);
      if (n !== this.seq) return;
      this.paneRoot = own.root; this.worktrees = list;
      const path = pickWorktree(list, own.root, localStorage.getItem(pickKey(loc)));
      const repo = samePath(path, own.root) ? own : await repoOf(exec, path, loc.on);
      if (n !== this.seq) return;
      if (repo.error) { this.error = `${base(path)}: ${repo.error}`; this.loading = false; cx.notify(); return; }
      this.repo = repo; cx.notify();
      const st = await status(exec, repo.slug, repo.branch);
      if (n !== this.seq) return;
      if (st.error) this.error = st.error; else this.st = st;
      this.loading = false; cx.notify();
    });
  }

  pick(path, cx) {
    if (this.fix?.collecting) return;
    if (samePath(path, this.paneRoot)) localStorage.removeItem(pickKey(this.loc));
    else localStorage.setItem(pickKey(this.loc), path);
    this.reload(cx); cx.notify();
  }

  startFix(cx) {
    const n = this.seq, repo = this.repo, st = this.st;
    this.fix = { collecting: true }; this.note = null;
    cx.spawn(async cx => {
      const d = await collectFix(exec, repo.slug, st);
      if (n !== this.seq) return;
      const warn = d.warnings.join("\n");
      if (!hasWork(d)) {
        this.fix = null;
        this.note = warn || "Nothing to fix: no failing checks, change requests or open review comments.";
        cx.notify(); return;
      }
      this.note = warn || null;
      this.prompt.set_value(buildPrompt({ slug: repo.slug, branch: repo.branch, pr: st.pr, ...d }));
      this.fix = { ready: true, counts: { checks: d.failing.length, reviews: d.reviews.length, threads: d.threads.length } };
      cx.notify();
    });
  }

  launch(cx) {
    const argv = this.agent.value().trim().split(/\s+/).filter(Boolean);
    const task = this.prompt.value().trim();
    if (!argv.length || !task) { this.note = "Give an agent command and a prompt."; cx.notify(); return; }
    localStorage.setItem(AGENT_KEY, argv.join(" "));
    const pr = this.st?.pr;
    const name = pr ? `fix #${pr.number}` : `fix CI ${this.repo.branch}`;
    run("tab.new", { space: this.loc.space, folder: this.repo.root, argv, task, name, focus: false });
    notify({ title: "Fix agent started", body: `${argv[0]} in a new tab "${name}" (${this.repo.slug})`, level: "success" });
    this.fix = null; this.note = `Started ${argv[0]} in tab "${name}".`;
    cx.notify();
  }

  render(cx) {
    if (!checking() && needsReload(this.loc, location(), Boolean(this.fix))) this.reload(cx);
    const t = theme();
    return v_flex().id("prci-root").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(10).bg(t.background).border_1().border_color(t.border)
      .child(this.header(t))
      .when((this.worktrees?.length ?? 0) > 1 && !this.fix?.ready, el => el.child(this.worktreeBar(t)))
      .child(v_flex().id("prci-body").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10)
        .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
        .when(Boolean(this.repo), el => el.child(this.summary(t)))
        .when(Boolean(this.st) && !this.fix?.ready, el => el.child(this.checks(t)))
        .when(Boolean(this.note), el => el.child(div().text_size(12).text_color(t.muted).child(this.note)))
        .when(Boolean(this.fix?.ready), el => el.child(this.composer(t))))
      .when(Boolean(this.st) && !this.fix?.ready, el => el.child(this.footer(t)));
  }

  header(t) {
    return h_flex().h(42).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().font_semibold().child("PR / CI"))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim)
        .child(this.loading ? "Loading…" : this.loc?.on ?? "this PC"))
      .child(btn(t, "prci-refresh", "⟳", (_e, cx) => { this.reload(cx); cx.notify(); }, "Refresh"));
  }

  // One chip per checkout: branch and last-commit age; ● marks the focused pane's own checkout.
  worktreeBar(t) {
    const shown = this.repo?.root ?? pickWorktree(this.worktrees, this.paneRoot, localStorage.getItem(pickKey(this.loc)));
    return h_flex().id("prci-wts").flex_none().flex_wrap().px(12).py(8).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(11).text_color(t.dim).child("Worktree"))
      .children(this.worktrees.map((w, i) => {
        const on = samePath(w.path, shown), mine = samePath(w.path, this.paneRoot), age = ago(w.at);
        return h_flex().id(`prci-wt-${i}`).flex_none().max_w(260).h(24).px(8).gap(5).items_center().rounded(6).text_size(12)
          .bg(on ? t.solid : t.surface).text_color(on ? t.solid_foreground : t.muted)
          .border_1().border_color(on ? t.solid : t.border)
          .when(!on, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => this.pick(w.path, cx)))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(mine, el => el.child(div().flex_none().text_size(9).child("●")))
          .child(div().min_w(0).truncate().child(w.branch ?? `${base(w.path)} (detached)`))
          .when(Boolean(age), el => el.child(div().flex_none().text_size(10).text_color(on ? t.solid_foreground : t.dim).child(age)));
      }));
  }

  summary(t) {
    const r = this.repo, pr = this.st?.pr;
    return v_flex().gap(4)
      .child(div().truncate().text_size(12).text_color(t.dim).child(`${r.slug} · ${r.branch}`))
      .when(!samePath(r.root, this.paneRoot), el => el.child(div().truncate().text_size(11).text_color(t.dim).child(`in ${r.root}`)))
      .when(Boolean(this.st), el => el.child(pr
        ? div().id("prci-pr").truncate().cursor_pointer().hover(s => s.text_color(t.accent)).on_click(() => openUrl(pr.url))
          .child(`#${pr.number} ${pr.title}`)
        : div().text_color(t.muted).child("No open PR · latest Actions runs")));
  }

  checks(t) {
    const list = this.st.checks, s = summarize(list), rv = this.st.reviewState;
    const color = (b) => b === "pass" ? t.done : b === "fail" ? t.blocked : b === "pending" ? t.working : t.dim;
    return v_flex().gap(6)
      .child(div().text_size(12).text_color(t.dim).child(list.length
        ? `Checks: ${s.pass} passed · ${s.fail} failed · ${s.pending} running` : "No checks on this branch"))
      .children(list.map((c, i) => h_flex().id(`prci-c-${i}`).h(26).flex_none().px(8).gap(8).items_center().rounded(6)
        .cursor_pointer().hover(st => st.bg(t.hover)).on_click(() => c.link && openUrl(c.link))
        .child(div().w(14).flex_none().text_color(color(c.bucket)).child(ICON[c.bucket] ?? "·"))
        .child(div().flex_1().min_w(0).truncate().child(c.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(c.state ?? ""))))
      .when(Boolean(this.st.pr), el => el.child(div().pt(4).text_size(12)
        .text_color(rv === "CHANGES_REQUESTED" ? t.blocked : rv === "APPROVED" ? t.done : t.dim)
        .child(`Review: ${REVIEW[rv] ?? "none yet"}`)));
  }

  footer(t) {
    const s = summarize(this.st.checks);
    const can = s.fail > 0 || Boolean(this.st.pr);
    const label = this.fix?.collecting ? "Collecting…" : can ? "Fix with agent" : "Nothing to fix";
    return h_flex().flex_none().px(12).py(10).gap(8).items_center().border_t(1).border_color(t.border)
      .child(div().flex_1().text_size(11).text_color(t.dim).child(can ? "Gathers failures and review comments into a prompt" : ""))
      .child(btn(t, "prci-fix", label, (_e, cx) => this.startFix(cx), null, true, !can || Boolean(this.fix?.collecting)));
  }

  composer(t) {
    const c = this.fix.counts;
    return v_flex().gap(8)
      .child(div().text_size(12).text_color(t.dim)
        .child(`${c.checks} failing check${c.checks === 1 ? "" : "s"} · ${c.reviews} review${c.reviews === 1 ? "" : "s"} · ${c.threads} open comment${c.threads === 1 ? "" : "s"} — edit the prompt, then Launch`))
      .child(div().id("prci-prompt").min_h(220).p(6).rounded(7).border_1().border_color(t.border).bg(t.surface)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.prompt).w_full().text_size(12).text_color(t.foreground)))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_none().text_size(12).text_color(t.dim).child("Agent"))
        .child(div().id("prci-agent").flex_1().min_w(0).h(28).px(8).flex().items_center().rounded(7).border_1().border_color(t.border).bg(t.surface)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.agent).h_full().text_size(12).text_color(t.foreground))))
      .child(h_flex().gap(6).justify_end()
        .child(btn(t, "prci-cancel", "Cancel", (_e, cx) => { this.fix = null; cx.notify(); }))
        .child(btn(t, "prci-launch", "Launch", (_e, cx) => this.launch(cx), "Open a new tab in this space running the agent", true)));
  }
}
