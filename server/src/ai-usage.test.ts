import assert from "node:assert/strict";
import test from "node:test";
import {
  mergeAiUsagePayloads,
  parseAgyUsageOutput,
  parseClaudeQuotaPayload,
  parseCodexRateLimitsText,
  type NodeAiUsagePayload,
} from "./ai-usage.js";
import { costUsd, loadPricing } from "./pricing.js";

test("parseAgyUsageOutput extracts groups, 5h/weekly windows, and expired resets", () => {
  const now = Date.parse("2026-12-19T20:00:00Z");
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Gemini Neon, Gemini Carbon",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.26,
                reset_time: "2026-12-22T15:12:50Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.32,
                reset_time: "2026-12-19T21:31:47Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.4,
                reset_time: "2026-12-19T18:00:00Z", // already expired
              },
            ],
          },
        ],
      },
    },
  });

  const q = parseAgyUsageOutput(`spinner...\n${sample}`, now);
  assert.ok(q);
  assert.equal(q.provider, "antigravity");
  assert.equal(q.available, true);
  assert.equal(q.groups.length, 2);
  // 5h should be sorted before weekly
  assert.equal(q.groups[0].windows[0].window, "5h");
  assert.equal(q.groups[0].windows[0].remainingPct, 32);
  assert.equal(q.groups[0].windows[0].usedPct, 68);
  assert.equal(q.groups[0].windows[1].window, "weekly");
  assert.equal(q.groups[0].windows[1].remainingPct, 26);
  assert.equal(q.groups[0].windows[1].usedPct, 74);
  // Expired bucket resets to 100% remaining / 0% used
  assert.equal(q.groups[1].windows[0].expired, true);
  assert.equal(q.groups[1].windows[0].usedPct, 0);
  assert.equal(q.groups[1].windows[0].remainingPct, 100);
});

test("parseCodexRateLimitsText reads latest token_count rate_limits from jsonl", () => {
  const now = Date.parse("2026-12-19T20:00:00Z");
  const lines = [
    JSON.stringify({
      timestamp: "2026-12-19T19:00:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "plus",
          primary: { used_percent: 20, window_minutes: 300, resets_at: Math.floor(now / 1000) + 3600 },
        },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-19T19:50:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "plus",
          primary: { used_percent: 61.5, window_minutes: 300, resets_at: Math.floor(now / 1000) + 7200 },
          secondary: { used_percent: 24, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 86400 * 3 },
        },
      },
    }),
  ].join("\n");

  const q = parseCodexRateLimitsText(lines, now);
  assert.ok(q);
  assert.equal(q.provider, "codex");
  assert.equal(q.plan, "plus");
  assert.equal(q.fetchedAt, "2026-12-19T19:50:00.000Z");
  assert.equal(q.groups[0].windows.length, 2);
  assert.equal(q.groups[0].windows[0].usedPct, 61.5);
  assert.equal(q.groups[0].windows[0].remainingPct, 38.5);
  assert.equal(q.groups[0].windows[1].window, "weekly");
  assert.equal(q.groups[0].windows[1].usedPct, 24);
});

