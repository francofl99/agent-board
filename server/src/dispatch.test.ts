import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  browseDirectories,
  buildResumeCommand,
  buildTmuxAttachCommand,
  collectForceKillTmuxTargets,
  composePrompt,
  createCustomEnvironment,
  deleteCustomEnvironment,
  detectTmuxBlockingDialog,
  discoverProjectWorkspaces,
  enrichSessionWithTmuxPrompt,
  loadCustomEnvironments,
  parseTmuxInteractivePrompt,
  resolveDispatchMetadata,
  resumeSessionInTmux,
  SAFE_TMUX_TARGET_RE,
  saveUploadedAttachments,
} from "./dispatch.js";
import type { AppConfig } from "./config.js";
import type { FleetSession } from "./types.js";

function baseSession(overrides: Partial<FleetSession> = {}): FleetSession {
  return {
    id: "sess-1",
    provider: "claude",
    client: "cli",
    status: "working",
    projectSlug: "coherence",
    projectPath: "/tmp/coherence",
    gitBranch: "main",
    title: "Test",
    preview: "",
    lastMessage: "",
    lastMessageRole: "assistant",
    pullRequests: [],
    running: [],
    pendingQuestion: null,
    model: "claude-opus",
    tokensOut: 0,
    tokensIn: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    startedAt: "2026-12-18T18:53:00.000Z",
    recentMessages: [],
    scheduledTask: "",
    syncKey: "sess-1",
    messageCount: 2,
    lastActivity: "2026-12-18T18:54:00.000Z",
    sizeBytes: 100,
    active: true,
    filePath: "/tmp/sess-1.jsonl",
    name: "Test",
    processName: "",
    pid: 123,
    liveStatus: "working",
    costUsd: 0,
    group: "",
    notes: "",
    dismissed: false,
    dismissedAt: "",
    ...overrides,
  };
}

test("parseTmuxInteractivePrompt parses Claude Code AskUserQuestion pane", () => {
  const pane = [
    "⏺ Radar marcó la tarea de Jira como sin respaldo.",
    "────────────────────────────────────────────────────────────────────────────────",
    "  Ask · Ajuste",
    "",
    "  │ Radar mandó «Tarea de Jira sin respaldo» por la nota «Lo escalé a Meli». ¿Qué ajusto?",
    "  ❯ 1. Escalar a persona no cuenta (Recommended)",
    "       «Escalé/pasé a <Nombre>» deja de contar como tarea de Jira.",
    "    2. Solo bajar la espera",
    "       El aviso se mantiene, pero se acorta la espera de 24 h.",
    "    3. Las dos cosas",
    "       Excluir las escaladas a una persona y además acortar la espera.",
    "    4. Type something else",
    "",
    "  ↑/↓ to navigate · enter to select · esc to cancel",
  ].join("\n");

  const parsed = parseTmuxInteractivePrompt(pane);
  assert.ok(parsed);
  assert.equal(parsed.header, "Ajuste");
  assert.equal(
    parsed.question,
    "Radar mandó «Tarea de Jira sin respaldo» por la nota «Lo escalé a Meli». ¿Qué ajusto?"
  );
  assert.equal(parsed.focusedNum, 1);
  assert.equal(parsed.multiSelect, false);
  assert.equal(parsed.allowCustom, true);
  assert.equal(parsed.options.length, 4);
  assert.equal(parsed.options[0].label, "Escalar a persona no cuenta (Recommended)");
  assert.equal(parsed.options[0].description, "«Escalé/pasé a <Nombre>» deja de contar como tarea de Jira.");
  assert.equal(parsed.options[0].focused, true);
  assert.equal(parsed.options[3].isCustom, true);
});

