import test from "node:test";
import assert from "node:assert/strict";
import { exeFrom, parse, when, until, took, runsOf } from "./lib.js";

test("exeFrom strips the \\\\?\\ prefix and the manifest name", () => {
  const out = JSON.stringify({ result: { plugins: [{ manifest_path: "\\\\?\\C:\\p\\huketo.herdr-cron-1\\checkout\\herdr-plugin.toml" }] } });
  assert.equal(exeFrom(out), "C:\\p\\huketo.herdr-cron-1\\checkout\\bin\\herdr-cron.exe");
  assert.equal(exeFrom(JSON.stringify({ result: { plugins: [] } })), null);
  assert.equal(exeFrom("nope"), null);
});
test("parse returns the error message or the result", () => {
  assert.deepEqual(parse({ stdout: '{"error":{"message":"x"}}' }), { error: "x" });
  assert.deepEqual(parse({ stdout: '{"result":{"a":1}}' }), { result: { a: 1 } });
  assert.deepEqual(parse({ stdout: "", stderr: "boom\n" }), { error: "boom" });
});
test("dates", () => {
  const now = new Date(2026, 11, 17, 12, 0);
  assert.equal(when(new Date(2026, 11, 17, 18, 0).toISOString(), now), "today 18:00");
  assert.equal(when(new Date(2026, 11, 18, 10, 0).toISOString(), now), "tomorrow 10:00");
  assert.equal(when(new Date(2026, 11, 16, 9, 5).toISOString(), now), "yesterday 09:05");
  assert.equal(until(new Date(2026, 11, 17, 18, 0).toISOString(), now), "in 6h 0m");
  assert.equal(took(290.6), "4m 51s"); assert.equal(took(null), "");
});
test("runsOf filters by job, newest first", () => {
  const r = [{ jobId: "a", startedAt: "2026-12-16" }, { jobId: "b", startedAt: "2026-12-18" }, { jobId: "a", startedAt: "2026-12-17" }];
  assert.deepEqual(runsOf(r, "a").map(x => x.startedAt), ["2026-12-17", "2026-12-16"]);
});
