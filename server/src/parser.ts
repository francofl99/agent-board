import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import os from "node:os";
import type { Client, PendingQuestion, PendingQuestionItem, PendingQuestionOption, RawSession, SessionStatus } from "./types.js";
import { deriveAntigravityStatus, primaryWorkspace, readAntigravityState, readGitBranch } from "./antigravity.js";
import { buildContextMetrics, createContextAccumulator, recordTranscriptContext } from "./pricing.js";
import { collectPrUrls } from "./timeline.js";

export const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");
export const CODEX_DIR = path.join(os.homedir(), ".codex", "sessions");
export const ANTIGRAVITY_DIR = path.join(os.homedir(), ".gemini", "antigravity");
const ACTIVE_WINDOW_MS = 10 * 60 * 1000; // session touched < 10 min ago => "active now"
const MAX_LEN = 140;

// Wrapper blocks Codex injects into the first user turn; not real prompts.
const NOISE_PREFIXES = ["<environment_context>", "<user_instructions>"];
function isNoise(text: string): boolean {
  return NOISE_PREFIXES.some((p) => text.trimStart().startsWith(p));
}

// Infer status from the last real message turn (evaluated at sync time, i.e. when
// there was activity): the agent closed its turn => waiting for the user; a pending
// user message or an in-flight tool call => working; no messages => idle.
function deriveStatus(lastRole: string, lastStop: string | null): SessionStatus {
  if (lastRole === "assistant") return lastStop === "tool_use" ? "working" : "waiting_user";
  if (lastRole === "user") return "working";
  return "idle";
}

// Claude stamps every transcript record with the app it came from; Codex stamps the
// session_meta with an originator string. Both distinguish terminal from desktop.
function clientFromEntrypoint(entrypoint: string): Client {
  if (entrypoint === "") return "";
  return entrypoint.includes("desktop") ? "desktop" : "cli";
}

function clientFromOriginator(originator: string): Client {
  if (originator === "") return "";
  return /desktop|vscode|app/i.test(originator) ? "desktop" : "cli";
}

interface PendingWork {
  id: string;
  name: string;
  kind: "agent" | "background";
  startedAt: string;
  endsWithNotification: boolean;
}

// Codex reports turn boundaries directly, so its status comes from those rather than
// from guessing at the last message's role.
function deriveCodexStatus(started: number, done: number, messages: number): SessionStatus {
  if (started > done) return "working";
  if (messages > 0) return "waiting_user";
  return "idle";
}

// The exec input is a snippet of JS calling tools.exec_command; the command string
// inside it is the only human-readable part.
function commandOf(input: unknown): string {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const cmd = text.match(/cmd:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  return cmd !== undefined ? cmd.replace(/\\n/g, " ") : "exec";
}

function truncate(s: string, max: number = MAX_LEN): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== "string" || raw === "") return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

const LOCAL_COMMAND_OUTPUT_RE = /^<local-command-(?:stdout|stderr)>/;

// content can be a string or an array of blocks ({ type, text, ... })
// "<command-name>/jira-autopilot</command-name><command-args>x</command-args>" -> "/jira-autopilot x".
export function slashCommandOf(text: string): string {
  const name = text.match(/<command-name>([^<]+)<\/command-name>/)?.[1]?.trim() ?? "";
  if (name === "") return "";
  const args = text.match(/<command-args>([^<]*)<\/command-args>/)?.[1]?.trim() ?? "";
  return args !== "" ? `${name} ${args}` : name;
}

const ASK_TOOL_RE = /^(AskUserQuestion|ask_question|request_user_input)$/i;

function normalizeQuestionOptions(raw: unknown): PendingQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingQuestionOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const label = item.trim();
      if (label !== "") out.push({ label });
    } else if (item && typeof item === "object") {
      const label = String((item as any).label ?? (item as any).title ?? (item as any).text ?? "").trim();
      if (label === "") continue;
      const desc = String((item as any).description ?? "").trim();
      out.push(desc !== "" ? { label, description: desc } : { label });
    }
  }
  return out;
}