test("parseTmuxInteractivePrompt parses permission prompt and multi-select checkboxes", () => {
  const permPane = [
    "────────────────────────────────────────────────────────────",
    "  Do you want to proceed?",
    "  ❯ 1. Yes",
    "    2. Yes, and don't ask again for git push",
    "    3. No",
    "",
    "  Esc to cancel",
  ].join("\n");

  const perm = parseTmuxInteractivePrompt(permPane);
  assert.ok(perm);
  assert.equal(perm.question, "Do you want to proceed?");
  assert.equal(perm.multiSelect, false);
  assert.equal(perm.allowCustom, false);
  assert.equal(perm.options.length, 3);
  assert.equal(perm.focusedNum, 1);

  const multiPane = [
    "────────────────────────────────────────────────────────────",
    "  Ask · Features",
    "  │ ¿Cuáles activamos?",
    "    1. [✓] Logs",
    "  ❯ 2. [ ] Métricas",
    "    3. [ ] Alertas",
    "    4. Type something else",
    "",
    "  Space to toggle · Enter to submit · Esc to cancel",
  ].join("\n");

  const multi = parseTmuxInteractivePrompt(multiPane);
  assert.ok(multi);
  assert.equal(multi.multiSelect, true);
  assert.equal(multi.focusedNum, 2);
  assert.equal(multi.options[0].selected, true);
  assert.equal(multi.options[1].selected, false);
  assert.equal(multi.allowCustom, true);
});

test("parseTmuxInteractivePrompt returns null for idle Claude CLI pane and plain prose lists", () => {
  const idlePane = [
    "⏺ Abrí los dos PRs:",
    "  1. Radar: https://github.com/org/repo/pull/1",
    "  2. Galaxy: https://github.com/org/repo/pull/2",
    "────────────────────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────────────────────",
    "  Model: Opus 5.5 | Context: [███░░░░░] 174k/1.0M (17%)",
    "  ⏵⏵ auto mode on (shift+tab to cycle)",
  ].join("\n");

  assert.equal(parseTmuxInteractivePrompt(idlePane), null);

  const proseOnly = [
    "Opciones:",
    "  1. Primera",
    "  2. Segunda",
  ].join("\n");
  assert.equal(parseTmuxInteractivePrompt(proseOnly), null);
});

test("enrichSessionWithTmuxPrompt flips working session to waiting_input and tracks multi-question step", () => {
  const perm = parseTmuxInteractivePrompt(
    [
      "────────────────────────────────────────────────────────────",
      "  Do you want to run npm test?",
      "  ❯ 1. Yes",
      "    2. No",
      "  Esc to cancel",
    ].join("\n")
  );
  const enrichedPerm = enrichSessionWithTmuxPrompt(baseSession(), perm);
  assert.equal(enrichedPerm.liveStatus, "waiting_input");
  assert.equal(enrichedPerm.pendingQuestion?.kind, "prompt");
  assert.equal(enrichedPerm.pendingQuestion?.questions[0].options.length, 2);

  const multiAskSession = baseSession({
    status: "waiting_user",
    liveStatus: "waiting_input",
    pendingQuestion: {
      toolUseId: "t1",
      kind: "ask_user",
      allowCustom: true,
      questions: [
        { header: "Paso 1", question: "¿Primera pregunta?", multiSelect: false, options: [{ label: "A" }, { label: "B" }] },
        { header: "Paso 2", question: "¿Segunda pregunta?", multiSelect: false, options: [{ label: "C", description: "Desc completa C" }, { label: "D" }] },
      ],
    },
  });
  const step2Pane = parseTmuxInteractivePrompt(
    [
      "────────────────────────────────────────────────────────────",
      "  Ask · Paso 2",
      "  │ ¿Segunda pregunta?",
      "  ❯ 1. C",
      "    2. D",
      "    3. Type something else",
      "  ↑/↓ to navigate · enter to select · esc to cancel",
    ].join("\n")
  );
  const enrichedStep2 = enrichSessionWithTmuxPrompt(multiAskSession, step2Pane);
  assert.equal(enrichedStep2.pendingQuestion?.activeIndex, 1);
  assert.equal(enrichedStep2.pendingQuestion?.questions[1].options[0].description, "Desc completa C");
});

