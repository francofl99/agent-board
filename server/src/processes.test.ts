import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-processes-"));
process.env.AGENT_BOARD_DIR = tmpDir;

const [
  { defaultMentionsConfig, loadAppConfig, saveAppConfig },
  { inSchedule, sanitizeSchedulePatch },
  {
    extractPortableMentionsConfig,
    getActiveProcessesForRemote,
    getHubProcessesOverview,
    switchProcessHost,
  },
  { inboxView },
] = await Promise.all([
  import("./config.js"),
  import("./mentions.js"),
  import("./processes.js"),
  import("./inbox.js"),
]);

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("inSchedule checks custom day-of-week sets and hour windows", () => {
  const sched = { enabled: true, intervalSec: 60, fromHour: 9, toHour: 18, days: [1, 3, 5] };
  // 2026-12-14 is Monday (1), 2026-12-15 is Tuesday (2), 2026-12-16 is Wednesday (3)
  assert.equal(inSchedule(sched, new Date(2026, 11, 14, 10, 0)), true);
  assert.equal(inSchedule(sched, new Date(2026, 11, 15, 10, 0)), false);
  assert.equal(inSchedule(sched, new Date(2026, 11, 16, 8, 59)), false);
  assert.equal(inSchedule(sched, new Date(2026, 11, 16, 18, 0)), false);
  assert.equal(inSchedule(sched, new Date(2026, 11, 16, 17, 30)), true);
});

test("sanitizeSchedulePatch validates min interval, hours, and active days", () => {
  const cur = { enabled: false, intervalSec: 60, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] };
  const ok = sanitizeSchedulePatch("slack", cur, {
    enabled: true,
    intervalSec: 30,
    fromHour: 8,
    toHour: 20,
    days: [5, 1, 1, 3],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.patch, { enabled: true, intervalSec: 30, fromHour: 8, toHour: 20, days: [1, 3, 5] });
  }
  assert.equal(sanitizeSchedulePatch("slack", cur, { intervalSec: 10 }).ok, false);
  assert.equal(sanitizeSchedulePatch("mirror", cur, { intervalSec: 45 }).ok, false);
  assert.equal(sanitizeSchedulePatch("mirror", cur, { intervalSec: 120 }).ok, true);
  assert.equal(sanitizeSchedulePatch("prs", cur, { fromHour: 19, toHour: 9 }).ok, false);
  assert.equal(sanitizeSchedulePatch("prs", cur, { days: [] }).ok, false);
});