export function extractPendingQuestion(
  toolName: string,
  input: unknown,
  toolUseId?: string,
  at?: string
): PendingQuestion | null {
  if (!ASK_TOOL_RE.test(toolName)) return null;
  let obj: any = input;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      const text = obj.trim();
      if (text === "") return null;
      return {
        ...(toolUseId ? { toolUseId } : {}),
        kind: "ask_user",
        questions: [{ question: text, multiSelect: false, options: [] }],
        allowCustom: true,
        ...(at ? { at } : {}),
      };
    }
  }
  if (!obj || typeof obj !== "object") return null;

  let rawQuestions = obj.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      rawQuestions = null;
    }
  }

  const questions: PendingQuestionItem[] = [];
  if (Array.isArray(rawQuestions)) {
    for (const q of rawQuestions) {
      if (!q || typeof q !== "object") continue;
      const question = String((q as any).question ?? "").trim();
      if (question === "") continue;
      const header = String((q as any).header ?? "").trim();
      questions.push({
        ...(header !== "" ? { header } : {}),
        question,
        multiSelect: Boolean((q as any).multiSelect ?? (q as any).is_multi_select),
        options: normalizeQuestionOptions((q as any).options),
      });
    }
  } else if (typeof obj.question === "string" && obj.question.trim() !== "") {
    const header = typeof obj.header === "string" ? obj.header.trim() : "";
    questions.push({
      ...(header !== "" ? { header } : {}),
      question: obj.question.trim(),
      multiSelect: Boolean(obj.multiSelect ?? obj.is_multi_select),
      options: normalizeQuestionOptions(obj.options),
    });
  }

  if (questions.length === 0) return null;
  return {
    ...(toolUseId ? { toolUseId } : {}),
    kind: "ask_user",
    questions,
    allowCustom: true,
    ...(at ? { at } : {}),
  };
}

function formatQuestionText(pq: PendingQuestion): string {
  return pq.questions
    .map((q) => {
      const opts = q.options.map((o) => o.label).filter(Boolean);
      return opts.length > 0 ? `${q.question} (${opts.join(" / ")})` : q.question;
    })
    .join("\n");
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && "text" in b ? String((b as any).text ?? "") : ""))
      .join(" ")
      .trim();
  }
  return "";
}

