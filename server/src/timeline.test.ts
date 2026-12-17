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
