// Unit tests for lib.js: node --test mods/apo-pr-ci/lib.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRemote, runIdFromLink, tailLines, errorExcerpt, reviewsFrom, pickPr, threadsFrom, safeUrl, needsReload, summarize, hasWork, buildPrompt, MAX_PROMPT } from "./lib.js";

test("parseRemote reads ssh, https and no-.git GitHub remotes", () => {
  const want = { owner: "Acme-Dev", repo: "widget-app" };
  assert.deepEqual(parseRemote("git@github.com:Acme-Dev/widget-app.git"), want);
  assert.deepEqual(parseRemote("https://github.com/Acme-Dev/widget-app.git"), want);
  assert.deepEqual(parseRemote("https://github.com/Acme-Dev/widget-app"), want);
  assert.deepEqual(parseRemote("ssh://git@github.com/Acme-Dev/widget-app.git\n"), want);
});

test("parseRemote rejects non-GitHub or empty remotes", () => {
  assert.equal(parseRemote("https://gitlab.com/a/b"), null);
  assert.equal(parseRemote(""), null);
  assert.equal(parseRemote(undefined), null);
});

test("runIdFromLink takes the run id from an Actions job link", () => {
  assert.equal(runIdFromLink("https://github.com/o/r/actions/runs/123/job/456"), "123");
  assert.equal(runIdFromLink("https://github.com/o/r/actions/runs/789"), "789");
  assert.equal(runIdFromLink("https://circleci.com/x"), null);
  assert.equal(runIdFromLink(""), null);
});

test("tailLines keeps the last n lines", () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
  const out = tailLines(text, 80).split("\n");
  assert.equal(out.length, 80);
  assert.equal(out[0], "line 121");
  assert.equal(out[79], "line 200");
  assert.equal(tailLines("a\nb", 80), "a\nb");
});

test("summarize counts pass, fail and pending buckets only", () => {
  const checks = ["pass", "pass", "fail", "pending", "skipping", "cancel"].map((bucket, i) => ({ name: `c${i}`, bucket }));
  assert.deepEqual(summarize(checks), { pass: 2, fail: 1, pending: 1 });
});

test("hasWork is false with nothing and true with any failure, review or thread", () => {
  assert.equal(hasWork({ failing: [], reviews: [], threads: [] }), false);
  assert.equal(hasWork({ failing: [{ name: "t", link: "", log: "" }], reviews: [], threads: [] }), true);
  assert.equal(hasWork({ failing: [], reviews: [{ author: "a", state: "CHANGES_REQUESTED", body: "x" }], threads: [] }), true);
  assert.equal(hasWork({ failing: [], reviews: [], threads: [{ path: "a.py", line: 3, comments: [] }] }), true);
});

const base = {
  slug: "Acme-Dev/widget-app",
  branch: "fix/upload",
  pr: { number: 42, title: "fix upload retry", url: "https://github.com/Acme-Dev/widget-app/pull/42" },
  failing: [{ name: "test", link: "https://github.com/o/r/actions/runs/1/job/2", log: "AssertionError: boom" }],
  reviews: [{ author: "alice", state: "CHANGES_REQUESTED", body: "please read `$HOME` \"x\"" }],
  threads: [{ path: "src/upload.py", line: 41, comments: [{ author: "bob", body: "read url from config" }] }],
};