test("parseClaudeQuotaPayload handles both statusLine and OAuth payloads", () => {
  const now = Date.parse("2026-12-19T20:00:00Z");
  const statusLine = parseClaudeQuotaPayload(
    {
      rate_limits: {
        five_hour: { used_percentage: 34.4, resets_at: Math.floor(now / 1000) + 5400 },
        seven_day: { used_percentage: 12.1, resets_at: Math.floor(now / 1000) + 86400 * 4 },
      },
      updatedAt: "2026-12-19T19:58:00Z",
    },
    "claude_statusline",
    "2026-12-19T19:58:00Z",
    now
  );
  assert.ok(statusLine);
  assert.equal(statusLine.source, "claude_statusline");
  assert.equal(statusLine.groups[0].windows[0].usedPct, 34.4);
  assert.equal(statusLine.groups[0].windows[1].usedPct, 12.1);

  const oauth = parseClaudeQuotaPayload(
    {
      five_hour: { utilization: 54.0, resets_at: "2026-12-19T23:00:00Z" },
      seven_day: { utilization: 39.2, resets_at: "2026-12-24T12:00:00Z" },
      seven_day_opus: { utilization: 70.0, resets_at: "2026-12-24T12:00:00Z" },
    },
    "claude_oauth",
    "2026-12-19T20:00:00Z",
    now
  );
  assert.ok(oauth);
  assert.equal(oauth.source, "claude_oauth");
  assert.equal(oauth.groups.length, 2);
  assert.equal(oauth.groups[0].windows[0].usedPct, 54);
  assert.equal(oauth.groups[1].windows[0].usedPct, 70);
});

