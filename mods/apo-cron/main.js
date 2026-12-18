// Cron panel: the herdr-cron jobs on this PC, their next run and recent results.
// Data comes from the herdr-cron program's own JSON commands; this panel keeps no state of its own.
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, checking, layout, window } from "herdr";
import { exeFrom, parse, when, until, took, runsOf, STATUS } from "./lib.js";

function hidden(node) { // is our column closed in this layout?
  if (node?.id === "cron-panel") return Boolean(node.hidden);
  return (node?.children ?? []).some(hidden);
}

function btn(t, id, label, onClick, disabled) {
  return div().id(id).flex_none().h(26).px(8).flex().items_center().rounded(6).text_size(12)
    .bg(t.surface).text_color(disabled ? t.dim : t.muted).border_1().border_color(t.border)
    .when(!disabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click(onClick))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(label);
}

export default class Cron extends View {
  init(_props, cx) {
    this.jobs = null; this.runs = []; this.daemon = null; this.error = null; this.note = null;
    this.open = {}; this.busy = false;
    if (checking()) return;
    this.reload(cx);
    cx.timer.every(15000, cx => { if (window()?.visible !== false && !hidden(layout())) this.reload(cx); });
  }

  async cron(args) {
    if (!this.exe) {
      this.exe = exeFrom((await exec("herdr", ["plugin", "list", "--json"])).stdout);
      if (!this.exe) return { error: "The herdr-cron plugin isn't installed." };
    }
    try { return parse(await exec(this.exe, args)); }
    catch (e) { this.exe = null; return { error: String(e?.message ?? e) }; } // moved by an update: look again next time
  }

  reload(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async cx => {
      try {
        const jobs = await this.cron(["job", "list"]);
        const runs = jobs.error ? jobs : await this.cron(["run", "list", "--status", "all", "--limit", "50"]);
        this.error = jobs.error ?? runs.error ?? null;
        if (jobs.result) { this.jobs = jobs.result.jobs; this.daemon = jobs.result.daemon?.status; }
        if (runs.result) this.runs = runs.result.runs;
      } catch (e) { this.error = String(e?.message ?? e); }
      this.loading = false; cx.notify();
    });
  }

  act(cx, args, done) {
    if (this.busy) return;
    this.busy = true; this.note = null; cx.notify();
    cx.spawn(async cx => {
      let r;
      try { r = await this.cron(args); } catch (e) { r = { error: String(e?.message ?? e) }; }
      this.busy = false; this.note = r.error ?? done;
      this.reload(cx); cx.notify();
    });
  }

  render() {
    const t = theme(), stopped = this.daemon && this.daemon !== "running";
    return v_flex().id("cron-root").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .rounded(10).bg(t.background).border_1().border_color(t.border)
      .child(h_flex().h(42).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Cron jobs"))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(stopped ? t.blocked : t.dim)
          .child(this.daemon ? `scheduler ${this.daemon}` : "Loading…"))
        .child(btn(t, "cron-refresh", "⟳", (_e, cx) => this.reload(cx))))
      .child(v_flex().id("cron-body").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10)
        .when(Boolean(this.error), el => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
        .when(Boolean(stopped), el => el.child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12).text_color(t.blocked).child("Nothing will run until the scheduler starts."))
          .child(btn(t, "cron-start", "Start", (_e, cx) => this.act(cx, ["daemon", "--detach"], "Scheduler started."), this.busy))))
        .when(Boolean(this.note), el => el.child(div().text_size(12).text_color(t.muted).child(this.note)))
        .when(this.jobs?.length === 0, el => el.child(div().text_color(t.muted).child("No jobs yet.")))
        .children((this.jobs ?? []).map(j => this.job(t, j, stopped))));
  }

  job(t, j, stopped) {
    const runs = runsOf(this.runs, j.id), running = runs[0]?.status === "running";
    return v_flex().id(`cron-j-${j.id}`).flex_none().p(10).gap(6).rounded(8).bg(t.surface).border_1().border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).flex_none().rounded(4).bg(running ? t.working : j.enabled ? t.done : t.dim))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(j.name || j.id)))
      .child(div().text_size(12).text_color(j.enabled ? t.muted : t.dim).child(running ? "Running now"
        : !j.enabled ? (j.consecutiveFailures >= 3 ? "Off after repeated failures" : "Paused")
        : `Next: ${when(j.nextRunAt)} (${until(j.nextRunAt)})`))
      .children(runs.map(r => this.run(t, r)))
      .when(!runs.length, el => el.child(div().text_size(12).text_color(t.dim).child("No runs yet")))
      .child(h_flex().gap(6).pt(2)
        .child(btn(t, `cron-run-${j.id}`, "Run now", (_e, cx) => this.act(cx, ["job", "run", j.id], `Started ${j.name || j.id}.`), this.busy || running || stopped))
        .child(j.enabled
          ? btn(t, `cron-pause-${j.id}`, "Pause", (_e, cx) => this.act(cx, ["job", "pause", j.id], `Paused ${j.name || j.id}.`), this.busy)
          : btn(t, `cron-resume-${j.id}`, "Resume", (_e, cx) => this.act(cx, ["job", "resume", j.id], `Resumed ${j.name || j.id}.`), this.busy)));
  }

  run(t, r) { // one past run; click for what the agent said
    const [icon, color, word] = STATUS[r.status] ?? ["·", "dim", r.status];
    const text = [r.reason, r.outputExcerpt].filter(Boolean).join("\n"), open = this.open[r.runId];
    return v_flex().gap(4)
      .child(h_flex().id(`cron-r-${r.runId}`).h(24).px(6).gap(8).items_center().rounded(6).text_size(12)
        .when(Boolean(text), el => el.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.open[r.runId] = !open; cx.notify(); }))
        .child(div().w(12).flex_none().text_color(t[color]).child(icon))
        .child(div().flex_1().min_w(0).truncate().child(`${when(r.startedAt ?? r.scheduledAt)} · ${word}`))
        .child(div().flex_none().text_color(t.dim).child(`${took(r.durationSec)}${text ? (open ? " ▾" : " ▸") : ""}`)))
      .when(Boolean(open && text), el => el.child(div().px(8).py(6).rounded(6).bg(t.background).text_size(12).text_color(t.muted).child(text)));
  }
}
