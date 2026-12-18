// Pure helpers for the PR / CI panel: no herdr or gpui imports, so node --test can load it.

export const MAX_PROMPT = 20000;
const TRUNC = "\n… (log truncated, see the link for the full log)";

/** GitHub owner/repo from a git remote URL (ssh, scp-style or https), else null. */
export function parseRemote(url) {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?\s*$/.exec(url ?? "");
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** The Actions run id in a check link (…/actions/runs/<id>[/job/<jid>]), else null. */
export function runIdFromLink(link) {
  const m = /\/actions\/runs\/(\d+)/.exec(link ?? "");
  return m ? m[1] : null;
}

export function tailLines(text, n = 80) {
  const lines = (text ?? "").replace(/\s+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

const PREFIX = /^[^\t\n]*\t[^\t\n]*\t\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const MARK = /##\[error\]|^FAILED\b|^E +\S|Error\b|\berror:|^not ok\b|✖|\bFAIL\b/;
const START = /={3,} FAILURES ={3,}|##\[error\]|^not ok\b|Traceback \(most recent call last\)|✖ failing tests/;

/** The part of a GitHub Actions log that shows the failure: prefixes stripped, the lines
 *  up to just after the last error marker (cleanup after it dropped), at most `max` lines;
 *  the tail when no marker is found. */
export function errorExcerpt(raw, max = 120) {
  const lines = (raw ?? "").replace(/\s+$/, "").split("\n").map((l) => l.replace(PREFIX, ""));
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (MARK.test(lines[i])) { end = i; break; }
  if (end < 0) return lines.slice(-max).join("\n");
  const stop = Math.min(lines.length, end + 4);
  let start = Math.max(0, stop - max);
  for (let i = start; i < end; i++) if (START.test(lines[i])) { start = i; break; }
  return lines.slice(start, stop).join("\n");
}

export function summarize(checks) {
  const s = { pass: 0, fail: 0, pending: 0 };
  for (const c of checks) if (c.bucket in s) s[c.bucket]++;
  return s;
}

export function hasWork(d) {
  return d.failing.length > 0 || d.reviews.length > 0 || d.threads.length > 0;
}

function header(d) {
  const where = d.pr
    ? `pull request #${d.pr.number} "${d.pr.title}" (${d.pr.url})`
    : `branch ${d.branch} (no open pull request)`;
  return `In ${d.slug}, ${where} on branch ${d.branch} needs fixes.\n`;
}

function reviewPart(d) {
  let out = "";
  if (d.reviews.length) {
    out += "\n## Code review\n";
    for (const r of d.reviews) out += `\n- ${r.author} (${r.state}):\n${indent(r.body)}\n`;
  }
  if (d.threads.length) {
    out += "\n## Unresolved review comments\n";
    for (const t of d.threads) {
      out += `\n- ${t.path}${t.line != null ? `:${t.line}` : ""}\n`;
      for (const c of t.comments) out += `${indent(`${c.author}: ${c.body}`)}\n`;
    }
  }
  return out;
}

const INSTRUCTIONS =
  "\n## What to do\n" +
  "1. Read the repo's CLAUDE.md / AGENTS.md and recent commits first (git log -10) to understand the change.\n" +
  "2. Fix every failing check and address every review comment above.\n" +
  "3. Run the relevant tests or checks locally to confirm.\n" +
  "4. Do not commit or push. Leave the changes for me to review, and summarise what you changed.\n";

function indent(s) {
  return (s ?? "").split("\n").map((l) => `  ${l}`).join("\n");
}

function checksPart(failing, logBudget) {
  if (!failing.length) return "";
  const per = Math.max(0, Math.floor(logBudget / failing.length));
  let out = "\n## Failing CI checks\n";
  for (const f of failing) {
    let log = f.log ?? "";
    if (log.length > per) log = "…" + log.slice(log.length - Math.max(0, per - TRUNC.length - 1)) + TRUNC;
    out += `\n### ${f.name}\n${f.link}\n`;
    if (log) out += "```\n" + log + "\n```\n";
  }
  return out;
}

/** The first message for the fix agent; never longer than MAX_PROMPT. */
export function buildPrompt(d) {
  const fixed = header(d) + reviewPart(d) + INSTRUCTIONS;
  const overhead = d.failing.reduce((n, f) => n + f.name.length + (f.link ?? "").length + 30, 40);
  let checks = checksPart(d.failing, MAX_PROMPT - fixed.length - overhead);
  let out = header(d) + checks + reviewPart(d) + INSTRUCTIONS;
  if (out.length > MAX_PROMPT) {
    // Reviews alone overflow: keep the instructions, cut the middle.
    const head = out.slice(0, MAX_PROMPT - INSTRUCTIONS.length - TRUNC.length);
    out = head + TRUNC + INSTRUCTIONS;
  }
  return out;
}

/** Reviews for the prompt from GitHub's review list (or slurped pages of it). Per author, the
 *  standing verdict is their latest non-COMMENTED review, so a later reply doesn't hide a change
 *  request; COMMENTED reviews with text are kept too. */
export function reviewsFrom(list) {
  const all = (list ?? []).flat().filter((r) => r && r.state !== "PENDING");
  const verdict = new Map(), out = [];
  for (const r of all) if (r.state !== "COMMENTED") verdict.set(r.user?.login ?? "?", r);
  for (const [author, r] of verdict)
    if (r.state === "CHANGES_REQUESTED") out.push({ author, state: r.state, body: r.body ?? "" });
  for (const r of all)
    if (r.state === "COMMENTED" && r.body?.trim()) out.push({ author: r.user?.login ?? "?", state: r.state, body: r.body });
  return out;
}

/** The first PR whose head branch lives in the origin owner's repo (not someone's fork). */
export function pickPr(prs, owner) {
  const o = (owner ?? "").toLowerCase();
  return (prs ?? []).find((p) => (p.headRepositoryOwner?.login ?? "").toLowerCase() === o) ?? null;
}

/** Unresolved review threads from the GraphQL reply, or { error } when it failed. */
export function threadsFrom(json) {
  if (!json) return { error: "no reply" };
  if (json.errors?.length) return { error: json.errors.map((e) => e.message).join("; ") };
  const nodes = json.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!nodes) return { error: "unexpected reply" };
  return {
    threads: nodes.filter((t) => !t.isResolved).map((t) => ({
      path: t.path,
      line: t.line ?? t.originalLine ?? null,
      comments: (t.comments?.nodes ?? []).map((c) => ({ author: c.author?.login ?? "?", body: c.body ?? "" })),
    })),
  };
}

/** The URL if it is https, else null (check links come from third-party apps). */
export function safeUrl(url) {
  return typeof url === "string" && /^https:\/\/[^\s]+$/i.test(url) ? url : null;
}

/** Same folder? Windows drive paths compare without case and slash style. */
export function samePath(a, b) {
  const norm = (p) => {
    const s = (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
  };
  return a != null && b != null && norm(a) === norm(b);
}

/** Checkouts from `git worktree list --porcelain` (bare and prunable ones dropped): the main one
 *  first, then the most recently committed. `when` maps a branch to its last commit (unix s). */
export function parseWorktrees(porcelain, when = new Map()) {
  const out = [];
  for (const block of (porcelain ?? "").replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
    out.push({ path, branch, main: out.length === 0, at: branch ? (when.get(branch) ?? 0) : 0 });
  }
  return out.sort((a, b) => b.main - a.main || b.at - a.at);
}

/** The checkout to show: the one the user picked if it still exists, else the pane's own. */
export function pickWorktree(list, paneRoot, chosen) {
  return (chosen && list.find((w) => samePath(w.path, chosen))?.path) || paneRoot;
}

/** Short age for a unix time: 5m, 3h, 2d, 4mo; "" when unknown. */
export function ago(at, now = Date.now() / 1000) {
  if (!at) return "";
  const d = now - at;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h`
    : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
}

/** Reload on a new space or machine; a folder change inside the same space waits while busy
 *  (a prompt is open or being collected), so focusing another pane doesn't wipe the user's edits. */
export function needsReload(prev, loc, busy) {
  if (!prev) return true;
  if (prev.space !== loc.space || prev.on !== loc.on) return true;
  return prev.cwd !== loc.cwd && !busy;
}
