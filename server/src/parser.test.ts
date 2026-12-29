import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isDismissed } from "./fleet.js";
import { parseAntigravitySession, parseCodexSession, parseSession } from "./parser.js";
import { readTranscript } from "./timeline.js";

async function withTempFile(name: string, lines: unknown[], fn: (filePath: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-parser-test-"));
  const filePath = path.join(dir, name);
  const content = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n";
  await fs.writeFile(filePath, content, "utf8");
  try {
    await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test("parseSession derives lastActivity from real turns and ignores file mtime touches and metadata", async () => {
  const userTs = "2026-12-16T19:20:00.000Z";
  const assistantTs = "2026-12-16T19:25:16.151Z";
  await withTempFile(
    "claude-idle-touch.jsonl",
    [
      {
        type: "user",
        timestamp: userTs,
        cwd: "/tmp/repo",
        message: { role: "user", content: "Fix the bug" },
      },
      {
        type: "assistant",
        timestamp: assistantTs,
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Listo, PR abierto." }],
        },
      },
      { type: "system", subtype: "turn_duration", timestamp: "2026-12-16T19:25:16.165Z", durationMs: 5000 },
      { type: "mode", mode: "auto", sessionId: "claude-idle-touch" },
      { type: "pr-link", timestamp: "2026-12-17T18:00:00.000Z", prNumber: 37 },
      { type: "api-request-route", provider: "anthropic" },
    ],
    async (filePath) => {
      // Simulate Claude CLI touching the file ~23h later while idle in tmux.
      const future = new Date("2026-12-17T18:02:18.460Z");
      await fs.utimes(filePath, future, future);

      const s = await parseSession(filePath, "repo");
      assert.ok(s);
      assert.equal(s.status, "waiting_user");
      assert.equal(s.lastActivity, assistantTs);
      assert.equal(isDismissed(s.lastActivity, assistantTs), true);
      assert.equal(isDismissed(s.lastActivity, "2026-12-16T19:25:16.165Z"), true);
    }
  );
});

test("parseSession ignores idleCompaction summaries and local /compact commands", async () => {
  const assistantTs = "2026-12-17T16:42:55.601Z";
  await withTempFile(
    "claude-idle-compact.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-17T16:40:00.000Z",
        cwd: "/tmp/repo",
        message: { role: "user", content: "Revisá los logs" },
      },
      {
        type: "assistant",
        timestamp: assistantTs,
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Abrí el PR #59." }],
        },
      },
      // Automatic idleCompaction ~55m later
      {
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-12-17T17:37:43.490Z",
      },
      {
        type: "user",
        isCompactSummary: true,
        timestamp: "2026-12-17T17:37:43.493Z",
        message: { role: "user", content: "This session is being continued from a previous conversation..." },
      },
      // Local /compact command sequence
      {
        type: "user",
        isMeta: true,
        timestamp: "2026-12-17T17:54:17.885Z",
        message: {
          role: "user",
          content: "<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>",
        },
      },
      {
        type: "user",
        timestamp: "2026-12-17T17:54:17.885Z",
        message: {
          role: "user",
          content: "<command-name>/compact</command-name><command-message>compact</command-message>",
        },
      },
      {
        type: "user",
        timestamp: "2026-12-17T17:54:55.545Z",
        message: {
          role: "user",
          content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>",
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s);
      assert.equal(s.status, "waiting_user");
      assert.equal(s.lastActivity, assistantTs);
      assert.equal(s.lastMessage, "Abrí el PR #59.");
      assert.equal(isDismissed(s.lastActivity, assistantTs), true);
    }
  );
});

test("parseSession advances lastActivity on real user reply or skill slash command and reopens dismissed session", async () => {
  const firstDoneTs = "2026-12-17T16:42:55.601Z";
  const replyTs = "2026-12-17T18:10:00.000Z";
  await withTempFile(
    "claude-real-reply.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-17T16:40:00.000Z",
        message: { role: "user", content: "Hola" },
      },
      {
        type: "assistant",
        timestamp: firstDoneTs,
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Listo" }],
        },
      },
      {
        type: "user",
        timestamp: replyTs,
        message: {
          role: "user",
          content: "<command-message>fix-jira-task</command-message><command-name>/fix-jira-task</command-name>",
        },
      },
      {
        type: "user",
        isMeta: true,
        timestamp: "2026-12-17T18:10:00.050Z",
        message: { role: "user", content: "Expanded skill prompt body" },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s);
      assert.equal(s.status, "working");
      assert.equal(s.lastActivity, replyTs);
      assert.equal(isDismissed(s.lastActivity, firstDoneTs), false);
    }
  );
});

