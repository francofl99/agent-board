import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultMentionsConfig } from "./config.js";
import { parseMailAnalysis } from "./gmail.js";
import { isMirrorCandidatePreActionable, parseMirrorUpdateReview } from "./issues.js";
import { resolveInboxProcess } from "./fleet.js";
import {
  collectThreadFollowUps,
  describeEvent,
  effectiveActivityTs,
  followUpPromptOf,
  inferInboxProcessFromName,
  inHours,
  isDecisionClosed,
  isFollowUpCandidate,
  isFollowUpReady,
  isPrHandled,
  itemOf,
  mergePendingFollowUp,
  parseAnalysis,
  plainSlack,
  prHandledReason,
  sanitizeMentionsPatch,
  shouldShowThread,
  skipReason,
  slackKeyOf,
  spentToday,
  statusLine,
  threadKeyOf,
  type HandledPr,
  type MentionThread,
} from "./mentions.js";
import { parsePrReview } from "./pr-review.js";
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

test("shouldShowThread drops non-actionable (info / needsAttention=false) items across Slack, PRs, Mirror, and Mail", () => {
  const emptyState = { handled: {}, lastLaunchAt: "" };
  const base: MentionThread = {
    key: "k",
    channel: "C1",
    channelName: "dev",
    threadTs: "1",
    mentionTs: "1",
    permalink: "https://picallex.slack.com/archives/C1/p1",
    who: "ana",
    text: "hola",
    status: "done",
    queuedAt: "",
    startedAt: "",
    finishedAt: "2026-12-21T16:00:00Z",
    sessionId: "s1",
    costUsd: 0.1,
    error: "",
    result: null,
  };

  // Slack: info / needsAttention=false hidden; orange shown; queued still shown while analyzing
  assert.equal(
    shouldShowThread(
      {
        ...base,
        result: { title: "FYI", priority: "info", summary: "s", suggestion: "", codeIssue: false, findings: [], reply: "" },
      },
      emptyState
    ),
    false
  );
  assert.equal(
    shouldShowThread(
      {
        ...base,
        result: {
          title: "No pide nada",
          priority: "green",
          needsAttention: false,
          summary: "s",
          suggestion: "",
          codeIssue: false,
          findings: [],
          reply: "",
        },
      },
      emptyState
    ),
    false
  );
  assert.equal(
    shouldShowThread(
      {
        ...base,
        result: {
          title: "Respondé",
          priority: "orange",
          needsAttention: true,
          summary: "s",
          suggestion: "- Responder",
          codeIssue: false,
          findings: [],
          reply: "dale",
        },
      },
      emptyState
    ),
    true
  );

  // Mirror update (like WCP-569 taken by someone else): info or needsAttention=false hidden
  const mirrorBase: MentionThread = {
    ...base,
    key: "mirror_update:WCP-569",
    kind: "mirror_update",
    mirrorUpdate: {
      key: "WCP-569",
      title: "Filtro",
      status: "Backlog",
      statusCategory: "todo",
      assigneeId: "other",
      assigneeName: "Facundo",
      priority: "medium",
      dueAt: "",
      sprint: "Sprint",
      updatedAt: "2026-12-21T16:00:00Z",
      events: [],
      hasMention: false,
      isDueSoon: false,
      review: { title: "WCP-569", priority: "info", needsAttention: false, summary: "Facundo la tomó", suggestion: "", reply: "" },
      settled: false,
    },
  };
  assert.equal(shouldShowThread(mirrorBase, emptyState), false);
  assert.equal(
    shouldShowThread(
      {
        ...mirrorBase,
        mirrorUpdate: {
          ...mirrorBase.mirrorUpdate!,
          review: { title: "WCP-569", priority: "orange", needsAttention: true, summary: "Te mencionaron", suggestion: "- Responder", reply: "" },
        },
      },
      emptyState
    ),
    true
  );

  // Mail: info priority hidden even if dismissedByModel wasn't set on an older stored thread
  const mailBase: MentionThread = {
    ...base,
    key: "mail:th1",
    kind: "mail",
    mail: {
      threadId: "th1",
      lastMessageId: "m1",
      subject: "OK: alarm",
      from: "AWS",
      dateIso: "2026-12-21T16:00:00Z",
      isAlert: true,
      snippet: "OK",
      review: { title: "OK", priority: "info", isAlert: true, relevant: true, summary: "Resuelta", suggestion: "", reply: "" },
    },
  };
  assert.equal(shouldShowThread(mailBase, emptyState), false);
  assert.equal(
    shouldShowThread(
      {
        ...mailBase,
        mail: {
          ...mailBase.mail!,
          review: { title: "ALARM", priority: "red", isAlert: true, relevant: true, summary: "Caída", suggestion: "- Mirar", reply: "" },
        },
      },
      emptyState
    ),
    true
  );

  // PR: info / needsAttention=false hidden; orange review shown
  const prBase: MentionThread = {
    ...base,
    key: "pr:picallex/picallex#1",
    kind: "pr",
    pr: {
      repo: "picallex/picallex",
      number: 1,
      headSha: "abc",
      gate: null,
      approved: null,
      review: {
        title: "FYI PR",
        priority: "info",
        needsAttention: false,
        summary: "s",
        risk: "low",
        findings: [],
        verdict: "comment",
        comment: "",
      },
    },
  };
  assert.equal(shouldShowThread(prBase, emptyState), false);
  assert.equal(
    shouldShowThread(
      {
        ...prBase,
        pr: {
          ...prBase.pr!,
          review: { ...prBase.pr!.review!, priority: "orange", needsAttention: true },
        },
      },
      emptyState
    ),
    true
  );
});