export async function parseSession(filePath: string, projectSlug: string): Promise<RawSession | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (stat === null) return null;

  const id = path.basename(filePath, ".jsonl");
  let customTitle: string | null = null;
  let firstUserText = "";
  let firstCommand = "";
  let lastPrompt = "";
  let lastAssistantText = "";
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let messageCount = 0;
  let lastRole = "";
  let lastStop: string | null = null;
  let lastMsgText = "";
  let lastMsgRole = "";
  let model = "";
  let tokensOut = 0;
  let tokensIn = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  const ctxAcc = createContextAccumulator();
  let entrypoint = "";
  let startedAt = "";
  let lastActivityMs = 0;
  let pendingLocalCommand = false;
  let pendingQuestion: PendingQuestion | null = null;
  const prs = new Set<string>();
  const pending = new Map<string, PendingWork>();
  const recent: { role: string; text: string }[] = [];

  const rl = readline.createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const type = o.type;
    recordTranscriptContext(ctxAcc, "claude", o);
    if (typeof o.entrypoint === "string" && o.entrypoint !== "") entrypoint = o.entrypoint;
    if (typeof o.timestamp === "string" && startedAt === "") startedAt = o.timestamp;
    let questionJustAdded: PendingQuestion | null = null;
    if (type === "assistant") {
      // Delegated work starts here and is cleared when it reports back (below), so
      // what is left in `pending` at EOF is what the agent is still waiting on.
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b?.type !== "tool_use" || typeof b.id !== "string") continue;
        const background = b.input?.run_in_background === true;
        if (b.name === "Agent" || b.name === "Task") {
          pending.set(b.id, {
            id: b.id,
            name: String(b.input?.subagent_type ?? b.input?.description ?? "agent"),
            kind: "agent",
            startedAt: typeof o.timestamp === "string" ? o.timestamp : "",
            // A backgrounded hand-off answers immediately and finishes later, in a
            // task-notification; a foreground one finishes with its tool_result.
            endsWithNotification: background,
          });
        } else if (b.name === "Bash" && background) {
          pending.set(b.id, {
            id: b.id,
            name: truncate(String(b.input?.description ?? b.input?.command ?? "background"), 60),
            kind: "background",
            startedAt: typeof o.timestamp === "string" ? o.timestamp : "",
            endsWithNotification: true,
          });
        } else if (ASK_TOOL_RE.test(String(b.name ?? ""))) {
          const parsed = extractPendingQuestion(
            String(b.name),
            b.input,
            b.id,
            typeof o.timestamp === "string" ? o.timestamp : undefined
          );
          if (parsed) {
            pendingQuestion = parsed;
            questionJustAdded = parsed;
          }
        }
      }
      if (o.message?.stop_reason === "end_turn" && questionJustAdded === null) {
        pendingQuestion = null;
      }
      if (typeof o.message?.model === "string" && o.message.model !== "<synthetic>") {
        model = o.message.model;
      }
      const u = o.message?.usage;
      tokensOut += u?.output_tokens ?? 0;
      tokensIn += u?.input_tokens ?? 0;
      cacheRead += u?.cache_read_input_tokens ?? 0;
      cacheWrite += u?.cache_creation_input_tokens ?? 0;
    }
    if (type === "custom-title" && typeof o.customTitle === "string") {
      customTitle = o.customTitle;
    } else if (type === "last-prompt" && typeof o.lastPrompt === "string") {
      lastPrompt = o.lastPrompt;
    } else if (type === "attachment") {
      const prompt = String(o.attachment?.prompt ?? "");
      if (o.attachment?.commandMode === "task-notification") {
        const id = prompt.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
        if (id !== undefined) pending.delete(id);
      }
    } else if (type === "user" || type === "assistant") {
      if (o.cwd && cwd === null) cwd = o.cwd;
      if (o.gitBranch) gitBranch = o.gitBranch;
      for (const b of type === "user" && Array.isArray(o.message?.content) ? o.message.content : []) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        if (pending.get(b.tool_use_id)?.endsWithNotification === false) pending.delete(b.tool_use_id);
        if (pendingQuestion?.toolUseId === b.tool_use_id) pendingQuestion = null;
      }
      const text = extractText(o.message?.content);
      if (type === "user") {
        // Idle compaction (`isCompactSummary`) and local CLI commands (`/compact`,
        // `/autocompact`, etc., always preceded by `<local-command-caveat>`) write
        // synthetic user records without starting a real turn.
        const trimmed = text.trimStart();
        const isLocalCaveat = o.isMeta === true && trimmed.startsWith("<local-command-caveat>");
        const isLocalCommand = pendingLocalCommand && slashCommandOf(text) !== "";
        const isLocalOutput = LOCAL_COMMAND_OUTPUT_RE.test(trimmed);
        pendingLocalCommand = isLocalCaveat;
        if (o.isCompactSummary === true || o.isMeta === true || isLocalCommand || isLocalOutput) {
          continue;
        }
      } else {
        pendingLocalCommand = false;
      }
      const injected = type === "user" && o.toolUseResult !== undefined;
      if (type === "user" && !injected) {
        pendingQuestion = null;
      }
      messageCount++;
      lastRole = type;
      lastStop = type === "assistant" ? o.message?.stop_reason ?? null : null;
      const tsMs = parseIsoMs(o.timestamp);
      if (tsMs > lastActivityMs) lastActivityMs = tsMs;
      if (type === "user" && firstUserText === "" && text !== "" && !injected && !text.trimStart().startsWith("<")) {
        firstUserText = text;
      }
      if (type === "user" && firstCommand === "" && !injected) firstCommand = slashCommandOf(text);
      const effectiveText =
        text !== ""
          ? text
          : type === "assistant" && questionJustAdded !== null
            ? formatQuestionText(questionJustAdded)
            : "";
      if (type === "assistant" && effectiveText !== "") lastAssistantText = effectiveText;
      if (effectiveText !== "") {
        if (!injected && text !== "") collectPrUrls(text, prs);
        lastMsgText = effectiveText;
        lastMsgRole = type;
        recent.push({ role: type, text: truncate(effectiveText, 500) });
        if (recent.length > 8) recent.shift();
      }
    }
  }

  const scheduledTask = firstUserText.match(/<scheduled-task name="([^"]+)"/)?.[1] ?? "";
  // A session opened with a bare slash command (/jira-autopilot) has no prompt to name it.
  const title = truncate(customTitle || firstUserText || firstCommand || id);
  const preview = truncate(
    (pendingQuestion !== null ? formatQuestionText(pendingQuestion) : "") ||
      lastPrompt ||
      lastAssistantText ||
      firstUserText ||
      ""
  );
  // Derive lastActivity from real conversation turns, not file mtime: idle Claude CLI
  // processes periodically touch or append metadata to the transcript without new turns.
  const effectiveActivityMs = lastActivityMs > 0 ? lastActivityMs : stat.mtimeMs;
  const lastActivity = new Date(effectiveActivityMs).toISOString();
  const active = Date.now() - effectiveActivityMs < ACTIVE_WINDOW_MS;
  const status: SessionStatus = pendingQuestion !== null ? "waiting_user" : deriveStatus(lastRole, lastStop);

  return {
    id,
    provider: "claude",
    client: clientFromEntrypoint(entrypoint),
    status,
    projectSlug,
    projectPath: cwd,
    gitBranch,
    title,
    preview,
    lastMessage: truncate(lastMsgText),
    lastMessageRole: lastMsgRole as "user" | "assistant" | "",
    pullRequests: [...prs],
    running: [...pending.values()].map(({ endsWithNotification, ...w }) => w),
    pendingQuestion,
    model,
    tokensOut,
    tokensIn,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    context: buildContextMetrics(ctxAcc, model, "claude"),
    startedAt: startedAt || lastActivity,
    recentMessages: recent,
    scheduledTask,
    syncKey: id,
    messageCount,
    lastActivity,
    sizeBytes: stat.size,
    active,
    filePath,
  };
}