test("parseSession keeps working status and updates lastActivity on tool_result", async () => {
  const toolResultTs = "2026-12-17T16:42:50.573Z";
  await withTempFile(
    "claude-tool-result.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-17T16:40:00.000Z",
        message: { role: "user", content: "Run tests" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-17T16:42:40.831Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
        },
      },
      {
        type: "user",
        timestamp: toolResultTs,
        toolUseResult: { stdout: "ok" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s);
      assert.equal(s.status, "working");
      assert.equal(s.lastActivity, toolResultTs);
    }
  );
});

test("parseCodexSession derives lastActivity from real turns, ignoring later file mtime", async () => {
  const doneTs = "2026-12-06T15:33:16.350Z";
  await withTempFile(
    "codex-session.jsonl",
    [
      {
        type: "session_meta",
        timestamp: "2026-12-06T15:30:00.000Z",
        payload: { id: "codex-1", cwd: "/tmp/repo", originator: "codex_cli_rs" },
      },
      { type: "event_msg", timestamp: "2026-12-06T15:30:01.000Z", payload: { type: "task_started" } },
      {
        type: "response_item",
        timestamp: "2026-12-06T15:30:01.100Z",
        payload: { type: "message", role: "user", content: "Fix bug" },
      },
      {
        type: "response_item",
        timestamp: "2026-12-06T15:33:16.329Z",
        payload: { type: "message", role: "assistant", content: "Fixed!" },
      },
      { type: "event_msg", timestamp: doneTs, payload: { type: "task_complete" } },
      { type: "event_msg", timestamp: "2026-12-06T18:29:33.856Z", payload: { type: "token_count" } },
    ],
    async (filePath) => {
      const later = new Date("2026-12-06T18:29:33.856Z");
      await fs.utimes(filePath, later, later);

      const s = await parseCodexSession(filePath);
      assert.ok(s);
      assert.equal(s.status, "waiting_user");
      assert.equal(s.lastActivity, doneTs);
      assert.equal(isDismissed(s.lastActivity, doneTs), true);
    }
  );
});

test("parseAntigravitySession normalizes created_at and ignores later file mtime", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-agy-test-"));
  const logsDir = path.join(dir, "conv-123", ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  const lines = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-17T16:40:00Z",
      content: "<USER_REQUEST>Check this</USER_REQUEST>",
    },
    {
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-17T16:43:56Z",
      content: "Done!",
    },
  ];
  await fs.writeFile(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  const later = new Date("2026-12-17T19:00:00.000Z");
  await fs.utimes(filePath, later, later);

  try {
    const s = await parseAntigravitySession(filePath);
    assert.ok(s);
    assert.equal(s.status, "waiting_user");
    assert.equal(s.lastActivity, "2026-12-17T16:43:56.000Z");
    assert.equal(isDismissed(s.lastActivity, "2026-12-17T16:43:56Z"), true);
    assert.equal(isDismissed("2026-12-17T16:43:56Z", "2026-12-17T16:43:56.500Z"), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("parseSession detects pending AskUserQuestion as waiting_user and exposes structured options", async () => {
  const askTs = "2026-12-18T18:54:00.000Z";
  await withTempFile(
    "claude-ask-pending.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-18T18:53:12.000Z",
        cwd: "/Users/franco/Projects/Picallex/coherence",
        message: { role: "user", content: "Revisá este hilo de Slack" },
      },
      {
        type: "assistant",
        timestamp: askTs,
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_ask_1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    header: "Ajuste",
                    question: "¿Qué ajusto?",
                    multiSelect: false,
                    options: [
                      { label: "Opción A (Recommended)", description: "Detalle A" },
                      { label: "Opción B", description: "Detalle B" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
      { type: "mode", mode: "auto" },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "coherence");
      assert.ok(s);
      assert.equal(s.status, "waiting_user");
      assert.equal(s.lastActivity, askTs);
      assert.ok(s.pendingQuestion);
      assert.equal(s.pendingQuestion.toolUseId, "toolu_ask_1");
      assert.equal(s.pendingQuestion.kind, "ask_user");
      assert.equal(s.pendingQuestion.allowCustom, true);
      assert.equal(s.pendingQuestion.questions.length, 1);
      assert.equal(s.pendingQuestion.questions[0].header, "Ajuste");
      assert.equal(s.pendingQuestion.questions[0].question, "¿Qué ajusto?");
      assert.equal(s.pendingQuestion.questions[0].options.length, 2);
      assert.equal(s.pendingQuestion.questions[0].options[0].description, "Detalle A");
      assert.ok(s.preview.includes("¿Qué ajusto?"));
      assert.ok(s.recentMessages.some((m) => m.role === "assistant" && m.text.includes("¿Qué ajusto?")));
    }
  );
});

test("parseSession clears pendingQuestion once AskUserQuestion gets a tool_result", async () => {
  await withTempFile(
    "claude-ask-answered.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-18T18:53:12.000Z",
        message: { role: "user", content: "Revisá esto" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-18T18:54:00.000Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_ask_2",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "¿Cuál elegís?",
                    options: [{ label: "A" }, { label: "B" }],
                  },
                ],
              },
            },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-12-18T18:55:00.000Z",
        toolUseResult: { answers: { "¿Cuál elegís?": "A" } },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_ask_2", content: "User answered A" }],
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "coherence");
      assert.ok(s);
      assert.equal(s.status, "working");
      assert.equal(s.pendingQuestion, null);
    }
  );
});