test("buildPrompt lists PR, failures, review, threads and the instructions", () => {
  const p = buildPrompt(base);
  assert.match(p, /#42/);
  assert.ok(p.includes("test"));
  assert.ok(p.includes("https://github.com/o/r/actions/runs/1/job/2"));
  assert.ok(p.includes("AssertionError: boom"));
  assert.ok(p.includes("src/upload.py:41"));
  assert.ok(p.includes("read url from config"));
  assert.ok(p.includes("please read `$HOME` \"x\""));
  assert.ok(p.includes("Read the repo's CLAUDE.md / AGENTS.md and recent commits first"));
  assert.ok(p.includes("Do not commit or push"));
});

test("buildPrompt without a PR names the branch", () => {
  const p = buildPrompt({ ...base, pr: null, reviews: [], threads: [] });
  assert.ok(p.includes("fix/upload"));
  assert.ok(!p.includes("#42"));
});

test("buildPrompt caps a huge log and says it was truncated", () => {
  const log = Array.from({ length: 40000 }, (_, i) => `x`.repeat(25) + i).join("\n");
  const p = buildPrompt({ ...base, failing: [{ name: "big", link: "L", log }] });
  assert.ok(p.length <= MAX_PROMPT, `length ${p.length}`);
  assert.match(p, /truncated/);
  assert.ok(p.includes("Do not commit or push"));
  assert.ok(p.includes("src/upload.py:41"));
});

const gha = (lines) => lines.map((l, i) => `check\tUNKNOWN STEP\t2026-12-07T04:38:${String(i % 60).padStart(2, "0")}.0000000Z ${l}`).join("\n");

test("errorExcerpt strips the job, step and timestamp prefix", () => {
  const out = errorExcerpt(gha(["hello", "##[error]Process completed with exit code 1."]));
  assert.equal(out, "hello\n##[error]Process completed with exit code 1.");
});

test("errorExcerpt keeps the failure, not the post-job cleanup after it", () => {
  const lines = [
    ...Array.from({ length: 300 }, (_, i) => `ok ${i}`),
    "=================================== FAILURES ===================================",
    "E       AssertionError: boom",
    "FAILED tests/test_x.py::test_y - AssertionError: boom",
    ...Array.from({ length: 100 }, (_, i) => `[command]/usr/bin/git cleanup ${i}`),
    "Cleaning up orphan processes",
  ];
  const out = errorExcerpt(gha(lines), 120);
  assert.ok(out.includes("E       AssertionError: boom"));
  assert.ok(out.includes("FAILED tests/test_x.py::test_y"));
  assert.ok(!out.includes("Cleaning up orphan processes"));
  assert.ok(out.split("\n").length <= 120);
});

test("errorExcerpt falls back to the tail when no error marker is found", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  const out = errorExcerpt(lines.join("\n"), 50).split("\n");
  assert.equal(out.length, 50);
  assert.equal(out[49], "line 299");
});

const rv = (login, state, body = "") => ({ user: { login }, state, body });

test("reviewsFrom keeps a change request even after the reviewer's later empty reply", () => {
  const out = reviewsFrom([rv("alice", "CHANGES_REQUESTED", "fix the retry"), rv("alice", "COMMENTED", "")]);
  assert.deepEqual(out, [{ author: "alice", state: "CHANGES_REQUESTED", body: "fix the retry" }]);
});

test("reviewsFrom drops a change request the reviewer later approved", () => {
  assert.deepEqual(reviewsFrom([rv("alice", "CHANGES_REQUESTED", "x"), rv("alice", "APPROVED")]), []);
});

test("reviewsFrom keeps commented reviews that have text, and flattens slurped pages", () => {
  const pages = [[rv("bob", "COMMENTED", "nit: rename")], [rv("carol", "COMMENTED", "  "), rv("dave", "PENDING", "draft")]];
  assert.deepEqual(reviewsFrom(pages), [{ author: "bob", state: "COMMENTED", body: "nit: rename" }]);
});

test("pickPr ignores PRs whose head is a fork owned by someone else", () => {
  const prs = [
    { number: 7, headRepositoryOwner: { login: "stranger" } },
    { number: 42, headRepositoryOwner: { login: "Acme-Dev" } },
  ];
  assert.equal(pickPr(prs, "Acme-Dev").number, 42);
  assert.equal(pickPr([prs[0]], "Acme-Dev"), null);
  assert.equal(pickPr([{ number: 9, headRepositoryOwner: { login: "acme-dev" } }], "Acme-Dev").number, 9);
});

