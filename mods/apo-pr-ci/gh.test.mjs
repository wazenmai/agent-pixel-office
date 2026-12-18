// collectFix with a fake exec: failed review / thread fetches must be reported, not hidden.
import { test } from "node:test";
import assert from "node:assert/strict";
import { collectFix, status } from "./gh.js";

const fake = (answers) => async (_cmd, args) => {
  const key = args.includes("graphql") ? "graphql" : args.some((a) => a.endsWith("/reviews")) ? "reviews" : "other";
  return answers[key] ?? { code: 0, stdout: "[]", stderr: "" };
};

test("collectFix reports a failed reviews call as a warning", async () => {
  const exec = fake({ reviews: { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" }, graphql: { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}', stderr: "" } });
  const d = await collectFix(exec, "o/r", { pr: { number: 1 }, checks: [] });
  assert.ok(d.warnings.some((w) => w.includes("Bad credentials")));
});

test("collectFix reports GraphQL errors as a warning", async () => {
  const exec = fake({ graphql: { code: 1, stdout: '{"errors":[{"message":"rate limited"}]}', stderr: "" } });
  const d = await collectFix(exec, "o/r", { pr: { number: 1 }, checks: [] });
  assert.ok(d.warnings.some((w) => w.includes("rate limited")));
});

test("collectFix uses --slurp for paginated reviews and reads every page", async () => {
  let reviewArgs;
  const exec = async (_c, args) => {
    if (args.some((a) => a.endsWith("/reviews"))) { reviewArgs = args; return { code: 0, stdout: JSON.stringify([[{ user: { login: "a" }, state: "CHANGES_REQUESTED", body: "p1" }], [{ user: { login: "b" }, state: "CHANGES_REQUESTED", body: "p2" }]]), stderr: "" }; }
    return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}', stderr: "" };
  };
  const d = await collectFix(exec, "o/r", { pr: { number: 1 }, checks: [] });
  assert.ok(reviewArgs.includes("--slurp"));
  assert.equal(d.reviews.length, 2);
  assert.deepEqual(d.warnings, []);
});

// Two logged-in gh accounts: `active` is the current one, `sees` lists who can read the repo.
const NO_REPO = { code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)" };
const accounts = (active, others, sees, calls = []) => async (cmd, args) => {
  const asUser = cmd === "python" ? args[2] : null, a = asUser ? args.slice(3) : args;
  calls.push([asUser, a.slice(0, 2).join(" ")]);
  if (a[0] === "auth") return { code: 0, stdout: JSON.stringify({ hosts: { "github.com": [active, ...others].map((login) => ({ login, active: login === active, state: "success" })) } }), stderr: "" };
  if (!sees.includes(asUser ?? active)) return NO_REPO;
  if (a[0] === "pr" && a[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 7, title: "t", url: "https://x", reviewDecision: "", headRepositoryOwner: { login: a[3].split("/")[0] } }]), stderr: "" };
  if (a[0] === "pr") return { code: 0, stdout: '[{"name":"ci","state":"SUCCESS","link":"","bucket":"pass"}]', stderr: "" };
  return { code: 0, stdout: "{}", stderr: "" };
};

test("status uses another logged-in account when the active one can't see the repo", async () => {
  const calls = [], exec = accounts("me", ["work"], ["work"], calls);
  const st = await status(exec, "o/second-account", "b");
  assert.equal(st.error, undefined);
  assert.equal(st.pr.number, 7);
  assert.equal(st.checks.length, 1);
  calls.length = 0;
  await status(exec, "o/second-account", "b"); // remembered: no second search
  assert.deepEqual(calls, [["work", "pr list"], ["work", "pr checks"]]);
});

test("status stays on the active account when it can see the repo", async () => {
  const calls = [];
  await status(accounts("me", ["work"], ["me", "work"], calls), "o/active-ok", "b");
  assert.deepEqual(calls, [[null, "pr list"], [null, "pr checks"]]);
});

test("status names the accounts when none can see the repo", async () => {
  const st = await status(accounts("me", ["work"], []), "o/nobody", "b");
  assert.match(st.error, /me/); assert.match(st.error, /work/); assert.match(st.error, /o\/nobody/);
});

test("status goes back to the active account when the remembered one loses access", async () => {
  await status(accounts("me", ["work"], ["work"]), "o/moved", "b");
  const st = await status(accounts("me", ["work"], ["me"]), "o/moved", "b");
  assert.equal(st.pr?.number, 7);
});