test("parseSession extracts current context metrics, deduplicates streamed turns, ignores synthetic, and tracks compaction", async () => {
  await withTempFile(
    "claude-context.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-23T10:00:00.000Z",
        message: { role: "user", content: "Hola" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-23T10:00:05.000Z",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          usage: { input_tokens: 100, cache_read_input_tokens: 40000, cache_creation_input_tokens: 9900, output_tokens: 500 },
          content: [{ type: "text", text: "Leyendo…" }],
        },
      },
      // Streamed duplicate of msg_1 should not double-count turnCount
      {
        type: "assistant",
        timestamp: "2026-12-23T10:00:05.100Z",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          stop_reason: "tool_use",
          usage: { input_tokens: 100, cache_read_input_tokens: 40000, cache_creation_input_tokens: 9900, output_tokens: 500 },
          content: [{ type: "text", text: "Leyendo…" }],
        },
      },
      // Synthetic assistant error should not overwrite real context usage
      {
        type: "assistant",
        timestamp: "2026-12-23T10:00:08.000Z",
        message: {
          id: "msg_err",
          model: "<synthetic>",
          usage: { input_tokens: 0, output_tokens: 0 },
          content: [{ type: "text", text: "Interrupted" }],
        },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-12-23T10:05:00.000Z",
        compactMetadata: { preTokens: 150000 },
      },
      {
        type: "user",
        isCompactSummary: true,
        timestamp: "2026-12-23T10:05:00.050Z",
        message: { role: "user", content: "Summary..." },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s?.context);
      assert.equal(s.context.usedTokens, 50000);
      assert.equal(s.context.windowTokens, 1000000);
      assert.equal(s.context.usedPct, 5);
      assert.equal(s.context.remainingTokens, 950000);
      assert.equal(s.context.turnCount, 1);
      assert.equal(s.context.compactions, 1);
      assert.equal(s.context.lastCompactedAt, "2026-12-23T10:05:00.000Z");
      assert.equal(s.context.compactedAfterLastTurn, true);
      assert.equal(s.context.preCompactTokens, 150000);

      const tr = await readTranscript(filePath, "claude", s.model);
      assert.deepEqual(tr.context, s.context);
    }
  );
});

test("parseSession keeps initial workspace cwd as projectPath when Claude cd's into a subdirectory", async () => {
  await withTempFile(
    "claude-subdir-cwd.jsonl",
    [
      {
        type: "user",
        timestamp: "2026-12-29T17:16:00.000Z",
        cwd: "/home/u/Projects/Picallex/coherence",
        gitBranch: "main",
        message: { role: "user", content: "Revisá el engine" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-29T17:17:00.000Z",
        cwd: "/home/u/Projects/Picallex/coherence/engine/coherence_engine",
        gitBranch: "feat/lineamientos",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          stop_reason: "end_turn",
          usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 50 },
          content: [{ type: "text", text: "Listo" }],
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "-home-u-Projects-Picallex-coherence");
      assert.ok(s);
      assert.equal(s.projectPath, "/home/u/Projects/Picallex/coherence");
      assert.equal(s.gitBranch, "feat/lineamientos");
    }
  );
});

