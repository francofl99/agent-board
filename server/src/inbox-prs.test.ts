import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { InboxItem } from "./inbox.js";
import type { RunLog } from "./mentions.js";
import type { PrRef, PrStateSnapshot } from "./pr-review.js";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-pr-check-"));
process.env.AGENT_BOARD_DIR = tmpDir;

const [{ markHandledPrs, markPrHandled }, { loadItems }] = await Promise.all([
  import("./mentions.js"),
  import("./inbox.js"),
]);

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function emptyRun(): RunLog {
  return {
    at: new Date().toISOString(),
    trigger: "auto",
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

function prItem(num: number, over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: `pr:picallex/picallex#${num}`,
    label: `P${num}`,
    source: "pr",
    priority: "orange",
    now: false,
    title: `PR #${num}`,
    hint: "",
    where: `picallex#${num}`,
    who: "dev",
    since: "2026-12-17T12:00:00Z",
    url: `https://github.com/picallex/picallex/pull/${num}`,
    fingerprint: "1111aaaa2222",
    summary: "",
    suggestion: "",
    findings: [],
    action: null,
    executed: null,
    ...over,
  };
}

test("markHandledPrs hides merged/closed/approved inbox PRs, settles queued/failed DM PRs, avoids re-querying, and prunes", async () => {
  await fs.writeFile(
    path.join(tmpDir, "inbox.json"),
    JSON.stringify({
      generatedAt: "2026-12-18T12:00:00Z",
      items: [
        prItem(101), // will be MERGED
        prItem(102), // will be CLOSED
        prItem(103, { fingerprint: "aaaa1111" }), // will be APPROVED on aaaa1111
        prItem(104), // stays OPEN
        prItem(105, { id: "note:abc" }), // user note: never hidden by PR check
      ],
    })
  );
  await fs.writeFile(
    path.join(tmpDir, "mentions.json"),
    JSON.stringify({
      cursorTs: "",
      lastTickAt: "",
      handled: {},
      handledPrs: {},
      lastIssueScanAt: "",
      threads: {
        "pr:picallex/external-weflow#286": {
          key: "pr:picallex/external-weflow#286",
          channel: "D1",
          channelName: "",
          threadTs: "",
          mentionTs: "1797340000.000000",
          permalink: "https://picallex.slack.com/archives/D1/p1797340000000000",
          who: "dev",
          text: "https://github.com/picallex/external-weflow/pull/286",
          status: "failed",
          queuedAt: "2026-12-17T12:00:00Z",
          startedAt: "",
          finishedAt: "2026-12-17T12:05:00Z",
          sessionId: "",
          costUsd: 0,
          error: "timeout",
          result: null,
          kind: "pr",
          pr: { repo: "picallex/external-weflow", number: 286, headSha: "", review: null, gate: null, approved: null },
        },
      },
    })
  );

  const queriedBatches: string[][] = [];
  const run1 = emptyRun();
  await markHandledPrs(run1, async (refs: PrRef[]) => {
    queriedBatches.push(refs.map((r) => `${r.repo}#${r.number}`).sort());
    return new Map<string, PrStateSnapshot>([
      ["pr:picallex/picallex#101", { state: "MERGED", headRefOid: "1111aaaa2222", approvedByMe: false }],
      ["pr:picallex/picallex#102", { state: "CLOSED", headRefOid: "1111aaaa2222", approvedByMe: false }],
      ["pr:picallex/picallex#103", { state: "OPEN", headRefOid: "aaaa11119999", approvedByMe: true }],
      ["pr:picallex/picallex#104", { state: "OPEN", headRefOid: "1111aaaa2222", approvedByMe: false }],
      ["pr:picallex/external-weflow#286", { state: "MERGED", headRefOid: "deadbeef", approvedByMe: false }],
    ]);
  });

  // Note PR #105 must NOT be queried; all 4 routine PRs + 1 failed DM PR are queried in one batch.
  assert.deepEqual(queriedBatches, [[
    "picallex/external-weflow#286",
    "picallex/picallex#101",
    "picallex/picallex#102",
    "picallex/picallex#103",
    "picallex/picallex#104",
  ]]);
  assert.equal(run1.skipped.length, 4);

  // Only still-open #104 and the user note remain visible in Bandeja.
  const visible1 = (await loadItems()).map((i) => i.id).sort();
  assert.deepEqual(visible1, ["note:abc", "pr:picallex/picallex#104"]);

  // Failed DM PR #286 was settled and marked done so it won't stick around or retry.
  const stateAfter1 = JSON.parse(await fs.readFile(path.join(tmpDir, "mentions.json"), "utf8"));
  assert.equal(stateAfter1.threads["pr:picallex/external-weflow#286"].status, "done");
  assert.equal(stateAfter1.threads["pr:picallex/external-weflow#286"].pr.gate.state, "MERGED");

  // Second tick: only still-open #104 should be queried (merged/closed/approved are skipped).
  queriedBatches.length = 0;
  await markHandledPrs(emptyRun(), async (refs: PrRef[]) => {
    queriedBatches.push(refs.map((r) => `${r.repo}#${r.number}`).sort());
    return new Map<string, PrStateSnapshot>([
      ["pr:picallex/picallex#104", { state: "OPEN", headRefOid: "1111aaaa2222", approvedByMe: false }],
    ]);
  });
  assert.deepEqual(queriedBatches, [["picallex/picallex#104"]]);

  // New commit arrives on approved PR #103 (fingerprint changes), and #101/#102 drop out of inbox.json.
  await fs.writeFile(
    path.join(tmpDir, "inbox.json"),
    JSON.stringify({
      generatedAt: "2026-12-18T13:00:00Z",
      items: [prItem(103, { fingerprint: "bbbb9999" }), prItem(104)],
    })
  );
  // Before the next tick, #103 is already visible again because its fingerprint moved past the approved head.
  assert.deepEqual((await loadItems()).map((i) => i.id).sort(), ["pr:picallex/picallex#103", "pr:picallex/picallex#104"]);

  queriedBatches.length = 0;
  await markHandledPrs(emptyRun(), async (refs: PrRef[]) => {
    queriedBatches.push(refs.map((r) => `${r.repo}#${r.number}`).sort());
    return new Map<string, PrStateSnapshot>([
      ["pr:picallex/picallex#103", { state: "OPEN", headRefOid: "bbbb99990000", approvedByMe: false }],
      ["pr:picallex/picallex#104", { state: "OPEN", headRefOid: "1111aaaa2222", approvedByMe: false }],
    ]);
  });
  assert.deepEqual(queriedBatches, [["picallex/picallex#103", "picallex/picallex#104"]]);

  const stateAfter2 = JSON.parse(await fs.readFile(path.join(tmpDir, "mentions.json"), "utf8"));
  assert.equal(stateAfter2.handledPrs["pr:picallex/picallex#101"], undefined, "pruned once absent from inbox.json");
  assert.equal(stateAfter2.handledPrs["pr:picallex/picallex#102"], undefined, "pruned once absent from inbox.json");
  assert.equal(stateAfter2.handledPrs["pr:picallex/picallex#103"], undefined, "cleared when new commit is unapproved");
  assert.ok(stateAfter2.handledPrs["pr:picallex/external-weflow#286"], "kept while thread exists");

  // Immediate cleanup helper (used when clicking Approve on a just-merged PR).
  await markPrHandled({ repo: "picallex/picallex", number: 104 }, "merged", "1111aaaa2222");
  assert.deepEqual((await loadItems()).map((i) => i.id), ["pr:picallex/picallex#103"]);
});