test("SAFE_TMUX_TARGET_RE and buildTmuxAttachCommand support dispatch sessions and manual tmux panes", () => {
  assert.equal(SAFE_TMUX_TARGET_RE.test("ab-agy-agent-board-170000"), true);
  assert.equal(SAFE_TMUX_TARGET_RE.test("3:0.0"), true);
  assert.equal(SAFE_TMUX_TARGET_RE.test("noxi-work:1.2"), true);
  assert.equal(SAFE_TMUX_TARGET_RE.test("-bad"), false);
  assert.equal(SAFE_TMUX_TARGET_RE.test("3; rm -rf /"), false);

  assert.equal(
    buildTmuxAttachCommand("/usr/bin/tmux", "ab-agy-test-123"),
    "'/usr/bin/tmux' attach -t 'ab-agy-test-123'"
  );
  assert.equal(
    buildTmuxAttachCommand("/usr/bin/tmux", "3:0.0"),
    "'/usr/bin/tmux' select-window -t '3:0' \\; select-pane -t '3:0.0' \\; attach -t '3'"
  );
});

test("saveUploadedAttachments saves files, deduplicates names, and composes prompt", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-att-test-"));
  const targetDir = path.join(tmpDir, "reply-files");
  try {
    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const pdfBytes = Buffer.from("%PDF-1.4 sample");
    const saved = await saveUploadedAttachments(
      [
        { name: "../captura.png", mimeType: "image/png", dataBase64: `data:image/png;base64,${pngBytes.toString("base64")}` },
        { name: "captura.png", mimeType: "image/png", dataBase64: pngBytes.toString("base64") },
        { name: "spec.pdf", mimeType: "application/pdf", dataBase64: pdfBytes.toString("base64") },
      ],
      targetDir
    );
    assert.equal(saved.length, 3);
    assert.equal(saved[0].name, "captura.png");
    assert.equal(saved[1].name, "2-captura.png");
    assert.equal(saved[0].isImage, true);
    assert.equal(saved[2].isImage, false);
    assert.deepEqual(await fs.readFile(saved[0].path), pngBytes);
    assert.deepEqual(await fs.readFile(saved[2].path), pdfBytes);

    const promptOnlyAtts = composePrompt("", [], saved.map((a) => a.path));
    assert.match(promptOnlyAtts, /Archivos adjuntos/);
    assert.ok(promptOnlyAtts.includes(saved[0].path));

    const promptWithText = composePrompt("Mirá esto", [], [saved[0].path]);
    assert.ok(promptWithText.startsWith("Mirá esto\n\nArchivos adjuntos"));

    await assert.rejects(
      () =>
        saveUploadedAttachments(
          Array.from({ length: 7 }, (_, i) => ({
            name: `f${i}.txt`,
            dataBase64: Buffer.from("x").toString("base64"),
          })),
          path.join(tmpDir, "too-many")
        ),
      /Máximo 6 archivos adjuntos/
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildResumeCommand formats safe tmux resume commands for claude, antigravity, and codex", () => {
  assert.deepEqual(buildResumeCommand("claude", "/usr/local/bin/claude", "sess-123"), [
    "'/usr/local/bin/claude'",
    "--permission-mode",
    "auto",
    "--resume",
    "'sess-123'",
  ]);
  assert.deepEqual(buildResumeCommand("antigravity", "/home/u/.local/bin/agy", "337d-abc"), [
    "'/home/u/.local/bin/agy'",
    "--mode",
    "auto",
    "--resume",
    "'337d-abc'",
  ]);
  assert.deepEqual(buildResumeCommand("codex", "/opt/homebrew/bin/codex", "thread-9"), [
    "'/opt/homebrew/bin/codex'",
    "resume",
    "'thread-9'",
  ]);
});

test("parseTmuxInteractivePrompt ignores user numbered-list messages in agy/Claude panes", () => {
  const agyWorkingPane = [
    "────────────────────────────────────────────────────────────────────────────────",
    "> 1. Arreglar el bug de notificaciones",
    "  2. Revisar el scroll del chat",
    "",
    "⠋ Thinking... (esc to cancel)",
    "────────────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────────────",
    "? for shortcuts                                        auto · Gemini Neon · high",
  ].join("\n");
  assert.equal(parseTmuxInteractivePrompt(agyWorkingPane), null);

  const bareNumberedListWithEsc = [
    "────────────────────────────────────────────────────────────────────────────────",
    "> 1. Primera tarea",
    "  2. Segunda tarea",
    "  Esc to cancel",
  ].join("\n");
  assert.equal(parseTmuxInteractivePrompt(bareNumberedListWithEsc), null);

  const spinnerOnly = [
    "────────────────────────────────────────────────────────────────────────────────",
    "  Contexto previo",
    "  ❯ 1. Primera tarea",
    "    2. Segunda tarea",
    "  ⠋ Working... (esc to cancel)",
  ].join("\n");
  assert.equal(parseTmuxInteractivePrompt(spinnerOnly), null);
});

test("enrichSessionWithTmuxPrompt ignores pane prompt when options mirror the user's own message", () => {
  const userListSession = baseSession({
    lastMessageRole: "user",
    lastMessage: "Haceme estas dos cosas:\n1. Limpiar caché\n2. Correr tests",
    pendingQuestion: null,
  });
  const fakePanePrompt = parseTmuxInteractivePrompt(
    [
      "────────────────────────────────────────────────────────────────────────────────",
      "  Haceme estas dos cosas:",
      "  ❯ 1. Limpiar caché",
      "    2. Correr tests",
      "  Esc to cancel",
    ].join("\n")
  );
  assert.ok(fakePanePrompt);
  const out = enrichSessionWithTmuxPrompt(userListSession, fakePanePrompt);
  assert.equal(out.pendingQuestion, null);
  assert.equal(out.liveStatus, "working");
});

test("parseTmuxInteractivePrompt parses Antigravity CLI (agy) ask_question pane", () => {
  const agyQuestionPane = [
    "? ¿Cómo querés pasar Home Assistant a este server (pop-os)?",
    "? ¿Dónde va a seguir corriendo personal-console por ahora?",
    "? Si migramos la config o actualizamos el .env de la Mac, ¿cómo preferís",
    "hacerlo?",
    "",
    "Question",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "Question 1/3: ¿Cómo querés pasar Home Assistant a este server (pop-os)?",
    "",
    "> 1. (Recommended) Migrar el /config existente de la Mac (mantiene luces,",
    "habitaciones, escenas y HA_TOKEN)",
    "  2. Empezar con un Home Assistant limpio en pop-os y volver a configurar las",
    "integraciones",
    "  3. Write-in...",
    "",
    "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
    "esc to cancel   \tauto · Gemini Neon · high · ⚑ 1 needs you · alt+[ agents",
  ].join("\n");

  const parsed = parseTmuxInteractivePrompt(agyQuestionPane);
  assert.ok(parsed);
  assert.equal(parsed.question, "Question 1/3: ¿Cómo querés pasar Home Assistant a este server (pop-os)?");
  assert.equal(parsed.focusedNum, 1);
  assert.equal(parsed.multiSelect, false);
  assert.equal(parsed.allowCustom, true);
  assert.equal(parsed.options.length, 3);
  assert.equal(
    parsed.options[0].label,
    "(Recommended) Migrar el /config existente de la Mac (mantiene luces, habitaciones, escenas y HA_TOKEN)"
  );
  assert.equal(parsed.options[0].focused, true);
  assert.equal(
    parsed.options[1].label,
    "Empezar con un Home Assistant limpio en pop-os y volver a configurar las integraciones"
  );
  assert.equal(parsed.options[2].label, "Write-in...");
  assert.equal(parsed.options[2].isCustom, true);

  const agyMultiPane = [
    "Question",
    "────────────────────────────────────────────────────────────────────────────────",
    "",
    "Question 2/3: ¿Qué querés migrar?",
    "",
    "  1. ☑ Home Assistant",
    "> 2. ☐ Luz Bluetooth",
    "  3. Write-in...",
    "",
    "  ↑/↓ Navigate · space Toggle · enter Submit · esc Skip",
    "esc to cancel   \tauto · Gemini Neon · high · ⚑ 1 needs you · alt+[ agents",
  ].join("\n");

  const multi = parseTmuxInteractivePrompt(agyMultiPane);
  assert.ok(multi);
  assert.equal(multi.multiSelect, true);
  assert.equal(multi.focusedNum, 2);
  assert.equal(multi.allowCustom, true);
  assert.equal(multi.options[0].selected, true);
  assert.equal(multi.options[1].selected, false);
  assert.equal(multi.options[1].focused, true);
  assert.equal(multi.options[2].isCustom, true);

  const agySession = baseSession({
    provider: "antigravity",
    status: "working",
    liveStatus: "working",
    pendingQuestion: {
      toolUseId: "call_ask_1",
      kind: "ask_user",
      allowCustom: true,
      questions: [
        {
          question: "¿Cómo querés pasar Home Assistant a este server (pop-os)?",
          multiSelect: false,
          options: [
            { label: "(Recommended) Migrar el /config existente de la Mac (mantiene luces, habitaciones, escenas y HA_TOKEN)" },
            { label: "Empezar con un Home Assistant limpio en pop-os y volver a configurar las integraciones" },
          ],
        },
        {
          question: "¿Qué querés migrar?",
          multiSelect: true,
          options: [{ label: "Home Assistant" }, { label: "Luz Bluetooth" }],
        },
      ],
    },
  });
  const enriched1 = enrichSessionWithTmuxPrompt(agySession, parsed);
  assert.equal(enriched1.liveStatus, "waiting_input");
  assert.equal(enriched1.status, "waiting_user");
  assert.equal(enriched1.pendingQuestion?.activeIndex, 0);

  const enriched2 = enrichSessionWithTmuxPrompt(agySession, multi);
  assert.equal(enriched2.pendingQuestion?.activeIndex, 1);
});

test("browseDirectories lists subdirectories, detects git repos, and skips hidden/node_modules", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-browse-"));
  try {
    await fs.mkdir(path.join(dir, "alpha-repo", ".git"), { recursive: true });
    await fs.mkdir(path.join(dir, "beta-folder"), { recursive: true });
    await fs.mkdir(path.join(dir, ".hidden-dir"), { recursive: true });
    await fs.mkdir(path.join(dir, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(dir, "readme.md"), "hi\n");

    const res = await browseDirectories(dir);
    assert.equal(res.path, path.resolve(dir));
    assert.equal(res.isGitRepo, false);
    assert.deepEqual(
      res.entries.map((e) => ({ name: e.name, isGitRepo: e.isGitRepo })),
      [
        { name: "alpha-repo", isGitRepo: true },
        { name: "beta-folder", isGitRepo: false },
      ]
    );

    const withHidden = await browseDirectories(dir, { showHidden: true });
    assert.ok(withHidden.entries.some((e) => e.name === ".hidden-dir"));
    assert.ok(!withHidden.entries.some((e) => e.name === "node_modules"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("custom dispatch environments create, persist, deduplicate additionalDirs, and delete", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-custom-env-"));
  try {
    const mainDir = path.join(dir, "my-repo");
    const extraDir = path.join(dir, "shared-lib");
    const storeFile = path.join(dir, "dispatch-environments.json");
    await fs.mkdir(mainDir, { recursive: true });
    await fs.mkdir(extraDir, { recursive: true });

    const created = await createCustomEnvironment(
      {
        name: "My Full Stack",
        cwd: mainDir,
        additionalDirs: [mainDir, extraDir, extraDir],
      },
      storeFile
    );
    assert.ok(created.id.startsWith("custom-my-full-stack-"));
    assert.equal(created.name, "My Full Stack");
    assert.equal(created.cwd, path.resolve(mainDir));
    assert.deepEqual(created.additionalDirs, [path.resolve(extraDir)]);
    assert.equal(created.provider, "all");

    const loaded = await loadCustomEnvironments(storeFile);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, created.id);

    const deleted = await deleteCustomEnvironment(created.id, storeFile);
    assert.equal(deleted, true);
    assert.deepEqual(await loadCustomEnvironments(storeFile), []);
    assert.equal(await deleteCustomEnvironment("missing-id", storeFile), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("discoverProjectWorkspaces finds nested git repos inside a top-level git container", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ab-ws-nested-"));
  try {
    await fs.mkdir(path.join(root, "Picallex", ".git"), { recursive: true });
    await fs.mkdir(path.join(root, "Picallex", "coherence", ".git"), { recursive: true });
    await fs.mkdir(path.join(root, "Picallex", "interno-corestudio", ".git"), { recursive: true });
    await fs.mkdir(path.join(root, "Picallex", "node_modules", "pkg", ".git"), { recursive: true });

    const found = await discoverProjectWorkspaces(undefined, [root]);
    const names = found.map((w) => w.name).sort();
    assert.deepEqual(names, ["Picallex", "coherence", "interno-corestudio"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("resolveDispatchMetadata carries custom environmentName even for unnamed sessions", () => {
  const meta = resolveDispatchMetadata(
    [
      {
        id: "sess-custom",
        provider: "claude",
        projectPath: "/home/u/Projects/Picallex/coherence",
        startedAt: "2026-12-30T13:20:22.000Z",
      },
    ],
    [
      {
        id: "d-1",
        at: "2026-12-30T13:20:18.000Z",
        provider: "claude",
        environmentId: "custom-internos-abc123",
        environmentName: "Internos",
        cwd: "/home/u/Projects/Picallex/coherence",
        tmuxSession: "ab-claude-internos-102018",
        promptPreview: "Revisá Core Studio",
        url: "",
      },
    ]
  );

  assert.deepEqual(meta.get("sess-custom"), {
    environmentId: "custom-internos-abc123",
    environmentName: "Internos",
  });
});

test("collectForceKillTmuxTargets returns only alive ab-* tmux sessions for the session", () => {
  const history = [
    { sessionId: "sess-1", tmuxSession: "ab-claude-app-100000" },
    { sessionId: "sess-1", tmuxSession: "ab-claude-app-100500" }, // dead
    { sessionId: "sess-2", tmuxSession: "ab-claude-other-101000" }, // other session
  ];
  const active = new Set([
    "ab-claude-app-100000",
    "ab-claude-orig-095000",
    "ab-claude-other-101000",
    "personal:0.0",
    "work",
  ]);
  const targets = collectForceKillTmuxTargets("sess-1", history, active, [
    "ab-claude-orig-095000",
    "ab-claude-app-100000", // duplicate
    "personal:0.0", // manual user pane: must never be killed
    "work", // non ab-* session: must never be killed
  ]);
  assert.deepEqual(targets.sort(), ["ab-claude-app-100000", "ab-claude-orig-095000"]);
});

test("detectTmuxBlockingDialog catches open Claude /mcp dialogs and ignores normal panes", () => {
  const mcpDialogPane = [
    "❯ /mcp",
    "────────────────────────────────────────────────────────────────────────────────",
    "  Get current user info",
    "  claude.ai Atlassian",
    "  Tool name:  atlassianUserInfo",
    "  esc to go back",
    "",
  ].join("\n");
  assert.equal(detectTmuxBlockingDialog(mcpDialogPane), "esc to go back");

  const normalIdlePane = [
    "────────────────────────────────────────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────────────────────────────────────────",
    "  ⏵⏵ auto mode on (shift+tab to cycle)",
  ].join("\n");
  assert.equal(detectTmuxBlockingDialog(normalIdlePane), null);

  const normalWorkingPane = [
    "  ⠋ Thinking... (esc to cancel)",
  ].join("\n");
  assert.equal(detectTmuxBlockingDialog(normalWorkingPane), null);

  const proseMentioningEscWithPrompt = [
    "Si se traba en esc to go back, cerralo.",
    "────────────────────────────────────────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────────────────────────────────────────",
    "  ⏵⏵ auto mode on (shift+tab to cycle)",
  ].join("\n");
  assert.equal(detectTmuxBlockingDialog(proseMentioningEscWithPrompt), null);
});

test("resumeSessionInTmux reuses by default and kills + relaunches when force=true", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ab-force-resume-"));
  const stateFile = path.join(dir, "tmux-sessions.txt");
  const logFile = path.join(dir, "tmux-calls.log");
  const fakeTmux = path.join(dir, "fake-tmux.sh");
  const fakeClaude = path.join(dir, "fake-claude.sh");
  const historyFile = path.join(dir, "history.jsonl");
  const dispatchDir = path.join(dir, "dispatches");
  const cwd = path.join(dir, "repo");

  try {
    await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(
      stateFile,
      ["ab-claude-prev-110000", "ab-claude-launch-105000", "work"].join("\n") + "\n"
    );
    await fs.writeFile(fakeClaude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.writeFile(
      fakeTmux,
      [
        "#!/bin/sh",
        `STATE=${JSON.stringify(stateFile)}`,
        `LOG=${JSON.stringify(logFile)}`,
        'echo "$@" >> "$LOG"',
        'cmd="$1"',
        'if [ "$cmd" = "list-sessions" ]; then',
        '  cat "$STATE" 2>/dev/null || true',
        "  exit 0",
        "fi",
        'if [ "$cmd" = "list-panes" ]; then',
        "  exit 0",
        "fi",
        'if [ "$cmd" = "capture-pane" ]; then',
        '  echo "Claude running..."',
        "  exit 0",
        "fi",
        'if [ "$cmd" = "kill-session" ]; then',
        '  target="$3"',
        '  grep -v -F -x "$target" "$STATE" > "$STATE.tmp" 2>/dev/null || true',
        '  mv "$STATE.tmp" "$STATE"',
        "  exit 0",
        "fi",
        'if [ "$cmd" = "new-session" ]; then',
        '  name="$4"',
        '  echo "$name" >> "$STATE"',
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n") + "\n",
      { mode: 0o755 }
    );

    await fs.writeFile(
      historyFile,
      JSON.stringify({
        id: "d-prev",
        at: "2026-12-30T11:00:00.000Z",
        provider: "claude",
        environmentId: `dir:${cwd}`,
        environmentName: "repo",
        name: "Mi sesión",
        sessionId: "sess-inconsistent",
        cwd,
        tmuxSession: "ab-claude-prev-110000",
        promptPreview: "Sesión reactivada",
        url: "",
      }) + "\n"
    );

    const cfg = {
      dispatch: {
        tmuxBin: fakeTmux,
        claudeBin: fakeClaude,
        antigravityBin: "",
        codexBin: "",
        claudePresetsFile: "",
        antigravityProjectsDir: "",
        codexGlobalStateFile: "",
        tailscalePort: 8443,
      },
    } as AppConfig;

    // 1. Default resume reuses the already-alive linked tmux session.
    const normal = await resumeSessionInTmux(
      cfg,
      { id: "sess-inconsistent", provider: "claude", projectPath: cwd, name: "Mi sesión" },
      { historyFile, dispatchDir }
    );
    assert.equal(normal.reused, true);
    assert.equal(normal.forced, false);
    assert.deepEqual(normal.killedTmuxSessions, []);
    assert.equal(normal.dispatch.tmuxSession, "ab-claude-prev-110000");

    // 2. Force resume kills both linked and matched ab-* sessions, leaves "work" untouched, and spawns a fresh tmux session.
    const forced = await resumeSessionInTmux(
      cfg,
      { id: "sess-inconsistent", provider: "claude", projectPath: cwd, name: "Mi sesión" },
      {
        force: true,
        knownTmuxSessions: ["ab-claude-launch-105000", "work"],
        historyFile,
        dispatchDir,
      }
    );
    assert.equal(forced.reused, false);
    assert.equal(forced.forced, true);
    assert.deepEqual(forced.killedTmuxSessions.sort(), [
      "ab-claude-launch-105000",
      "ab-claude-prev-110000",
    ]);
    assert.notEqual(forced.dispatch.tmuxSession, "ab-claude-prev-110000");
    assert.equal(forced.dispatch.promptPreview, "Sesión reactivada forzosamente");
    assert.equal(forced.dispatch.sessionId, "sess-inconsistent");

    const remainingSessions = (await fs.readFile(stateFile, "utf8"))
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    assert.ok(remainingSessions.includes("work"));
    assert.ok(remainingSessions.includes(forced.dispatch.tmuxSession));
    assert.ok(!remainingSessions.includes("ab-claude-prev-110000"));
    assert.ok(!remainingSessions.includes("ab-claude-launch-105000"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