test("parseSession uses 1M window for Claude 4.6+/5+ models below 200K and preserves 1M after compaction", async () => {
  // 1) claude-opus-5-6 at 184K must report 1M (not 92% of 200K)
  await withTempFile(
    "claude-opus-5-6-1m.jsonl",
    [
      {
        type: "assistant",
        timestamp: "2026-12-29T13:02:00.000Z",
        message: {
          id: "msg_1",
          model: "claude-opus-5-6",
          usage: { input_tokens: 2, cache_read_input_tokens: 170000, cache_creation_input_tokens: 13400, output_tokens: 876 },
          content: [{ type: "text", text: "Ok" }],
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s?.context);
      assert.equal(s.context.windowTokens, 1000000);
      assert.equal(s.context.usedTokens, 183402);
      assert.equal(s.context.usedPct, 18.3);
    }
  );

  // 2) Older 200K model that crossed 200K before compaction must NOT snap back to 200K after compacting
  await withTempFile(
    "claude-4-5-sticky-1m.jsonl",
    [
      {
        type: "assistant",
        timestamp: "2026-12-29T12:00:00.000Z",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 100, cache_read_input_tokens: 240000, cache_creation_input_tokens: 5000, output_tokens: 400 },
          content: [{ type: "text", text: "Working" }],
        },
      },
      {
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-12-29T12:05:00.000Z",
        compactMetadata: { preTokens: 245100 },
      },
      {
        type: "assistant",
        timestamp: "2026-12-29T12:10:00.000Z",
        message: {
          id: "msg_2",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 50, cache_read_input_tokens: 80000, cache_creation_input_tokens: 2000, output_tokens: 200 },
          content: [{ type: "text", text: "After compact" }],
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s?.context);
      assert.equal(s.context.windowTokens, 1000000);
      assert.equal(s.context.usedTokens, 82050);
    }
  );

  // 3) Older 200K model with context-1m beta in api-request reports exact 1M immediately
  await withTempFile(
    "claude-4-5-beta-1m.jsonl",
    [
      {
        type: "api-request",
        querySource: "repl_main_thread",
        params: { model: "claude-sonnet-4-5-20250929", betas: ["context-1m-2025-08-07"] },
      },
      {
        type: "assistant",
        timestamp: "2026-12-29T12:00:00.000Z",
        message: {
          id: "msg_1",
          model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 100, cache_read_input_tokens: 50000, cache_creation_input_tokens: 0, output_tokens: 100 },
          content: [{ type: "text", text: "Hello" }],
        },
      },
    ],
    async (filePath) => {
      const s = await parseSession(filePath, "repo");
      assert.ok(s?.context);
      assert.equal(s.context.windowTokens, 1000000);
      assert.equal(s.context.windowSource, "transcript");
    }
  );
});

test("parseCodexSession uses transcript model_context_window and subtracts cached subset from input_tokens", async () => {
  await withTempFile(
    "codex-context.jsonl",
    [
      {
        type: "session_meta",
        timestamp: "2026-12-23T10:00:00.000Z",
        payload: { id: "codex-ctx", cwd: "/tmp/repo", originator: "codex_cli_rs" },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-23T10:01:00.000Z",
        payload: {
          type: "token_count",
          model: "gpt-5.3-codex",
          info: {
            model_context_window: 258400,
            total_token_usage: { input_tokens: 180000, cached_input_tokens: 140000, output_tokens: 3200 },
            last_token_usage: { input_tokens: 64600, cached_input_tokens: 60000, output_tokens: 800 },
          },
        },
      },
    ],
    async (filePath) => {
      const s = await parseCodexSession(filePath);
      assert.ok(s?.context);
      assert.equal(s.context.windowTokens, 258400);
      assert.equal(s.context.windowSource, "transcript");
      assert.equal(s.context.usedTokens, 64600);
      assert.equal(s.context.lastInputTokens, 4600);
      assert.equal(s.context.lastCacheReadTokens, 60000);
      assert.equal(s.context.lastOutputTokens, 800);
      assert.equal(s.context.usedPct, 25);
      assert.equal(s.context.remainingTokens, 193800);
      assert.equal(s.context.turnCount, 1);
    }
  );
});

test("parseAntigravitySession tracks CHECKPOINT compaction and post-compaction PLANNER_RESPONSE context", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-agy-ctx-"));
  const filePath = path.join(dir, "brain", "conv-ctx-1", ".system_generated", "logs", "transcript.jsonl");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-23T21:00:00Z",
      content: "<USER_REQUEST>Seguimos</USER_REQUEST><USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini Neon (High).</USER_SETTINGS_CHANGE>",
    },
    {
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-23T21:10:00Z",
      model: "gemini-4-neon-high",
      input_tokens: 12000,
      cache_read_tokens: 500000,
      output_tokens: 900,
      content: "Avanzando...",
    },
    {
      type: "CHECKPOINT",
      created_at: "2026-12-23T21:14:22Z",
      input_tokens: 13277,
      cache_read_tokens: 507083,
      output_tokens: 3971,
      content: "# Resuming from a compaction",
    },
    {
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-23T21:15:05Z",
      model: "gemini-4-neon-high",
      input_tokens: 17573,
      cache_read_tokens: 0,
      output_tokens: 258,
      content: "Listo tras compactar.",
    },
  ];
  await fs.writeFile(filePath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  try {
    const s = await parseAntigravitySession(filePath);
    assert.ok(s?.context);
    assert.equal(s.context.windowTokens, 1000000);
    assert.equal(s.context.usedTokens, 17573);
    assert.equal(s.context.usedPct, 1.8);
    assert.equal(s.context.compactions, 1);
    assert.equal(s.context.lastCompactedAt, "2026-12-23T21:14:22Z");
    assert.equal(s.context.compactedAfterLastTurn, false);
    assert.equal(s.context.preCompactTokens, 520360);
    assert.equal(s.context.turnCount, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
