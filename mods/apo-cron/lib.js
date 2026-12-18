// Pure helpers for the Cron panel. Tests: node --test lib.test.mjs

// `herdr plugin list --json` -> the herdr-cron program, or null when it isn't installed.
export function exeFrom(stdout) {
  let list;
  try { list = JSON.parse(stdout)?.result?.plugins ?? []; } catch { return null; }
  const p = list.find(x => (x.manifest_path ?? "").includes("huketo.herdr-cron"));
  if (!p) return null;
  const root = p.manifest_path.replace(/^\\\\\?\\/, "").replace(/[\\/][^\\/]+$/, "");
  return `${root}\\bin\\herdr-cron.exe`;
}

// One herdr-cron JSON answer -> {result} or {error}.
export function parse(r) {
  try {
    const d = JSON.parse(r.stdout);
    return d.error ? { error: d.error.message } : { result: d.result };
  } catch { return { error: (r.stderr || "herdr-cron gave no answer").trim() }; }
}

const pad = (n) => String(n).padStart(2, "0");
export function when(iso, now = new Date()) {
  if (!iso) return "-";
  const d = new Date(iso), day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(d) - day(now)) / 86400000);
  const name = days === 0 ? "today" : days === 1 ? "tomorrow" : days === -1 ? "yesterday" : `${d.getMonth() + 1}/${d.getDate()}`;
  return `${name} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function until(iso, now = new Date()) {
  const m = Math.round((new Date(iso) - now) / 60000);
  if (!(m > 0)) return "now";
  if (m < 60) return `in ${m}m`;
  if (m < 1440) return `in ${Math.floor(m / 60)}h ${m % 60}m`;
  return `in ${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

export function took(sec) {
  if (sec === null || sec === undefined) return "";
  const s = Math.round(sec);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Newest first, at most `n`, per job.
export function runsOf(runs, id, n = 5) {
  return (runs ?? []).filter(r => r.jobId === id)
    .sort((a, b) => String(b.startedAt ?? b.scheduledAt).localeCompare(String(a.startedAt ?? a.scheduledAt))).slice(0, n);
}

export const STATUS = {
  running: ["⟳", "working", "running"], success: ["✓", "done", "success"], no_op: ["✓", "done", "nothing to do"],
  failure: ["✗", "blocked", "failed"], timeout: ["✗", "blocked", "timed out"], blocked: ["!", "blocked", "needs you"],
  skipped: ["–", "dim", "skipped"], cancelled: ["⊘", "dim", "cancelled"],
};