test("provider parsers normalize needsAttention/relevant with info priority", () => {
  const slackNo = parseAnalysis({ structured_output: { title: "FYI", priority: "orange", needsAttention: false, summary: "s" } });
  assert.equal(slackNo?.needsAttention, false);
  assert.equal(slackNo?.priority, "info");

  const slackInfo = parseAnalysis({ structured_output: { title: "FYI", priority: "info", summary: "s" } });
  assert.equal(slackInfo?.needsAttention, false);

  const mirrorNo = parseMirrorUpdateReview({ title: "WCP-1", priority: "green", needsAttention: false, summary: "s" });
  assert.equal(mirrorNo?.needsAttention, false);
  assert.equal(mirrorNo?.priority, "info");

  const mailInfo = parseMailAnalysis({ title: "OK", priority: "info", relevant: true, isAlert: false, summary: "s" });
  assert.equal(mailInfo?.relevant, false);

  const prNo = parsePrReview({ title: "PR", priority: "orange", needsAttention: false, summary: "s", verdict: "approve" });
  assert.equal(prNo?.needsAttention, false);
  assert.equal(prNo?.priority, "info");
});

test("isMirrorCandidatePreActionable skips reporter-only field churn and keeps comments/mentions/assigned/due", () => {
  const me = "user-franco";
  const fieldOnly = {
    assigneeId: "user-facundo",
    hasMention: false,
    isDueSoon: false,
    events: [{ at: "2026-12-21T16:00:00Z", actor: "Facundo", kind: "assignee" as const, text: "cambió el responsable" }],
  };
  assert.equal(isMirrorCandidatePreActionable(fieldOnly, me), false);
  assert.equal(isMirrorCandidatePreActionable({ ...fieldOnly, assigneeId: me }, me), true);
  assert.equal(isMirrorCandidatePreActionable({ ...fieldOnly, hasMention: true }, me), true);
  assert.equal(isMirrorCandidatePreActionable({ ...fieldOnly, isDueSoon: true }, me), true);
  assert.equal(
    isMirrorCandidatePreActionable(
      { ...fieldOnly, events: [{ at: "2026-12-21T16:00:00Z", actor: "Facundo", kind: "comment", text: "comentó" }] },
      me
    ),
    true
  );
});

test("inferInboxProcessFromName detects Bandeja analysis session prefixes and ignores normal names", () => {
  assert.equal(inferInboxProcessFromName("mención · camila · dev-team"), "slack");
  assert.equal(inferInboxProcessFromName("review · picallex#32026"), "prs");
  assert.equal(inferInboxProcessFromName("autopilot? · WCP-123"), "mirror");
  assert.equal(inferInboxProcessFromName("mirror · WCP-123"), "mirror");
  assert.equal(inferInboxProcessFromName("mail · Alerta CPU"), "mail");
  assert.equal(inferInboxProcessFromName("nota · WCP-45"), "notes");
  assert.equal(inferInboxProcessFromName("Fix login redirect bug"), undefined);
  assert.equal(inferInboxProcessFromName("review de arquitectura"), undefined);
});

