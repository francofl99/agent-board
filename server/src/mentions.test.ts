import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultMentionsConfig } from "./config.js";
import {
  describeEvent,
  inHours,
  isPrHandled,
  itemOf,
  parseAnalysis,
  plainSlack,
  prHandledReason,
  sanitizeMentionsPatch,
  skipReason,
  slackKeyOf,
  spentToday,
  statusLine,
  threadKeyOf,
  type HandledPr,
  type MentionThread,
} from "./mentions.js";
import type { SlackMatch } from "./slack.js";

const cfg = defaultMentionsConfig();
const ME = cfg.userId;

function match(over: Partial<SlackMatch> = {}): SlackMatch {
  return {
    ts: "1797340083.344589",
    text: `<@${ME}> se cayó el login de manage, podés mirar?`,
    user: "U09CWS7DMPF",
    username: "camila",
    bot: false,
    permalink: "https://picallex.slack.com/archives/GT2RLRKLZ/p1797340083344589?thread_ts=1797338630.817429&cid=GT2RLRKLZ",
    channel: { id: "GT2RLRKLZ", name: "dev-team" },
    ...over,
  };
}

test("a reply inside a thread is keyed by the thread root", () => {
  assert.deepEqual(threadKeyOf(match()), { key: "GT2RLRKLZ:1797338630.817429", threadTs: "1797338630.817429" });
});

test("a channel message opens its own thread", () => {
  const m = match({ permalink: "https://picallex.slack.com/archives/GT2RLRKLZ/p1797340083344589" });
  assert.deepEqual(threadKeyOf(m), { key: "GT2RLRKLZ:1797340083.344589", threadTs: "1797340083.344589" });
});

test("a DM without a thread is one conversation", () => {
  const m = match({
    channel: { id: "D030YM6ANQ6", name: "" },
    permalink: "https://picallex.slack.com/archives/D030YM6ANQ6/p1797340083344589",
  });
  assert.deepEqual(threadKeyOf(m), { key: "D030YM6ANQ6", threadTs: "" });
});

test("a real question is analysed", () => {
  assert.equal(skipReason(match(), cfg), "");
});

test("own messages, bots, thanks and ignored channels are skipped", () => {
  assert.equal(skipReason(match({ user: ME }), cfg), "es tuyo");
  assert.equal(skipReason(match({ bot: true }), cfg), "bot");
  assert.equal(skipReason(match({ text: `<@${ME}> gracias!` }), cfg), "trivial");
  assert.equal(skipReason(match({ channel: { id: "C1", name: "notifications" } }), cfg), "canal ignorado");
});

test("a bare like request on a PR is left to the PR source", () => {
  const text = `<@${ME}> me das un check? https://github.com/picallex/picallex/pull/32026`;
  assert.equal(skipReason(match({ text }), cfg), "pedido de review (lo cubre PRs)");
});

test("DMs without explicit @mention pass unless they carry a PR link covered by the PRs process", () => {
  const dm = (text: string) =>
    match({
      text,
      channel: { id: "D030YM6ANQ6", name: "U0314FC3P5H" },
      permalink: "https://picallex.slack.com/archives/D030YM6ANQ6/p1797860908866289",
    });
  assert.equal(skipReason(dm("<https://github.com/picallex/picallex-qa>"), cfg), "");
  assert.equal(skipReason(dm("che me pasas acceso al repo?"), cfg), "");
  assert.equal(
    skipReason(dm("https://github.com/picallex/picallex/pull/32026"), cfg),
    "PR por DM (lo cubre PRs)"
  );
  assert.equal(skipReason(dm("gracias!"), cfg), "trivial");
});

test("working hours follow the config", () => {
  assert.equal(inHours(cfg, new Date(2026, 11, 15, 10, 0)), true);
  assert.equal(inHours(cfg, new Date(2026, 11, 15, 20, 0)), false);
  assert.equal(inHours(cfg, new Date(2026, 11, 13, 10, 0)), false);
});

