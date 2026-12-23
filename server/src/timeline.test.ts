import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectPrUrls, readTranscript } from "./timeline.js";

test("collectPrUrls keeps real PR links and ignores code spans and dummy URLs", () => {
  const prs = new Set<string>();
  collectPrUrls(
    [
      "Abrí el PR: https://github.com/picallex/coherence/pull/97",
      "En backticks: `https://github.com/picallex/fake/pull/1`",
      "Dummy corto: https://github.com/a/b/pull/1 y https://github.com/org/repo/pull/42",
      "```ts\nconst url = 'https://github.com/picallex/inside-code/pull/99';\n```",
    ].join("\n"),
    prs
  );
  assert.deepEqual([...prs], ["https://github.com/picallex/coherence/pull/97"]);
});

test("readTranscript ignores PR URLs inside tool calls and thinking blocks", async () => {
  const tmp = path.join(os.tmpdir(), `ab-timeline-test-${Date.now()}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-16T20:00:00Z",
      content: "<USER_REQUEST>Revisá esto</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-16T20:01:00Z",
      thinking: "ejemplo https://github.com/picallex/from-thinking/pull/10",
      tool_calls: [
        {
          name: "run_command",
          args: { CommandLine: "echo https://github.com/picallex/from-tool/pull/20" },
        },
      ],
      content: "Listo, ver https://github.com/picallex/coherence/pull/97",
    }),
  ];
  await fs.writeFile(tmp, lines.join("\n") + "\n", "utf8");
  try {
    const t = await readTranscript(tmp, "antigravity");
    assert.deepEqual(t.prs, ["https://github.com/picallex/coherence/pull/97"]);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
});

test("readTranscript pairs Antigravity ask_question items with GENERIC answers and formats markdown cleanly", async () => {
  const tmp = path.join(os.tmpdir(), `ab-timeline-agy-qa-${Date.now()}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-12-23T01:59:37Z",
      content: "<USER_REQUEST>Quiero mover Home Assistant</USER_REQUEST>",
    }),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-23T02:00:51Z",
      tool_calls: [
        {
          name: "ask_question",
          args: {
            questions: JSON.stringify([
              {
                question: "¿Cómo querés pasar Home Assistant?",
                options: ["(Recommended) Migrar /config", "Empezar limpio"],
              },
              {
                question: "¿Dónde sigue personal-console?",
                options: ["(Recommended) En la Mac", "En pop-os"],
              },
            ]),
          },
        },
      ],
    }),
    JSON.stringify({
      type: "GENERIC",
      created_at: "2026-12-23T02:01:12Z",
      content: [
        "Created At: 2026-12-22T23:01:12-03:00",
        "Completed At: 2026-12-22T23:13:24-03:00",
        "Duration: 12m12s",
        "A1: (Recommended) Migrar /config",
        "A2: (Recommended) En la Mac",
      ].join("\n"),
    }),
  ];
  await fs.writeFile(tmp, lines.join("\n") + "\n", "utf8");
  try {
    const t = await readTranscript(tmp, "antigravity");
    const qaEv = t.events.find((e) => e.kind === "assistant");
    assert.ok(qaEv);
    assert.ok(qaEv.qa);
    assert.equal(qaEv.qa.length, 2);
    assert.equal(qaEv.qa[0].question, "¿Cómo querés pasar Home Assistant?");
    assert.equal(qaEv.qa[0].answer, "(Recommended) Migrar /config");
    assert.equal(qaEv.qa[1].answer, "(Recommended) En la Mac");
    assert.match(qaEv.text, /\*\*¿Cómo querés pasar Home Assistant\?\*\*\n> Migrar \/config/);
    assert.doesNotMatch(qaEv.text, /Empezar limpio/);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
});

test("readTranscript pairs Claude AskUserQuestion items with toolUseResult answers", async () => {
  const tmp = path.join(os.tmpdir(), `ab-timeline-claude-qa-${Date.now()}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-18T18:53:00.000Z",
      message: { role: "user", content: "Ajustá esto" },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-18T18:54:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_q1",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  header: "Alcance",
                  question: "¿Qué incluimos?",
                  options: [{ label: "Solo server" }, { label: "Server y UI" }],
                },
              ],
            },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-18T18:55:00.000Z",
      toolUseResult: { answers: { "¿Qué incluimos?": "Server y UI" } },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_q1", content: "User answered Server y UI" }],
      },
    }),
  ];
  await fs.writeFile(tmp, lines.join("\n") + "\n", "utf8");
  try {
    const t = await readTranscript(tmp, "claude");
    const qaEv = t.events.find((e) => e.kind === "assistant");
    assert.ok(qaEv?.qa);
    assert.equal(qaEv.qa[0].header, "Alcance");
    assert.equal(qaEv.qa[0].answer, "Server y UI");
    assert.match(qaEv.text, /\*\*Alcance · ¿Qué incluimos\?\*\*\n> Server y UI/);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
});