export async function scanClaudeSessions(root: string = PROJECTS_DIR): Promise<RawSession[]> {
  const slugs = await fs.readdir(root).catch(() => [] as string[]);
  const out: RawSession[] = [];
  for (const slug of slugs) {
    const dir = path.join(root, slug);
    const st = await fs.stat(dir).catch(() => null);
    if (st === null || !st.isDirectory()) continue;
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const s = await parseSession(path.join(dir, f), slug);
      if (s) out.push(s);
    }
  }
  return out;
}

export async function parseCodexSession(filePath: string): Promise<RawSession | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (stat === null) return null;

  let id = path.basename(filePath, ".jsonl");
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let firstUserText = "";
  let lastUserText = "";
  let lastAssistantText = "";
  let messageCount = 0;
  let lastRole = "";
  let lastMsgText = "";
  let lastMsgRole = "";
  let model = "";
  let tokensOut = 0;
  let tokensIn = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  const ctxAcc = createContextAccumulator();
  let originator = "";
  let threadSource = "";
  let startedAt = "";
  let lastActivityMs = 0;
  let turnsStarted = 0;
  let turnsDone = 0;
  let pendingQuestion: PendingQuestion | null = null;
  const pending = new Map<string, PendingWork>();
  const prs = new Set<string>();
  const recent: { role: string; text: string }[] = [];
  const touchActivity = (ts: unknown) => {
    const ms = parseIsoMs(ts);
    if (ms > lastActivityMs) lastActivityMs = ms;
  };

  const rl = readline.createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const p = o.payload ?? {};
    recordTranscriptContext(ctxAcc, "codex", o);
    if (typeof p.model === "string") model = p.model;
    if (typeof o.timestamp === "string" && startedAt === "") startedAt = o.timestamp;
    const tu = p.info?.total_token_usage ?? p.total_token_usage;
    if (tu?.output_tokens != null) tokensOut = tu.output_tokens; // cumulative, last wins
    if (tu?.input_tokens != null) tokensIn = tu.input_tokens;
    if (tu?.cached_input_tokens != null) cacheRead = tu.cached_input_tokens;
    if (tu?.cache_write_input_tokens != null) cacheWrite = tu.cache_write_input_tokens;
    if (o.type === "session_meta") {
      if (p.id) id = p.id;
      if (p.cwd) cwd = p.cwd;
      if (p.git?.branch) gitBranch = p.git.branch;
      if (typeof p.originator === "string") originator = p.originator;
      if (typeof p.thread_source === "string") threadSource = p.thread_source;
    } else if (p.type === "task_started") {
      turnsStarted++;
      touchActivity(o.timestamp);
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      turnsDone++;
      pendingQuestion = null;
      touchActivity(o.timestamp);
    } else if (p.type === "custom_tool_call" || p.type === "function_call") {
      touchActivity(o.timestamp);
      // `wait` blocks on a command Codex left running; an `exec` with no output yet is
      // still executing. Both are work the session is waiting on right now.
      const callId = String(p.call_id ?? p.id ?? "");
      if (ASK_TOOL_RE.test(String(p.name ?? ""))) {
        const parsed = extractPendingQuestion(
          String(p.name),
          p.input ?? p.arguments,
          callId || undefined,
          typeof o.timestamp === "string" ? o.timestamp : undefined
        );
        if (parsed) {
          pendingQuestion = parsed;
          const qSummary = formatQuestionText(parsed);
          if (qSummary !== "") {
            lastAssistantText = qSummary;
            lastMsgText = qSummary;
            lastMsgRole = "assistant";
            recent.push({ role: "assistant", text: truncate(qSummary, 500) });
            if (recent.length > 8) recent.shift();
          }
        }
      } else if (callId !== "" && (p.name === "wait" || p.name === "exec" || p.name === "exec_command")) {
        pending.set(callId, {
          id: callId,
          name: p.name === "wait" ? "wait (comando en background)" : truncate(commandOf(p.input), 60),
          kind: p.name === "wait" ? "background" : "agent",
          startedAt: typeof o.timestamp === "string" ? o.timestamp : "",
          endsWithNotification: false,
        });
      }
    } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
      touchActivity(o.timestamp);
      const callId = String(p.call_id ?? "");
      pending.delete(callId);
      if (pendingQuestion?.toolUseId === callId) pendingQuestion = null;
    } else if (o.type === "response_item" && o.payload?.type === "message") {
      const role = o.payload.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractText(o.payload.content);
      if (text === "") continue;
      if (!isNoise(text)) collectPrUrls(text, prs);
      messageCount++;
      lastRole = role;
      if (role === "user") {
        if (!isNoise(text)) {
          touchActivity(o.timestamp);
          // A title has to come from a real prompt, not from a wrapper block.
          if (firstUserText === "" && !text.trimStart().startsWith("<")) firstUserText = text;
          lastUserText = text;
          lastMsgText = text;
          lastMsgRole = role;
          recent.push({ role, text: truncate(text, 500) });
          if (recent.length > 8) recent.shift();
        }
      } else {
        touchActivity(o.timestamp);
        lastAssistantText = text;
        lastMsgText = text;
        lastMsgRole = role;
        recent.push({ role, text: truncate(text, 500) });
        if (recent.length > 8) recent.shift();
      }
    }
  }

  const title = truncate(firstUserText || id);
  const preview = truncate(lastUserText || lastAssistantText || firstUserText || "");
  const effectiveActivityMs = lastActivityMs > 0 ? lastActivityMs : stat.mtimeMs;
  const lastActivity = new Date(effectiveActivityMs).toISOString();

  return {
    id,
    provider: "codex",
    client: clientFromOriginator(originator),
    status: pendingQuestion !== null ? "waiting_user" : deriveCodexStatus(turnsStarted, turnsDone, messageCount),
    projectSlug: cwd ?? "codex",
    projectPath: cwd,
    gitBranch,
    title,
    preview,
    lastMessage: truncate(lastMsgText),
    lastMessageRole: lastMsgRole as "user" | "assistant" | "",
    pullRequests: [...prs],
    running: [...pending.values()].map(({ endsWithNotification, ...w }) => w),
    pendingQuestion,
    model,
    tokensOut,
    tokensIn,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    context: buildContextMetrics(ctxAcc, model, "codex"),
    startedAt: startedAt || lastActivity,
    recentMessages: recent,
    scheduledTask: threadSource === "automation" ? "codex-automation" : "",
    syncKey: id,
    messageCount,
    lastActivity,
    sizeBytes: stat.size,
    active: Date.now() - effectiveActivityMs < ACTIVE_WINDOW_MS,
    filePath,
  };
}