test("structured output becomes the analysis, with a safe priority", () => {
  const a = parseAnalysis({
    structured_output: {
      title: "Login de manage caído (Camila)",
      priority: "urgent",
      summary: "- Falla el login",
      suggestion: "- Revisar Auth0",
      codeIssue: true,
      findings: [],
      reply: "Lo miro ya",
    },
  });
  assert.equal(a?.priority, "orange");
  assert.equal(a?.reply, "Lo miro ya");
});

test("a fenced JSON result is accepted when there is no structured output", () => {
  const a = parseAnalysis({ result: '```json\n{"title":"x","summary":"y"}\n```' });
  assert.equal(a?.title, "x");
  assert.equal(parseAnalysis({ result: "no pude" }), null);
});

test("an analysed thread is a Slack item on the thread root with a reply to send", () => {
  const t: MentionThread = {
    key: "GT2RLRKLZ:1797338630.817429",
    channel: "GT2RLRKLZ",
    channelName: "dev-team",
    threadTs: "1797338630.817429",
    mentionTs: "1797340083.344589",
    permalink: match().permalink,
    who: "camila",
    text: match().text,
    status: "done",
    queuedAt: "",
    startedAt: "",
    finishedAt: "2026-12-15T13:10:00Z",
    sessionId: "abc",
    costUsd: 0.4,
    error: "",
    result: {
      title: "Login caído",
      priority: "red",
      summary: "s",
      suggestion: "",
      codeIssue: false,
      findings: [],
      reply: "ya lo miro",
    },
  };
  const item = itemOf(t, "C1");
  assert.equal(item.id, "slack:https://picallex.slack.com/archives/GT2RLRKLZ/p1797338630817429");
  assert.equal(item.now, true);
  assert.equal(item.action?.kind, "reply_slack");
  assert.equal(item.where, "#dev-team");
});

test("apps that post as users are skipped by id or name", () => {
  assert.equal(skipReason(match({ user: "U04HWVD9UQ6", username: "github" }), cfg), "bot");
  assert.equal(skipReason(match({ user: "U0ROCKY", username: "rocky console" }), cfg), "bot");
});

test("today's spend only counts analyses finished today", () => {
  const today = new Date(2026, 11, 15, 12, 0);
  const t = (finishedAt: string, costUsd: number) => ({ finishedAt, costUsd }) as MentionThread;
  const s = {
    threads: {
      a: t(new Date(2026, 11, 15, 9).toISOString(), 1.5),
      b: t(new Date(2026, 11, 14, 9).toISOString(), 9),
      c: t("", 3),
    },
  };
  assert.equal(spentToday(s, today), 1.5);
});

test("the log gets one line per tool call and one for the result", () => {
  assert.deepEqual(
    describeEvent({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "pienso" },
          { type: "tool_use", name: "Bash", input: { command: "gh pr diff 286 -R picallex/external-weflow" } },
          { type: "tool_use", name: "mcp__claude_ai_Slack__slack_read_thread", input: { channel_id: "D01" } },
        ],
      },
    }),
    ["→ Bash gh pr diff 286 -R picallex/external-weflow", "→ slack_read_thread D01"]
  );
  assert.deepEqual(describeEvent({ type: "result", num_turns: 7, duration_ms: 64_000 }), ["resultado · 7 turnos en 64s"]);
  assert.deepEqual(describeEvent({ type: "user" }), []);
});

test("Slack markup reads as plain text", () => {
  assert.equal(
    plainSlack("<@U01JLASEE07|Franco> mirá <https://github.com/picallex/x/pull/1|este PR> y <https://a.b/c>"),
    "@Franco mirá este PR (https://github.com/picallex/x/pull/1) y https://a.b/c"
  );
  assert.equal(plainSlack("<@U01JLASEE07> mirá", "U01JLASEE07"), "@Franco mirá");
});