test("resolveInboxProcess matches by sessionId, live pid, and Claude --name fallback only", () => {
  const index = {
    bySessionId: new Map<string, "slack" | "prs" | "mirror" | "mail" | "notes">([["sess-1", "prs"]]),
    byPid: new Map<number, "slack" | "prs" | "mirror" | "mail" | "notes">([[4242, "mail"]]),
  };

  // Exact match by sessionId
  assert.equal(
    resolveInboxProcess({ id: "sess-1", provider: "claude", title: "anything" }, null, "anything", index),
    "prs"
  );
  // Exact match by running pid before sessionId is persisted
  assert.equal(
    resolveInboxProcess({ id: "sess-running", provider: "claude", title: "" }, { pid: 4242, name: "" }, "sess-running", index),
    "mail"
  );
  // Fallback by --name prefix for Claude sessions
  assert.equal(
    resolveInboxProcess({ id: "sess-old", provider: "claude", title: "mención · juan · general" }, null, "mención · juan · general", index),
    "slack"
  );
  // Non-Claude providers are never misclassified by name fallback
  assert.equal(
    resolveInboxProcess({ id: "codex-1", provider: "codex", title: "review · foo#1" }, null, "review · foo#1", index),
    undefined
  );
  // Regular Claude session
  assert.equal(
    resolveInboxProcess({ id: "sess-normal", provider: "claude", title: "Refactor auth" }, null, "Refactor auth", index),
    undefined
  );
});

test("effectiveActivityTs and collectThreadFollowUps catch post-analysis third-party replies without re-triggering on pre-analysis ones", () => {
  const thread: MentionThread = {
    key: "C0CRAS37PK7:1798561431.831669",
    channel: "C0CRAS37PK7",
    channelName: "cx_cvl_pimentel",
    threadTs: "1798561431.831669",
    mentionTs: "1798562538.416679",
    permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798562538416679?thread_ts=1798561431.831669",
    who: "german",
    text: "que nos de una mano <@U0314FC3P5H> o <@U01JLASEE07>",
    status: "done",
    queuedAt: "2026-12-29T16:43:14.120Z",
    startedAt: "2026-12-29T16:43:14.866Z", // 1798562594.866
    finishedAt: "2026-12-29T16:43:51.816Z",
    sessionId: "s1",
    costUsd: 0.5,
    error: "",
    result: {
      title: "Germán: cadencia CVL",
      priority: "orange",
      needsAttention: true,
      summary: "- Caso abierto",
      suggestion: "- Pedir ID",
      codeIssue: false,
      findings: [],
      reply: "Dale, me sumo",
    },
  };

  // Started at 1798562594.866 > mentionTs 1798562538.416679
  assert.ok(effectiveActivityTs(thread) > 1798562594);

  const channelMessages: SlackMatch[] = [
    // Pre-analysis reply (Valentin at 1798562561.766579 < startedAt): must NOT count as new
    match({
      ts: "1798562561.766579",
      user: "U01KMCNTJ1H",
      username: "valentin",
      text: "Ahora subo y lo vemos",
      channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
      permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798562561766579?thread_ts=1798561431.831669",
    }),
    // Different thread in the same channel: ignored
    match({
      ts: "1798563700.000001",
      user: "U0BTY5Q9L57",
      username: "fbarosco",
      text: "Otro tema aparte",
      channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
      permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798563700000001?thread_ts=1798563000.000001",
    }),
    // Franco's own reply: handled by markHandled, not follow-up
    match({
      ts: "1798563680.000001",
      user: ME,
      username: "franco",
      text: "joya",
      channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
      permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798563680000001?thread_ts=1798561431.831669",
    }),
    // Post-analysis closing reply from teammate (including short closing text): MUST be captured
    match({
      ts: "1798563665.360299",
      user: "U0BTY5Q9L57",
      username: "fbarosco",
      text: "Conversado en la oficina. Deje creada esta tarea: ITWC-2101",
      channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
      permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798563665360299?thread_ts=1798561431.831669",
    }),
    match({
      ts: "1798563690.000001",
      user: "U01CPP0KQTB",
      username: "german",
      text: "Listo!",
      channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
      permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798563690000001?thread_ts=1798561431.831669",
    }),
  ];

  const hits = collectThreadFollowUps(thread, channelMessages, cfg);
  assert.deepEqual(
    hits.map((h) => [h.ts, h.who]),
    [
      ["1798563665.360299", "fbarosco"],
      ["1798563690.000001", "german"],
    ]
  );

  // Follow-up prompt carries previous analysis + new messages + closure instructions
  const prompt = followUpPromptOf(
    {
      ...thread,
      pendingFollowUp: mergePendingFollowUp(undefined, hits, "2026-12-29T17:02:00.000Z"),
    },
    cfg
  );
  assert.match(prompt, /Conversado en la oficina/);
  assert.match(prompt, /CERRADO, RESUELTO o TOMADO/);
  assert.match(prompt, /slack_read_thread con channel_id=C0CRAS37PK7 y message_ts=1798561431\.831669/);
});