// Codex nests rollouts under sessions/YYYY/MM/DD/*.jsonl — walk recursively.
export async function walkJsonl(dir: string, acc: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkJsonl(full, acc);
    else if (e.isFile() && e.name.endsWith(".jsonl")) acc.push(full);
  }
}

export async function scanCodexSessions(root: string = CODEX_DIR): Promise<RawSession[]> {
  const files: string[] = [];
  await walkJsonl(root, files);
  const out: RawSession[] = [];
  for (const f of files) {
    const s = await parseCodexSession(f);
    if (s) out.push(s);
  }
  return out;
}

const AGY_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const AGY_MODEL_RE = /`Model Selection` from .*? to ([^.\n]+)/;
const AGY_META_BLOCKS_RE = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g;

function extractAntigravityUserText(content: string): string {
  const m = content.match(AGY_REQUEST_RE);
  if (m) return m[1].trim();
  return content.replace(AGY_META_BLOCKS_RE, " ").trim();
}

export async function parseAntigravitySession(filePath: string): Promise<RawSession | null> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (stat === null) return null;

  // Layout: <antigravityDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
  const id = path.basename(path.resolve(filePath, "../../.."));
  let firstUserText = "";
  let lastUserText = "";
  let lastAssistantText = "";
  let lastMsgText = "";
  let lastMsgRole = "";
  let messageCount = 0;
  let hasUserInput = false;
  let lastStepKind: "user" | "tool_call" | "ask_user" | "assistant" | "tool_result" | "" = "";
  let pendingQuestion: PendingQuestion | null = null;
  let model = "";
  let tokensOut = 0;
  let tokensIn = 0;
  let cacheRead = 0;
  const ctxAcc = createContextAccumulator();
  let startedAt = "";
  let lastActivityMs = 0;
  const prs = new Set<string>();
  const recent: { role: string; text: string }[] = [];
  const touchActivity = (ts: unknown) => {
    const ms = parseIsoMs(ts);
    if (ms > lastActivityMs) lastActivityMs = ms;
  };

  const rl = readline.createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o.created_at === "string" && startedAt === "") startedAt = o.created_at;
    const type = o.type;
    recordTranscriptContext(ctxAcc, "antigravity", o);

    if (type === "USER_INPUT") {
      touchActivity(o.created_at);
      pendingQuestion = null;
      const rawContent = typeof o.content === "string" ? o.content : "";
      const modelMatch = rawContent.match(AGY_MODEL_RE);
      if (modelMatch) model = modelMatch[1].trim();
      if (o.source === "USER_EXPLICIT") hasUserInput = true;
      const text = extractAntigravityUserText(rawContent);
      messageCount++;
      lastStepKind = "user";
      if (text !== "") {
        collectPrUrls(text, prs);
        if (firstUserText === "") firstUserText = text;
        lastUserText = text;
        lastMsgText = text;
        lastMsgRole = "user";
        recent.push({ role: "user", text: truncate(text, 500) });
        if (recent.length > 8) recent.shift();
      }
    } else if (type === "PLANNER_RESPONSE") {
      touchActivity(o.created_at);
      if (model === "" && typeof o.model === "string" && o.model.trim() !== "") model = o.model.trim();
      tokensIn += Number(o.input_tokens ?? 0) || 0;
      cacheRead += Number(o.cache_read_tokens ?? 0) || 0;
      tokensOut += Number(o.output_tokens ?? 0) || 0;
      const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      const text = typeof o.content === "string" ? o.content.trim() : "";
      messageCount++;
      const askCall = calls.find((c: any) => ASK_TOOL_RE.test(String(c?.name ?? "")));
      if (calls.length > 0) {
        lastStepKind = askCall ? "ask_user" : "tool_call";
      } else if (text !== "") {
        lastStepKind = "assistant";
      }
      pendingQuestion = askCall
        ? extractPendingQuestion(
            String(askCall.name),
            askCall.args ?? askCall.input,
            typeof askCall.id === "string" ? askCall.id : undefined,
            typeof o.created_at === "string" ? o.created_at : undefined
          )
        : null;
      const effectiveText = text !== "" ? text : pendingQuestion !== null ? formatQuestionText(pendingQuestion) : "";
      if (effectiveText !== "") {
        if (text !== "") collectPrUrls(text, prs);
        lastAssistantText = effectiveText;
        lastMsgText = effectiveText;
        lastMsgRole = "assistant";
        recent.push({ role: "assistant", text: truncate(effectiveText, 500) });
        if (recent.length > 8) recent.shift();
      }
    } else if (type === "GENERIC") {
      touchActivity(o.created_at);
      lastStepKind = "tool_result";
      pendingQuestion = null;
    }
  }

  // Subagent conversations only carry SYSTEM_MESSAGE + model steps, never USER_EXPLICIT input.
  if (!hasUserInput) return null;

  let status: SessionStatus = "idle";
  if (lastStepKind === "user" || lastStepKind === "tool_call" || lastStepKind === "tool_result") {
    status = "working";
  } else if (lastStepKind === "assistant" || lastStepKind === "ask_user") {
    status = "waiting_user";
  }

  const scheduledTask = firstUserText.match(/<scheduled-task name="([^"]+)"/)?.[1] ?? "";
  const title = truncate(firstUserText || id);
  const preview = truncate(lastAssistantText || lastUserText || firstUserText || "");
  const effectiveActivityMs = lastActivityMs > 0 ? lastActivityMs : stat.mtimeMs;
  const lastActivity = new Date(effectiveActivityMs).toISOString();

  return {
    id,
    provider: "antigravity",
    client: "desktop",
    status,
    projectSlug: "antigravity",
    projectPath: null,
    gitBranch: null,
    title,
    preview,
    lastMessage: truncate(lastMsgText),
    lastMessageRole: lastMsgRole as "user" | "assistant" | "",
    pullRequests: [...prs],
    running: [],
    pendingQuestion,
    model,
    tokensOut,
    tokensIn,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    context: buildContextMetrics(ctxAcc, model, "antigravity"),
    startedAt: startedAt || lastActivity,
    recentMessages: recent,
    scheduledTask,
    syncKey: id,
    messageCount,
    lastActivity,
    sizeBytes: stat.size,
    active: Date.now() - effectiveActivityMs < ACTIVE_WINDOW_MS,
    filePath,
  };
}

