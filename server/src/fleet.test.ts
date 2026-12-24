import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "./config.js";
import { DEFAULT_HISTORY_DAYS, scanFleet } from "./fleet.js";

async function writeClaudeTranscript(
  projectsDir: string,
  slug: string,
  id: string,
  prompt: string,
  tsIso: string,
  mtimeDate: Date
): Promise<string> {
  const dir = path.join(projectsDir, slug);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${id}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId: id,
      cwd: "/tmp/demo-project",
      timestamp: tsIso,
      message: { role: "user", content: prompt },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: id,
      timestamp: tsIso,
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Listo" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }),
  ];
  await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");
  await fs.utimes(filePath, mtimeDate, mtimeDate);
  return filePath;
}

test("scanFleet respects 24h live window by default and scans up to 30d when windowHours is expanded", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-fleet-test-"));
  try {
    const claudeProjectsDir = path.join(tmp, "claude-projects");
    const claudeSessionsDir = path.join(tmp, "claude-sessions");
    const codexDir = path.join(tmp, "codex-sessions");
    const antigravityDir = path.join(tmp, "antigravity");
    await Promise.all([
      fs.mkdir(claudeProjectsDir, { recursive: true }),
      fs.mkdir(claudeSessionsDir, { recursive: true }),
      fs.mkdir(codexDir, { recursive: true }),
      fs.mkdir(antigravityDir, { recursive: true }),
    ]);

    const now = Date.now();
    const h2 = new Date(now - 2 * 3600_000);
    const d10 = new Date(now - 10 * 24 * 3600_000);
    const d45 = new Date(now - 45 * 24 * 3600_000);

    await writeClaudeTranscript(claudeProjectsDir, "proj-a", "sess-recent", "Recent task", h2.toISOString(), h2);
    await writeClaudeTranscript(claudeProjectsDir, "proj-a", "sess-10d", "10 days ago task", d10.toISOString(), d10);
    await writeClaudeTranscript(claudeProjectsDir, "proj-a", "sess-45d", "45 days ago task", d45.toISOString(), d45);

    const cfg = {
      ...defaultConfig(),
      claudeProjectsDir,
      claudeSessionsDir,
      codexDir,
      codexIndexFile: path.join(tmp, "codex-index.jsonl"),
      antigravityDir,
      fleetWindowHours: 24,
    };

    const liveScan = await scanFleet(cfg);
    const liveIds = liveScan.sessions.filter((s) => s.provider === "claude").map((s) => s.id);
    assert.deepEqual(liveIds, ["sess-recent"]);

    const histScan = await scanFleet(cfg, {
      windowHours: DEFAULT_HISTORY_DAYS * 24,
      historicalOutsideLiveWindow: true,
    });
    const histClaude = histScan.sessions.filter((s) => s.provider === "claude");
    assert.deepEqual(
      histClaude.map((s) => s.id),
      ["sess-recent", "sess-10d"]
    );
    const oldSess = histClaude.find((s) => s.id === "sess-10d");
    assert.ok(oldSess);
    assert.equal(oldSess.liveStatus, "ended");
    assert.deepEqual(oldSess.running, []);
    assert.equal(oldSess.pendingQuestion, null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