test("mergeAiUsagePayloads combines local and remote hosts and deduplicates quotas", () => {
  const local: NodeAiUsagePayload = {
    hostname: "macbook",
    platform: "darwin",
    range: { from: "2026-12-19", to: "2026-12-19", fromMs: 0, toMs: 1 },
    quotas: [
      {
        provider: "antigravity",
        available: false,
        source: "none",
        fetchedAt: "2026-12-19T20:00:00Z",
        groups: [],
      },
      {
        provider: "claude",
        available: true,
        source: "claude_statusline",
        fetchedAt: "2026-12-19T19:59:00Z",
        groups: [
          {
            id: "claude-plan",
            name: "Claude",
            windows: [
              { id: "c5", label: "5 horas", window: "5h", usedPct: 40, remainingPct: 60, resetsAt: null },
            ],
          },
        ],
      },
    ],
    summary: {
      sessions: 2,
      messages: 20,
      durationMs: 600_000,
      tokensIn: 1000,
      tokensOut: 500,
      cacheReadTokens: 8500,
      cacheWriteTokens: 0,
      totalTokens: 10_000,
      cacheHitRate: 89.5,
      costUsd: 0.5,
    },
    byProvider: [
      {
        provider: "claude",
        sessions: 2,
        messages: 20,
        durationMs: 600_000,
        tokensIn: 1000,
        tokensOut: 500,
        cacheReadTokens: 8500,
        cacheWriteTokens: 0,
        totalTokens: 10_000,
        cacheHitRate: 89.5,
        costUsd: 0.5,
        liveSessions: 1,
      },
    ],
    byModel: [
      {
        provider: "claude",
        model: "claude-sonnet-4",
        sessions: 2,
        messages: 20,
        durationMs: 600_000,
        tokensIn: 1000,
        tokensOut: 500,
        cacheReadTokens: 8500,
        cacheWriteTokens: 0,
        totalTokens: 10_000,
        cacheHitRate: 89.5,
        costUsd: 0.5,
      },
    ],
    daily: [
      {
        date: "2026-12-19",
        durationMs: 600_000,
        tokensIn: 1000,
        tokensOut: 500,
        cacheReadTokens: 8500,
        cacheWriteTokens: 0,
        totalTokens: 10_000,
        costUsd: 0.5,
        sessions: 2,
      },
    ],
    topSessions: [
      {
        id: "s-mac",
        provider: "claude",
        title: "Local work",
        project: "console",
        model: "claude-sonnet-4",
        durationMs: 600_000,
        tokensIn: 1000,
        tokensOut: 500,
        cacheReadTokens: 8500,
        cacheWriteTokens: 0,
        totalTokens: 10_000,
        costUsd: 0.5,
        messages: 20,
        lastActivityMs: 100,
        live: true,
      },
    ],
    liveSessions: 1,
    scannedAt: "2026-12-19T20:00:00Z",
  };

  const remotePayload: NodeAiUsagePayload = {
    hostname: "pop-os",
    platform: "linux",
    range: local.range,
    quotas: [
      {
        provider: "antigravity",
        available: true,
        source: "agy_cli",
        fetchedAt: "2026-12-19T20:00:00Z",
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            windows: [
              { id: "g5", label: "5 horas", window: "5h", usedPct: 68, remainingPct: 32, resetsAt: null },
            ],
          },
        ],
      },
    ],
    summary: {
      sessions: 1,
      messages: 10,
      durationMs: 300_000,
      tokensIn: 2000,
      tokensOut: 1000,
      cacheReadTokens: 17_000,
      cacheWriteTokens: 0,
      totalTokens: 20_000,
      cacheHitRate: 89.5,
      costUsd: 0.3,
    },
    byProvider: [
      {
        provider: "antigravity",
        sessions: 1,
        messages: 10,
        durationMs: 300_000,
        tokensIn: 2000,
        tokensOut: 1000,
        cacheReadTokens: 17_000,
        cacheWriteTokens: 0,
        totalTokens: 20_000,
        cacheHitRate: 89.5,
        costUsd: 0.3,
        liveSessions: 1,
      },
    ],
    byModel: [
      {
        provider: "antigravity",
        model: "Gemini Neon (High)",
        sessions: 1,
        messages: 10,
        durationMs: 300_000,
        tokensIn: 2000,
        tokensOut: 1000,
        cacheReadTokens: 17_000,
        cacheWriteTokens: 0,
        totalTokens: 20_000,
        cacheHitRate: 89.5,
        costUsd: 0.3,
      },
    ],
    daily: [
      {
        date: "2026-12-19",
        durationMs: 300_000,
        tokensIn: 2000,
        tokensOut: 1000,
        cacheReadTokens: 17_000,
        cacheWriteTokens: 0,
        totalTokens: 20_000,
        costUsd: 0.3,
        sessions: 1,
      },
    ],
    topSessions: [
      {
        id: "s-pop",
        provider: "antigravity",
        title: "Remote work",
        project: "personal-console",
        model: "Gemini Neon (High)",
        durationMs: 300_000,
        tokensIn: 2000,
        tokensOut: 1000,
        cacheReadTokens: 17_000,
        cacheWriteTokens: 0,
        totalTokens: 20_000,
        costUsd: 0.3,
        messages: 10,
        lastActivityMs: 200,
        live: true,
      },
    ],
    liveSessions: 1,
    scannedAt: "2026-12-19T20:00:00Z",
  };

  const merged = mergeAiUsagePayloads(
    local,
    [
      { id: "pop-os", name: "Pop!_OS", online: true, payload: remotePayload },
      { id: "offline-box", name: "Lab", online: false, error: "Timeout" },
    ],
    (rid, rawId) => `remote:${rid}:${rawId}`
  );

  assert.equal(merged.summary.sessions, 3);
  assert.equal(merged.summary.totalTokens, 30_000);
  assert.equal(merged.summary.costUsd, 0.8);
  assert.equal(merged.byHost.length, 3);
  assert.equal(merged.byHost[2].online, false);
  // Antigravity quota came from Pop!_OS even though local had available=false
  const agy = merged.quotas.find((q) => q.provider === "antigravity");
  assert.ok(agy && agy.available);
  assert.equal(agy.hostName, "Pop!_OS");
  // Top sessions should be sorted by totalTokens desc and remote ID encoded
  assert.equal(merged.topSessions[0].id, "remote:pop-os:s-pop");
  assert.equal(merged.topSessions[0].hostName, "Pop!_OS");
});

test("pricing supports Antigravity Gemini model names case-insensitively", async () => {
  const table = await loadPricing();
  const usd = costUsd(
    {
      model: "Gemini Neon (High)",
      tokensIn: 1_000_000,
      tokensOut: 100_000,
      cacheReadTokens: 10_000_000,
      cacheWriteTokens: 0,
    },
    table
  );
  assert.ok(usd > 0, `expected non-zero cost, got ${usd}`);
});
