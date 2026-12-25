import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultConfig } from "./config.js";
import { resolveDispatchNames, type DispatchRecord } from "./dispatch.js";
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

test("resolveDispatchNames preserves original launch custom names over resume records and survives restarts", () => {
  const sessions = [
    {
      id: "sess-luces",
      provider: "antigravity",
      projectPath: "/home/u/Projects/personal-console",
      startedAt: "2026-12-23T01:59:37.000Z",
    },
    {
      id: "sess-app",
      provider: "antigravity",
      projectPath: "/home/u/Projects/personal-console",
      startedAt: "2026-12-22T16:37:23.000Z",
    },
    {
      id: "sess-resumed-only",
      provider: "claude",
      projectPath: "/home/u/Projects/other",
      startedAt: "2026-12-20T10:00:00.000Z",
    },
  ];
  const dispatches: DispatchRecord[] = [
    {
      id: "d-app",
      at: "2026-12-22T16:37:20.041Z",
      provider: "antigravity",
      environmentId: "dir:/home/u/Projects/personal-console",
      environmentName: "personal-console",
      name: "App Mobile",
      cwd: "/home/u/Projects/personal-console",
      tmuxSession: "ab-agy-app-mobile-133720",
      promptPreview: "Quiero app mobile",
      url: "",
    },
    {
      id: "d-luces",
      at: "2026-12-23T01:59:33.615Z",
      provider: "antigravity",
      environmentId: "dir:/home/u/Projects/personal-console",
      environmentName: "personal-console",
      name: "Luces",
      cwd: "/home/u/Projects/personal-console",
      tmuxSession: "ab-agy-luces-225933",
      promptPreview: "Mover luces",
      url: "",
    },
    {
      id: "d-luces-resume",
      at: "2026-12-25T00:44:40.956Z",
      provider: "antigravity",
      environmentId: "dir:/home/u/Projects/personal-console",
      environmentName: "personal-console",
      name: "Migrar Luces de Mac a Server",
      sessionId: "sess-luces",
      cwd: "/home/u/Projects/personal-console",
      tmuxSession: "ab-agy-migrar-luces-214440",
      promptPreview: "Sesión reactivada",
      url: "",
    },
    {
      id: "d-resume-only",
      at: "2026-12-24T12:00:00.000Z",
      provider: "claude",
      environmentId: "dir:/home/u/Projects/other",
      environmentName: "other",
      name: "Custom Resumed",
      sessionId: "sess-resumed-only",
      cwd: "/home/u/Projects/other",
      tmuxSession: "ab-claude-custom-120000",
      promptPreview: "Sesión reactivada",
      url: "",
    },
  ];

  const resolved = resolveDispatchNames(sessions, dispatches);
  assert.equal(resolved.get("sess-luces"), "Luces");
  assert.equal(resolved.get("sess-app"), "App Mobile");
  assert.equal(resolved.get("sess-resumed-only"), "Custom Resumed");
});

test("scanFleet applies historical dispatch custom names to 30-day sessions without live tmux", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-fleet-name-test-"));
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

    const d5 = new Date(Date.now() - 5 * 24 * 3600_000);
    const dispatchAt = new Date(d5.getTime() - 4000);
    await writeClaudeTranscript(
      claudeProjectsDir,
      "proj-a",
      "sess-named-5d",
      "Auto prompt title that should be overridden",
      d5.toISOString(),
      d5
    );

    const cfg = {
      ...defaultConfig(),
      claudeProjectsDir,
      claudeSessionsDir,
      codexDir,
      codexIndexFile: path.join(tmp, "codex-index.jsonl"),
      antigravityDir,
      fleetWindowHours: 24,
    };

    const histScan = await scanFleet(cfg, {
      windowHours: DEFAULT_HISTORY_DAYS * 24,
      historicalOutsideLiveWindow: true,
      dispatchHistory: [
        {
          id: "d-5d",
          at: dispatchAt.toISOString(),
          provider: "claude",
          environmentId: "dir:/tmp/demo-project",
          environmentName: "demo-project",
          name: "Mi Sesion Guardada",
          cwd: "/tmp/demo-project",
          tmuxSession: "ab-claude-mi-sesion-100000",
          promptPreview: "Auto prompt title",
          url: "",
        },
      ],
    });

    const hit = histScan.sessions.find((s) => s.id === "sess-named-5d");
    assert.ok(hit);
    assert.equal(hit.name, "Mi Sesion Guardada");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFleet keeps recent Antigravity CLI sessions visible as waiting_input while forcing >24h history to ended", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-agy-cli-test-"));
  try {
    const claudeProjectsDir = path.join(tmp, "claude-projects");
    const claudeSessionsDir = path.join(tmp, "claude-sessions");
    const codexDir = path.join(tmp, "codex-sessions");
    const agyCliDir = path.join(tmp, "antigravity-cli");
    await Promise.all([
      fs.mkdir(claudeProjectsDir, { recursive: true }),
      fs.mkdir(claudeSessionsDir, { recursive: true }),
      fs.mkdir(codexDir, { recursive: true }),
      fs.mkdir(agyCliDir, { recursive: true }),
    ]);

    const writeAgy = async (id: string, tsDate: Date) => {
      const logDir = path.join(agyCliDir, "brain", id, ".system_generated", "logs");
      await fs.mkdir(logDir, { recursive: true });
      const fp = path.join(logDir, "transcript.jsonl");
      const iso = tsDate.toISOString();
      const lines = [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: iso,
          content: "<USER_REQUEST>Hola agente</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: iso,
          content: "Listo",
        }),
      ];
      await fs.writeFile(fp, lines.join("\n") + "\n", "utf8");
      await fs.utimes(fp, tsDate, tsDate);
    };

    const now = Date.now();
    await writeAgy("agy-recent", new Date(now - 2 * 3600_000));
    await writeAgy("agy-old-5d", new Date(now - 5 * 24 * 3600_000));

    const cfg = {
      ...defaultConfig(),
      claudeProjectsDir,
      claudeSessionsDir,
      codexDir,
      codexIndexFile: path.join(tmp, "codex-index.jsonl"),
      antigravityDir: agyCliDir,
      fleetWindowHours: 24,
    };

    const live = await scanFleet(cfg, { dispatchHistory: [] });
    const recent = live.sessions.find((s) => s.id === "agy-recent");
    assert.ok(recent);
    assert.equal(recent.client, "cli");
    assert.equal(recent.liveStatus, "waiting_input");

    const hist = await scanFleet(cfg, {
      windowHours: DEFAULT_HISTORY_DAYS * 24,
      historicalOutsideLiveWindow: true,
      dispatchHistory: [],
    });
    const old = hist.sessions.find((s) => s.id === "agy-old-5d");
    assert.ok(old);
    assert.equal(old.liveStatus, "ended");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