export async function scanAntigravitySessions(root: string = ANTIGRAVITY_DIR): Promise<RawSession[]> {
  const brainDir = path.join(root, "brain");
  const [entries, state] = await Promise.all([
    fs.readdir(brainDir, { withFileTypes: true }).catch(() => []),
    readAntigravityState(root),
  ]);
  const out: RawSession[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const summary = state.summaries.get(e.name);
    if (summary && (summary.nestingDepth > 0 || summary.parentId !== "")) continue;
    const filePath = path.join(brainDir, e.name, ".system_generated", "logs", "transcript.jsonl");
    const s = await parseAntigravitySession(filePath);
    if (!s) continue;
    const annotation = state.annotations.get(s.id);
    const curatedTitle = summary?.title || annotation?.title || "";
    const ws = primaryWorkspace(summary);
    const gitBranch = ws.singleWorkspace ? await readGitBranch(ws.projectPath) : null;
    out.push({
      ...s,
      client: summary && /cli/i.test(summary.source) ? "cli" : "desktop",
      status: deriveAntigravityStatus(s, summary),
      title: curatedTitle !== "" ? truncate(curatedTitle) : s.title,
      projectPath: ws.projectPath,
      projectSlug: ws.projectSlug,
      gitBranch,
      running: state.runningChildren.get(s.id) ?? [],
    });
  }
  return out;
}

export async function scanAllSessions(): Promise<RawSession[]> {
  const [claude, codex, antigravity] = await Promise.all([
    scanClaudeSessions(),
    scanCodexSessions(),
    scanAntigravitySessions(),
  ]);
  const out = [...claude, ...codex, ...antigravity];
  out.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return out;
}
