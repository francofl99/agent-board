import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSource } from "./notes.js";

test("a Mirror issue link is an issue note with its key", () => {
  assert.deepEqual(detectSource("https://mirror.picallex.com/work/issue/ITWC-2043", ""), {
    source: "jira",
    ref: "ITWC-2043",
  });
});

test("an old Jira link still resolves to the issue key", () => {
  assert.deepEqual(detectSource("https://vip2picallex.atlassian.net/browse/ITPCX-9819", ""), {
    source: "jira",
    ref: "ITPCX-9819",
  });
});

test("a bare issue key in the text is an issue note", () => {
  assert.deepEqual(detectSource("", "revisar WCP-120 mañana"), { source: "jira", ref: "WCP-120" });
});

test("a link to another Mirror page is a plain note", () => {
  assert.deepEqual(detectSource("https://mirror.picallex.com/docs/page/abc", ""), { source: "note", ref: "" });
});

test("PR and Slack links keep their own source", () => {
  assert.equal(detectSource("https://github.com/picallex/picallex/pull/123", "").source, "pr");
  assert.equal(detectSource("https://picallex.slack.com/archives/C01ABC/p1700000000", "").source, "slack");
});
