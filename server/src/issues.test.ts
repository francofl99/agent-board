import assert from "node:assert/strict";
import { test } from "node:test";
import { isPosted, namedAutopilot, parseIssueReview } from "./issues.js";
import { candidateItemIds, issueItemOf, issueShown, turnedDown, type IssueThread, type MentionThread } from "./mentions.js";
import { slashCommandOf } from "./parser.js";

const review = {
  title: "Bots: fix en monitor",
  score: 3,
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
  const rejected = thread({ key: "ITWC-1870", review: parseIssueReview({ ...review, score: 1 }) });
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

test("the board recommends with the autopilot's own cut: score 2 or more", () => {
  assert.equal(parseIssueReview({ ...review, score: 2 })?.recommend, true);
  assert.equal(parseIssueReview({ ...review, score: 1 })?.recommend, false);
  assert.equal(parseIssueReview({ ...review, score: 7 })?.score, 3);
});

test("a posted task the last triage scored under 2 is turned down, not posted", () => {
  const t = thread({ labels: ["Claude"], status: "Seleccionado para desarrollo", triage: { run: "20261216-1333", score: 1, reason: "infra" } });
  assert.equal(turnedDown(t.issue as IssueThread), true);
  const item = issueItemOf(t, t.issue as IssueThread, "C1");
  assert.equal(item.autopilot?.ready, false);
  assert.equal(item.autopilot?.reason, "descartada por el autopilot · score 1");
  assert.equal(item.mention?.canPost, false);
  const kept = thread({ labels: ["Claude"], status: "Seleccionado para desarrollo", triage: { run: "20261216-1333", score: 2, reason: "ok" } });
  assert.equal(turnedDown(kept.issue as IssueThread), false);
});

test("Lanzar names the autopilot session unless the command already does", () => {
  const at = new Date(2026, 11, 16, 13, 33);
  assert.equal(
    namedAutopilot("claude '/jira-autopilot'", 6, at),
    "claude --name 'Autopilot · 6 postuladas · 16/12, 13:33' '/jira-autopilot'"
  );
  assert.equal(namedAutopilot("claude --name x '/jira-autopilot'", 6, at), "claude --name x '/jira-autopilot'");
  assert.equal(namedAutopilot("make autopilot", 6, at), "make autopilot");
});

test("a session opened with a bare slash command takes the command as its title", () => {
  assert.equal(slashCommandOf("<command-message>jira-autopilot</command-message>\n<command-name>/jira-autopilot</command-name>"), "/jira-autopilot");
  assert.equal(slashCommandOf("<command-name>/fix-jira-task</command-name><command-args>ITPCX-1</command-args>"), "/fix-jira-task ITPCX-1");
  assert.equal(slashCommandOf("hola"), "");
});