test("threadsFrom keeps unresolved threads and reports GraphQL errors", () => {
  const ok = { data: { repository: { pullRequest: { reviewThreads: { nodes: [
    { isResolved: true, path: "a.py", line: 1, comments: { nodes: [] } },
    { isResolved: false, path: "b.py", line: null, originalLine: 9, comments: { nodes: [{ author: { login: "bob" }, body: "why?" }] } },
  ] } } } } };
  assert.deepEqual(threadsFrom(ok), { threads: [{ path: "b.py", line: 9, comments: [{ author: "bob", body: "why?" }] }] });
  assert.ok(threadsFrom({ errors: [{ message: "Bad credentials" }] }).error.includes("Bad credentials"));
  assert.ok(threadsFrom(null).error);
});

test("safeUrl allows only https links", () => {
  assert.equal(safeUrl("https://github.com/o/r/pull/1"), "https://github.com/o/r/pull/1");
  assert.equal(safeUrl("file:///C:/Windows/System32/calc.exe"), null);
  assert.equal(safeUrl("C:\\evil.bat"), null);
  assert.equal(safeUrl(undefined), null);
});

test("needsReload: a new space always reloads; a folder change in the same space waits while a prompt is open", () => {
  const prev = { space: "s1", cwd: "/a", on: "gpu-box" };
  assert.equal(needsReload(prev, { space: "s2", cwd: "/a", on: "gpu-box" }, true), true);
  assert.equal(needsReload(prev, { space: "s1", cwd: "/b", on: "gpu-box" }, false), true);
  assert.equal(needsReload(prev, { space: "s1", cwd: "/b", on: "gpu-box" }, true), false);
  assert.equal(needsReload(prev, { ...prev }, false), false);
  assert.equal(needsReload(null, prev, false), true);
});

import { samePath, parseWorktrees, pickWorktree, ago } from "./lib.js";

const PORCELAIN = [
  "worktree C:/r/main_app", "HEAD ee60209", "branch refs/heads/feature-video", "",
  "worktree C:/r/old_wt", "HEAD 6313216", "branch refs/heads/old-experiment", "",
  "worktree C:/r/main_app-on-helper", "HEAD 7d1320b", "branch refs/heads/feature-video-on-helper", "",
  "worktree C:/r/gone", "HEAD 1111111", "branch refs/heads/gone", "prunable gitdir file points to non-existent location", "",
  "worktree C:/r/det", "HEAD 2222222", "detached", "",
].join("\r\n");

test("parseWorktrees keeps the main checkout first, then newest commit; drops prunable", () => {
  const when = new Map([["feature-video", 100], ["old-experiment", 50], ["feature-video-on-helper", 200]]);
  const list = parseWorktrees(PORCELAIN, when);
  assert.deepEqual(list.map((w) => w.path), ["C:/r/main_app", "C:/r/main_app-on-helper", "C:/r/old_wt", "C:/r/det"]);
  assert.equal(list[0].main, true);
  assert.equal(list[1].branch, "feature-video-on-helper");
  assert.equal(list[3].branch, null);
  assert.deepEqual(parseWorktrees(""), []);
});

test("samePath ignores case, slashes and a trailing slash on Windows paths only", () => {
  assert.ok(samePath("C:/Users/a/Repo", "c:\\users\\a\\repo\\"));
  assert.ok(!samePath("/home/a/Repo", "/home/a/repo"));
  assert.ok(!samePath(null, "C:/x"));
});

test("pickWorktree takes the user's pick while it exists, else the pane's checkout", () => {
  const list = parseWorktrees(PORCELAIN);
  assert.equal(pickWorktree(list, "C:/r/main_app", "c:/r/main_app-on-helper"), "C:/r/main_app-on-helper");
  assert.equal(pickWorktree(list, "C:/r/main_app", "C:/r/removed"), "C:/r/main_app");
  assert.equal(pickWorktree(list, "C:/r/main_app", null), "C:/r/main_app");
});

test("ago gives a short age", () => {
  assert.equal(ago(0), "");
  assert.equal(ago(1000 - 30, 1000), "1m");
  assert.equal(ago(100000 - 7200, 100000), "2h");
  assert.equal(ago(1e7 - 3 * 86400, 1e7), "3d");
});