test("a permalink maps to the same key as the thread it lives in", () => {
  assert.deepEqual(
    slackKeyOf("https://picallex.slack.com/archives/GT2RLRKLZ/p1797340083344589?thread_ts=1797338630.817429&cid=GT2RLRKLZ"),
    { key: "GT2RLRKLZ:1797338630.817429", ts: "1797340083.344589" }
  );
  assert.deepEqual(slackKeyOf("https://picallex.slack.com/archives/D030YM6ANQ6/p1797340083344589"), {
    key: "D030YM6ANQ6",
    ts: "1797340083.344589",
  });
});

test("a running analysis says so in the summary", () => {
  const t = { status: "running", startedAt: "2026-12-16T13:30:07.073Z", error: "" } as MentionThread;
  assert.match(statusLine(t, "revisando el PR"), /^_Claude está revisando el PR desde las \d\d:\d\d\._$/);
  assert.equal(statusLine({ ...t, status: "done" }, "x"), "");
});

test("sanitizeMentionsPatch accepts decimal and integer USD caps and cleans lists", () => {
  const res = sanitizeMentionsPatch(cfg, {
    maxBudgetUsd: 2.5,
    maxDailyUsd: 30,
    intervalSec: 45,
    ignoredChannels: [" notifications ", "notifications", "", "dev"],
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.patch.maxBudgetUsd, 2.5);
    assert.equal(res.patch.maxDailyUsd, 30);
    assert.equal(res.patch.intervalSec, 45);
    assert.deepEqual(res.patch.ignoredChannels, ["notifications", "dev"]);
  }
});

test("sanitizeMentionsPatch rejects out-of-range budgets, hours and invalid types", () => {
  assert.equal(sanitizeMentionsPatch(cfg, { maxBudgetUsd: 0.05 }).ok, false);
  assert.equal(sanitizeMentionsPatch(cfg, { maxBudgetUsd: Number.NaN }).ok, false);
  assert.equal(sanitizeMentionsPatch(cfg, { maxDailyUsd: -1 }).ok, false);
  assert.equal(sanitizeMentionsPatch(cfg, { fromHour: 19, toHour: 9 }).ok, false);
  assert.equal(sanitizeMentionsPatch(cfg, { ignoredChannels: "not-an-array" }).ok, false);
});

test("prHandledReason classifies merged, closed, approved, and still-open PRs", () => {
  assert.equal(prHandledReason({ state: "MERGED", headRefOid: "abc", approvedByMe: false }), "merged");
  assert.equal(prHandledReason({ state: "CLOSED", headRefOid: "abc", approvedByMe: false }), "closed");
  assert.equal(prHandledReason({ state: "OPEN", headRefOid: "abc", approvedByMe: true }), "approved");
  assert.equal(prHandledReason({ state: "OPEN", headRefOid: "abc", approvedByMe: false }), null);
});

test("isPrHandled hides merged/closed unconditionally and hides approved until a new commit sha arrives", () => {
  const handled: Record<string, HandledPr> = {
    "pr:picallex/picallex#10": { at: "2026-12-18T12:00:00Z", reason: "merged", headSha: "aaaa1111bbbb" },
    "pr:picallex/picallex#11": { at: "2026-12-18T12:00:00Z", reason: "closed", headSha: "bbbb2222cccc" },
    "pr:picallex/picallex#12": { at: "2026-12-18T12:00:00Z", reason: "approved", headSha: "189a3b8662aa9999" },
  };
  assert.equal(isPrHandled("https://github.com/picallex/picallex/pull/10", "different1234", handled), true);
  assert.equal(isPrHandled("https://github.com/picallex/picallex/pull/11", "different1234", handled), true);
  assert.equal(isPrHandled("https://github.com/picallex/picallex/pull/12", "189a3b86", handled), true);
  assert.equal(isPrHandled("https://github.com/picallex/picallex/pull/12", "deadbeef1234", handled), false);
  assert.equal(isPrHandled("https://github.com/picallex/picallex/pull/99", "deadbeef1234", handled), false);
  assert.equal(isPrHandled("https://picallex.slack.com/archives/C1/p1", "123", handled), false);
});
