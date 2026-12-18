// GitHub data for the PR / CI panel. `exec` is herdr's exec (passed in so a Node smoke
// test can use its own). git runs on the space's machine; gh always runs on this PC.
import { parseRemote, runIdFromLink, errorExcerpt, reviewsFrom, pickPr, threadsFrom, parseWorktrees } from "./lib.js";

const GH = { on: null, timeout: 30000 };

async function run(exec, cmd, args, opts) {
  try {
    return await exec(cmd, args, opts);
  } catch (e) {
    return { code: -1, stdout: "", stderr: String(e?.message ?? e) };
  }
}

// Runs gh as one logged-in account without switching the active one. The token goes from `gh auth token`
// straight into that process's environment: never in an argument, a file or the panel.
const AS_ACCOUNT = `import os, subprocess, sys
t = subprocess.run(["gh", "auth", "token", "--user", sys.argv[1]], capture_output=True, text=True)
if t.returncode: sys.stderr.write(t.stderr); sys.exit(t.returncode)
os.environ["GH_TOKEN"] = t.stdout.strip()
sys.exit(subprocess.run(["gh", *sys.argv[2:]]).returncode)`;
const ghAs = (exec, user, args, opts) =>
  user ? run(exec, "python", ["-c", AS_ACCOUNT, user, ...args], opts) : run(exec, "gh", args, opts);

// What GitHub answers for a private repo the account can't see.
const unseen = (r) => r.code !== 0 && /Could not resolve to a Repository/i.test(r.stderr);
const accountFor = new Map(); // owner/repo -> the account that can see it, when that isn't the active one

/** gh for a repo: the active account, or else another logged-in one that can see the repo. */
async function gh(exec, slug, args, opts) {
  const known = accountFor.get(slug);
  if (known) {
    const r = await ghAs(exec, known, args, opts);
    if (!unseen(r) && !(r.code !== 0 && /no oauth token/i.test(r.stderr))) return r;
    accountFor.delete(slug); // lost access or logged out: look again
  }
  const r = await ghAs(exec, null, args, opts);
  if (!unseen(r)) return r;
  const auth = await run(exec, "gh", ["auth", "status", "--json", "hosts"], GH);
  const users = parse(auth.stdout)?.hosts?.["github.com"] ?? [];
  for (const { login } of users.filter((u) => !u.active)) {
    const seen = await ghAs(exec, login, ["repo", "view", slug, "--json", "name"], GH);
    if (seen.code !== 0) continue;
    accountFor.set(slug, login);
    return ghAs(exec, login, args, opts);
  }
  return users.length ? { ...r, stderr: `No gh account here can see ${slug} (tried ${users.map((u) => u.login).join(", ")})` } : r;
}

const errOf = (r, what) => ({ error: `${what}: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n")[0]}` });

/** The repo root, current branch and GitHub owner/repo for a folder on a machine. */
export async function repoOf(exec, folder, on) {
  const git = (args) => run(exec, "git", ["--no-optional-locks", ...args], { cwd: folder, on, timeout: 15000 });
  const top = await git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { error: "Not a git repository" };
  const root = top.stdout.trim();
  const br = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = br.stdout.trim();
  if (br.code !== 0 || !branch) return { error: "Can't read the current branch" };
  if (branch === "HEAD") return { error: "Detached HEAD: check out a branch" };
  const origin = await git(["remote", "get-url", "origin"]);
  if (origin.code !== 0) return { error: "No 'origin' remote" };
  const gh = parseRemote(origin.stdout);
  if (!gh) return { error: `origin is not on GitHub (${origin.stdout.trim()})` };
  return { root, branch, slug: `${gh.owner}/${gh.repo}` };
}

/** Every checkout of the repo at `root` (git worktree list): [] when it can't be read. */
export async function worktreesOf(exec, root, on) {
  const git = (args) => run(exec, "git", ["--no-optional-locks", "-c", "core.quotePath=false", ...args], { cwd: root, on, timeout: 15000 });
  const [list, refs] = await Promise.all([
    git(["worktree", "list", "--porcelain"]),
    git(["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"]),
  ]);
  if (list.code !== 0) return [];
  const when = new Map(refs.stdout.split("\n").map((l) => l.trim().split("\t")).map(([b, at]) => [b, Number(at) || 0]));
  return parseWorktrees(list.stdout, when);
}

function bucketOfRun(r) {
  if (r.status !== "completed") return "pending";
  if (r.conclusion === "success" || r.conclusion === "neutral") return "pass";
  if (r.conclusion === "skipped") return "skipping";
  if (r.conclusion === "cancelled") return "cancel";
  return "fail";
}