test("isFollowUpCandidate and isFollowUpReady gate channels, decisions, snooze, and quiet window", () => {
  const nowMs = Date.parse("2026-12-29T17:05:00.000Z");
  const base: MentionThread = {
    key: "C0CRAS37PK7:1798561431.831669",
    channel: "C0CRAS37PK7",
    channelName: "cx_cvl_pimentel",
    threadTs: "1798561431.831669",
    mentionTs: "1798562538.416679",
    permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798562538416679?thread_ts=1798561431.831669",
    who: "german",
    text: "ayuda",
    status: "done",
    queuedAt: "",
    startedAt: "2026-12-29T16:43:14.866Z",
    finishedAt: "2026-12-29T16:43:51.816Z",
    sessionId: "s1",
    costUsd: 0.5,
    error: "",
    result: {
      title: "Caso",
      priority: "orange",
      needsAttention: true,
      summary: "- abierto",
      suggestion: "",
      codeIssue: false,
      findings: [],
      reply: "dale",
    },
  };
  const state = { handled: {}, lastLaunchAt: "" };
  const itemId = "slack:https://picallex.slack.com/archives/C0CRAS37PK7/p1798561431831669";

  assert.equal(isFollowUpCandidate(base, state, {}, nowMs), true);
  // Snoozed still qualifies so third-party closure hides it before tomorrow
  assert.equal(
    isFollowUpCandidate(base, state, { [itemId]: { status: "snoozed", fingerprint: base.mentionTs } }, nowMs),
    true
  );
  // Done/dismissed for current fingerprint does NOT qualify
  assert.equal(isDecisionClosed({ status: "done", fingerprint: base.mentionTs }, base.mentionTs), true);
  assert.equal(
    isFollowUpCandidate(base, state, { [itemId]: { status: "done", fingerprint: base.mentionTs } }, nowMs),
    false
  );
  // 1-on-1 DM does NOT qualify (covered by is:dm)
  assert.equal(isFollowUpCandidate({ ...base, channel: "D030YM6ANQ6", threadTs: "" }, state, {}, nowMs), false);
  // Already dismissed by model does NOT qualify
  assert.equal(
    isFollowUpCandidate(
      { ...base, result: { ...base.result!, needsAttention: false, priority: "info" } },
      state,
      {},
      nowMs
    ),
    false
  );

  // Quiet window (90s) vs immediate bypass
  const recentPending = {
    latestTs: String((nowMs - 30_000) / 1000),
    detectedAt: new Date(nowMs - 30_000).toISOString(),
    messages: [{ ts: String((nowMs - 30_000) / 1000), who: "fbarosco", text: "ya quedó" }],
  };
  assert.equal(isFollowUpReady(recentPending, nowMs, false), false);
  assert.equal(isFollowUpReady(recentPending, nowMs, true), true);

  const settledPending = {
    latestTs: String((nowMs - 100_000) / 1000),
    detectedAt: new Date(nowMs - 100_000).toISOString(),
    messages: [{ ts: String((nowMs - 100_000) / 1000), who: "fbarosco", text: "ya quedó" }],
  };
  assert.equal(isFollowUpReady(settledPending, nowMs, false), true);
});