test("loadAppConfig migrates legacy mentions config into per-process schedules", async () => {
  await fs.writeFile(
    path.join(tmpDir, "app.json"),
    JSON.stringify({
      mentions: {
        enabled: true,
        intervalSec: 45,
        fromHour: 8,
        toHour: 20,
        weekdaysOnly: false,
        prReviewEnabled: true,
        issueReviewEnabled: false,
        issueIntervalMin: 15,
      },
    })
  );
  const cfg = await loadAppConfig();
  assert.deepEqual(cfg.processes.hosts, {
    slack: "local",
    prs: "local",
    mirror: "local",
    mail: "local",
    notes: "local",
  });
  assert.equal(cfg.processes.schedules.slack.enabled, true);
  assert.equal(cfg.processes.schedules.slack.intervalSec, 45);
  assert.deepEqual(cfg.processes.schedules.slack.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(cfg.processes.schedules.prs.enabled, true);
  assert.equal(cfg.processes.schedules.mirror.enabled, false);
  assert.equal(cfg.processes.schedules.mirror.intervalSec, 900);
});

test("extractPortableMentionsConfig omits OS-specific paths", () => {
  const m = defaultMentionsConfig();
  m.cwd = "/Users/franco/Projects/Picallex/picallex";
  m.claudeBin = "/Users/franco/.local/bin/claude";
  m.mirrorBin = "/Users/franco/.local/bin/mirror";
  m.prReviewSkill = "/Users/franco/Projects/franco-harness/SKILL.md";
  m.ignoredChannels = ["notifications"];
  m.maxBudgetUsd = 3.5;

  const portable = extractPortableMentionsConfig(m);
  assert.equal(portable.maxBudgetUsd, 3.5);
  assert.equal(portable.prBaseBranch, "master");
  assert.deepEqual(portable.ignoredChannels, ["notifications"]);
  assert.equal("cwd" in portable, false);
  assert.equal("claudeBin" in portable, false);
  assert.equal("mirrorBin" in portable, false);
  assert.equal("prReviewSkill" in portable, false);
});

test("host switching, preflight gating, suspend summary, and federated inbox against mock node", async () => {
  const TOKEN = "test-node-token-123";
  let remotePrsPreflightOk = false;
  const receivedImports: unknown[] = [];
  const receivedWatchRefs: unknown[] = [];

  const mockNode = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = req.url ?? "/";

    const send = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (url === "/api/node/processes" && req.method === "GET") {
      const m = defaultMentionsConfig();
      const baseSched = { enabled: false, intervalSec: 60, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] };
      const procStatus = (id: "slack" | "prs" | "mirror" | "mail" | "notes", enabled = false) => ({
        id,
        schedule: { ...baseSched, enabled },
        paused: !enabled,
        inSchedule: true,
        ticking: false,
        lastTickAt: "2026-12-19T18:00:00Z",
        nextTickAt: enabled ? "2026-12-19T18:01:00Z" : "",
        running: id === "prs" && enabled ? 1 : 0,
        queued: 0,
        spentToday: 0.42,
        hostSpentToday: 0.42,
        threads: [],
        runs: [],
      });
      const prsEnabled = receivedImports.length > 0;
      send(200, {
        hostname: "pop-os",
        platform: "linux",
        config: m,
        hostSpentToday: 0.42,
        runningTotal: prsEnabled ? 1 : 0,
        preflight: {
          slack: { ok: true, checks: [{ id: "claude", label: "Claude CLI", ok: true, severity: "error", detail: "ok" }] },
          prs: {
            ok: remotePrsPreflightOk,
            checks: [
              {
                id: "claude",
                label: "Claude CLI",
                ok: remotePrsPreflightOk,
                severity: "error",
                detail: remotePrsPreflightOk ? "/home/franco-noxi/.local/bin/claude" : "falta claude",
              },
            ],
          },
          mirror: { ok: false, checks: [{ id: "mirror", label: "Mirror CLI", ok: false, severity: "error", detail: "falta" }] },
          mail: { ok: false, checks: [{ id: "gmailAuth", label: "Gmail OAuth", ok: false, severity: "error", detail: "falta" }] },
          notes: { ok: true, checks: [{ id: "claude", label: "Claude CLI", ok: true, severity: "error", detail: "ok" }] },
        },
        processes: {
          slack: procStatus("slack", false),
          prs: procStatus("prs", prsEnabled),
          mirror: procStatus("mirror", false),
          mail: procStatus("mail", false),
          notes: procStatus("notes", false),
        },
      });
      return;
    }

    if (url === "/api/node/processes/prs/import" && req.method === "POST") {
      receivedImports.push(body);
      send(200, { status: { id: "prs" }, config: defaultMentionsConfig() });
      return;
    }

    if (url === "/api/node/processes/watch-refs" && req.method === "POST") {
      receivedWatchRefs.push(body);
      send(200, { ok: true });
      return;
    }

    if (url === "/api/node/processes/prs/inbox-data" && req.method === "GET") {
      send(200, {
        processId: "prs",
        items: [
          {
            id: "pr:picallex/picallex#777",
            label: "C1",
            source: "pr",
            priority: "orange",
            now: false,
            title: "picallex#777 · Fix remoto",
            hint: "Listo para aprobar",
            where: "picallex#777 · DM ana",
            who: "ana",
            since: "2026-12-19T18:00:00Z",
            url: "https://github.com/picallex/picallex/pull/777",
            fingerprint: "abc1234",
            summary: "Revisado desde Noxi",
            suggestion: "- Aprobar",
            findings: [],
            action: null,
            executed: null,
          },
        ],
        handled: [],
        handledPrs: {
          "pr:picallex/picallex#555": { at: "2026-12-19T18:00:00Z", reason: "merged", headSha: "deadbeef" },
        },
        autopilotNote: null,
        cwd: "/home/franco-noxi/Projects/Picallex/picallex",
      });
      return;
    }

    if (url === "/api/node/processes/summary" && req.method === "GET") {
      send(200, { enabledIds: ["prs"], runningIds: ["prs"], inScheduleIds: ["prs"] });
      return;
    }

    send(404, { error: "not found" });
  });

  await new Promise<void>((resolve) => mockNode.listen(0, "127.0.0.1", resolve));
  const addr = mockNode.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await saveAppConfig({
      remotes: [
        {
          id: "pop-os",
          name: "Noxi",
          url: baseUrl,
          token: TOKEN,
          sshHost: "franco-noxi@pop-os",
          enabled: true,
        },
      ],
      processes: {
        hosts: { slack: "local", prs: "local", mirror: "local", mail: "local", notes: "local" },
        schedules: {
          slack: { enabled: false, intervalSec: 60, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] },
          prs: { enabled: true, intervalSec: 60, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] },
          mirror: { enabled: false, intervalSec: 1800, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] },
          mail: { enabled: false, intervalSec: 900, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] },
          notes: { enabled: false, intervalSec: 300, fromHour: 9, toHour: 19, days: [1, 2, 3, 4, 5] },
        },
      },
    });

    // 1. Preflight fails on destination -> blocked with 409
    const blocked = await switchProcessHost("prs", "pop-os");
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.status, 409);

    // 2. Once preflight passes -> switches cleanly, pauses local, transfers portable config
    remotePrsPreflightOk = true;
    const switched = await switchProcessHost("prs", "pop-os");
    assert.equal(switched.ok, true);
    assert.equal(receivedImports.length, 1);
    const afterCfg = await loadAppConfig();
    assert.equal(afterCfg.processes.hosts.prs, "pop-os");
    assert.equal(afterCfg.processes.schedules.prs.enabled, false, "local prs paused after migration");

    const overview = await getHubProcessesOverview(afterCfg);
    const prsView = overview.processes.find((p) => p.id === "prs");
    assert.equal(prsView?.hostId, "pop-os");
    assert.equal(prsView?.hostName, "Noxi");
    assert.equal(prsView?.hostOnline, true);

    // 3. Suspend warning summary sees active & running remote process
    const activeInfo = await getActiveProcessesForRemote(afterCfg, afterCfg.remotes[0]);
    assert.deepEqual(
      activeInfo.enabled.map((x) => x.id),
      ["prs"]
    );
    assert.deepEqual(
      activeInfo.running.map((x) => x.id),
      ["prs"]
    );

    // 4. Federated inbox merges remote PR item + hides local inbox.json PR settled by Noxi
    await fs.writeFile(
      path.join(tmpDir, "inbox.json"),
      JSON.stringify({
        generatedAt: "2026-12-19T17:00:00Z",
        items: [
          {
            id: "pr:picallex/picallex#555",
            label: "P1",
            source: "pr",
            priority: "orange",
            now: false,
            title: "Already merged PR",
            hint: "",
            where: "picallex#555",
            who: "dev",
            since: "2026-12-19T16:00:00Z",
            url: "https://github.com/picallex/picallex/pull/555",
            fingerprint: "deadbeef",
            summary: "",
            suggestion: "",
            findings: [],
            action: null,
            executed: null,
          },
        ],
      })
    );
    const view = await inboxView();
    assert.deepEqual(
      view.items.map((i) => i.id),
      ["pr:picallex/picallex#777"]
    );
    assert.equal(view.items[0].hostId, "pop-os");
    assert.equal(view.items[0].hostName, "Noxi");
  } finally {
    await new Promise<void>((resolve) => mockNode.close(() => resolve()));
  }

  // 5. After mock node shuts down -> inbox degrades gracefully with sourcesDown entry
  const degraded = await inboxView();
  assert.ok(degraded.report.sourcesDown.some((s) => s.source === "PRs (Noxi)"));
});
