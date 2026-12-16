import assert from "node:assert/strict";
import { test } from "node:test";
import { isPosted, parseIssueReview } from "./issues.js";
import { candidateItemIds, issueItemOf, issueShown, type IssueThread, type MentionThread } from "./mentions.js";

const review = {
  title: "Bots: fix en monitor",
  recommend: true,
  confidence: "high",
  repo: "tiledesk-main",
  reason: "Acotado y con tests",
  missing: [],
  plan: "- Tocar monitor.ts",
  summary: "Arreglar el monitor",
};

function thread(over: Partial<IssueThread> = {}): MentionThread {
  const issue: IssueThread = {
    key: "DB-14",
    title: "Bots: fix en monitor",
    type: "Story",
    status: "Backlog",
    statusCategory: "todo",
    labels: [],
    updatedAt: "2026-12-11T19:42:59.302Z",
    sprint: "Sprint 07 / 18 Dic 2026",
    review: parseIssueReview(review),
    posted: null,
    postError: "",
    gone: false,
    ...over,
  };
  return { key: "issue:DB-14", status: "done", startedAt: "", finishedAt: "", sessionId: "s", error: "", queuedAt: "", issue } as MentionThread;
}

test("a task is posted only with the Claude label and in Seleccionado para desarrollo", () => {
  assert.equal(isPosted({ labels: ["Claude"], status: "Seleccionado para desarrollo" }), true);
  assert.equal(isPosted({ labels: ["claude"], status: "Backlog" }), false);
  assert.equal(isPosted({ labels: [], status: "Seleccionado para desarrollo" }), false);
});

test("a recommended task is a candidate that can be posted, under the routine's id", () => {
  const t = thread();
  const item = issueItemOf(t, t.issue as IssueThread, "C1");
  assert.equal(item.id, "jira:DB-14");
  assert.equal(item.group, "autopilot");
  assert.deepEqual(item.autopilot, { ready: false, reason: "candidata · confianza alta" });
  assert.equal(item.mention?.canPost, true);
});

test("a posted task is ready and no longer offers the button", () => {
  const t = thread({ labels: ["Claude"], status: "Seleccionado para desarrollo" });
  const item = issueItemOf(t, t.issue as IssueThread, "C1");
  assert.equal(item.autopilot?.ready, true);
  assert.equal(item.mention?.canPost, false);
  // Clients hide executed items; a posted task has to stay listed for Lanzar autopilot to count it.
  assert.equal(item.executed, null);
});

test("a task without analysis says it is being analysed and cannot be posted yet", () => {
  const t = thread({ review: null });
  t.status = "running";
  const item = issueItemOf(t, t.issue as IssueThread, "C1");
  assert.equal(item.autopilot?.reason, "analizando");
  assert.equal(item.mention?.canPost, false);
  assert.match(item.summary, /Claude está analizando la tarea/);
});

test("a review without the required fields is discarded", () => {
  assert.equal(parseIssueReview({ title: "x" }), null);
  assert.equal(parseIssueReview({ ...review, confidence: "total" })?.confidence, "low");
});

test("posting all candidates takes only recommended tasks not posted yet and still in the sprint", () => {
  const candidate = thread();
  const posted = thread({ key: "DB-9", labels: ["Claude"], status: "Seleccionado para desarrollo" });
  const rejected = thread({ key: "ITWC-1870", review: parseIssueReview({ ...review, recommend: false }) });
  const gone = thread({ key: "DB-13", gone: true });
  const pending = thread({ key: "DB-10", review: null });
  assert.deepEqual(candidateItemIds([candidate, posted, rejected, gone, pending]), ["jira:DB-14"]);
});

test("a launched task shows as launched until it is done in Mirror, even after leaving the query", () => {
  const t = thread({ gone: true, status: "En curso", statusCategory: "in_progress", launched: { status: "dispatched", branch: "14_DB", pr: "" } });
  assert.equal(issueShown(t, ""), true);
  const item = issueItemOf(t, t.issue as IssueThread, "C1");
  assert.equal(item.autopilot?.reason, "lanzada · trabajando");
  assert.equal(item.autopilot?.ready, false);
  assert.equal(item.mention?.canPost, false);
  assert.match(item.hint, /branch 14_DB/);
  assert.equal(issueShown(thread({ gone: true, statusCategory: "done", launched: { status: "pr_ready", branch: "", pr: "" } }), ""), false);
});

test("after a launch, what was analysed before it and not posted leaves the list", () => {
  const launchAt = "2026-12-16T17:00:00.000Z";
  const before = thread();
  before.finishedAt = "2026-12-16T16:00:00.000Z";
  assert.equal(issueShown(before, launchAt), false);
  assert.equal(issueShown(before, ""), true);
  const reanalysed = thread();
  reanalysed.finishedAt = "2026-12-16T18:00:00.000Z";
  assert.equal(issueShown(reanalysed, launchAt), true);
  const posted = thread({ labels: ["Claude"], status: "Seleccionado para desarrollo" });
  posted.finishedAt = "2026-12-16T16:00:00.000Z";
  assert.equal(issueShown(posted, launchAt), true);
});