function parse(s) {
  try { return JSON.parse(s); } catch { return null; }
}

/** The branch's open PR with its checks, or (no PR) the latest Actions run per workflow. */
export async function status(exec, slug, branch) {
  const prs = await gh(exec, slug, ["pr", "list", "-R", slug, "--head", branch, "--state", "open",
    "--json", "number,title,url,reviewDecision,headRepositoryOwner", "--limit", "20"], GH);
  if (prs.code !== 0) return errOf(prs, "gh pr list");
  const pr = pickPr(parse(prs.stdout), slug.split("/")[0]); // not a same-named branch on someone's fork
  if (pr) {
    // gh pr checks exits non-zero when checks fail (1) or are pending (8); stdout still has the JSON.
    const ch = await gh(exec, slug, ["pr", "checks", String(pr.number), "-R", slug, "--json", "name,state,link,bucket"], GH);
    const list = parse(ch.stdout);
    if (!list && !/no checks/i.test(ch.stderr)) return errOf(ch, "gh pr checks");
    if (list?.length) return { pr, checks: list, reviewState: pr.reviewDecision || null };
  }
  // No PR, or a PR with no checks of its own: the branch's latest Actions run per workflow.
  const runs = await gh(exec, slug, ["run", "list", "-R", slug, "--branch", branch, "--limit", "20",
    "--json", "databaseId,workflowName,status,conclusion,url"], GH);
  if (runs.code !== 0) return errOf(runs, "gh run list");
  const seen = new Set(), checks = [];
  for (const r of parse(runs.stdout) ?? []) {
    if (seen.has(r.workflowName)) continue; // newest run per workflow only
    seen.add(r.workflowName);
    checks.push({ name: r.workflowName, state: r.conclusion || r.status, link: r.url, bucket: bucketOfRun(r) });
  }
  return { pr, checks, reviewState: pr?.reviewDecision || null };
}

const THREADS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved path line originalLine comments(first:20){nodes{author{login} body}}}}}}}`;

/** Everything the fix agent needs: failing checks with log tails, open reviews, unresolved threads. */
export async function collectFix(exec, slug, st) {
  const failing = [];
  const byRun = new Map();
  for (const c of st.checks.filter((c) => c.bucket === "fail")) {
    const id = runIdFromLink(c.link);
    if (id && byRun.has(id)) { byRun.get(id).name += `, ${c.name}`; continue; }
    const f = { name: c.name, link: c.link, log: "" };
    failing.push(f);
    if (id) byRun.set(id, f);
  }
  await Promise.all([...byRun.entries()].map(async ([id, f]) => {
    const r = await gh(exec, slug, ["run", "view", id, "-R", slug, "--log-failed"], { ...GH, timeout: 60000 });
    if (r.code === 0 && r.stdout.trim()) { f.log = errorExcerpt(r.stdout, 120); return; }
    // Logs expire (HTTP 410) or are missing: name the failed jobs and steps instead.
    const j = await gh(exec, slug, ["run", "view", id, "-R", slug, "--json", "jobs"], GH);
    const jobs = (parse(j.stdout)?.jobs ?? []).filter((x) => x.conclusion === "failure");
    const why = (r.stderr || "no output").trim().split("\n")[0];
    f.log = `(log not available: ${why})` + jobs.map((x) => {
      const steps = (x.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name);
      return `\nfailed job: ${x.name}${steps.length ? ` (steps: ${steps.join(", ")})` : ""}`;
    }).join("");
  }));

  let reviews = [], threads = [];
  const warnings = [];
  if (st.pr) {
    const [owner, name] = slug.split("/");
    const [rv, th] = await Promise.all([
      gh(exec, slug, ["api", "--paginate", "--slurp", `repos/${slug}/pulls/${st.pr.number}/reviews`], GH),
      gh(exec, slug, ["api", "graphql", "-f", `query=${THREADS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${st.pr.number}`], GH),
    ]);
    const pages = rv.code === 0 ? parse(rv.stdout) : null;
    if (pages) reviews = reviewsFrom(pages);
    else warnings.push(`Couldn't read the reviews: ${(rv.stderr || rv.stdout || `exit ${rv.code}`).trim().split("\n")[0]}`);
    const t = threadsFrom(parse(th.stdout));
    if (t.error) warnings.push(`Couldn't read the review comments: ${t.error}${th.stderr ? ` (${th.stderr.trim().split("\n")[0]})` : ""}`);
    else threads = t.threads;
  }
  return { failing, reviews, threads, warnings };
}
