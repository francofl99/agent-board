import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { MentionThread, RunLog } from "./mentions.js";
import type { SlackMatch } from "./slack.js";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-slack-followup-"));
process.env.AGENT_BOARD_DIR = tmpDir;

const [{ defaultMentionsConfig }, { checkThreadFollowUps }] = await Promise.all([
  import("./config.js"),
  import("./mentions.js"),
]);

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function emptyRun(trigger: "auto" | "manual" = "auto"): RunLog {
  return {
    at: new Date().toISOString(),
    process: "slack",
    trigger,
    durationMs: 0,
    found: 0,
    queued: [],
    updated: [],
    skipped: [],
    launched: [],
    finished: [],
    error: "",
  };
}

test("checkThreadFollowUps detects third-party replies, waits quiet window, queues followup, and skips closed decisions", async () => {
  const cfg = defaultMentionsConfig();
  const baseMs = Date.parse("2026-12-29T17:01:05.000Z"); // 1798563665

  const openThread: MentionThread = {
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
    startedAt: "2026-12-29T16:43:14.866Z",
    finishedAt: "2026-12-29T16:43:51.816Z",
    sessionId: "s-open",
    costUsd: 0.7,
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

  const closedByUserThread: MentionThread = {
    ...openThread,
    key: "C0CK25LJP9P:1798562791.967859",
    channel: "C0CK25LJP9P",
    channelName: "cx_nsg_soldevilla",
    threadTs: "1798562791.967859",
    mentionTs: "1798562791.967859",
    permalink: "https://picallex.slack.com/archives/C0CK25LJP9P/p1798562791967859",
    who: "diegonalvarez",
  };

  await fs.writeFile(
    path.join(tmpDir, "mentions.json"),
    JSON.stringify({
      cursorTs: "1798562791.967859",
      lastTickAt: "2026-12-29T16:50:00.000Z",
      threads: {
        [openThread.key]: openThread,
        [closedByUserThread.key]: closedByUserThread,
      },
      handled: {},
      handledPrs: {},
      lastIssueScanAt: "",
    })
  );

  // Mark the second thread as already done by Franco in inbox-decisions.json
  await fs.writeFile(
    path.join(tmpDir, "inbox-decisions.json"),
    JSON.stringify({
      "slack:https://picallex.slack.com/archives/C0CK25LJP9P/p1798562791967859": {
        status: "done",
        fingerprint: "1798562791.967859",
        at: "2026-12-29T16:55:00.000Z",
        snoozeUntil: "",
        approvedFor: "",
        approvedText: "",
      },
    })
  );

  const fetchedChannels: string[] = [];
  const closingReply: SlackMatch = {
    ts: "1798563665.360299",
    text: "Conversado en la oficina. Deje creada esta tarea: ITWC-2101",
    user: "U0BTY5Q9L57",
    username: "fbarosco",
    bot: false,
    permalink: "https://picallex.slack.com/archives/C0CRAS37PK7/p1798563665360299?thread_ts=1798561431.831669",
    channel: { id: "C0CRAS37PK7", name: "cx_cvl_pimentel" },
  };

  // Tick 1 (20s after closing reply): detects reply, stores pendingFollowUp, waits quiet window
  const run1 = emptyRun("auto");
  await checkThreadFollowUps(cfg, run1, {
    nowMs: baseMs + 20_000,
    fetchChannelMessages: async (ch) => {
      fetchedChannels.push(ch);
      return ch === "C0CRAS37PK7" ? [closingReply] : [];
    },
  });

  // Closed-by-user channel must NOT be polled
  assert.deepEqual(fetchedChannels, ["C0CRAS37PK7"]);
  assert.deepEqual(run1.updated, []);

  let saved = JSON.parse(await fs.readFile(path.join(tmpDir, "mentions.json"), "utf8"));
  assert.equal(saved.threads[openThread.key].status, "done");
  assert.equal(saved.threads[openThread.key].pendingFollowUp.latestTs, "1798563665.360299");
  assert.equal(saved.threads[openThread.key].pendingFollowUp.messages.length, 1);

  // Tick 2 (100s after closing reply, still inside 2-min poll throttle): promotes pendingFollowUp without re-polling Slack!
  const run2 = emptyRun("auto");
  await checkThreadFollowUps(cfg, run2, {
    nowMs: baseMs + 100_000,
    fetchChannelMessages: async (ch) => {
      fetchedChannels.push(ch);
      return [];
    },
  });

  assert.deepEqual(fetchedChannels, ["C0CRAS37PK7"]); // No extra Slack API call!
  assert.deepEqual(run2.updated, [openThread.key]);

  saved = JSON.parse(await fs.readFile(path.join(tmpDir, "mentions.json"), "utf8"));
  assert.equal(saved.threads[openThread.key].status, "queued");
  assert.equal(saved.threads[openThread.key].analysisMode, "followup");
  assert.equal(saved.threads[openThread.key].mentionTs, "1798562538.416679"); // Preserves original mention fingerprint
});
