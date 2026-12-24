import { createReadStream } from "node:fs";
import readline from "node:readline";
import { buildContextMetrics, createContextAccumulator, recordTranscriptContext } from "./pricing.js";
import type { Provider, SessionContextMetrics } from "./types.js";

export type EventKind = "prompt" | "assistant" | "tool";

export interface TimelineQuestionItem {
  header?: string;
  question: string;
  options?: string[];
  answer?: string;
}

export interface TimelineEvent {
  at: string; // ISO, "" when the record carries no timestamp
  kind: EventKind;
  text: string;
  meta: string; // path, command, url — always mono in the UI
  qa?: TimelineQuestionItem[];
}

export interface Transcript {
  events: TimelineEvent[];
  totalEvents: number;
  files: string[]; // files the agent read or wrote, most recent first
  prs: string[];
  context?: SessionContextMetrics;
}

const PR_RE = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const DUMMY_OWNERS = new Set(["owner", "org", "user", "example", "foo", "acme", "your-org", "test"]);
const DUMMY_REPOS = new Set(["repo", "bar", "my-repo", "project", "example"]);

// Extracts real GitHub PR URLs from user/assistant prose, ignoring fenced/inline code
// snippets and obvious placeholder URLs (e.g. github.com/a/b/pull/1 or owner/repo).
export function collectPrUrls(text: string, prs: Set<string>): void {
  if (!text || !text.includes("github.com/")) return;
  const prose = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]+`/g, " ");
  for (const m of prose.matchAll(PR_RE)) {
    const owner = m[1].toLowerCase();
    const repo = m[2].toLowerCase();
    if (owner.length < 2 || repo.length < 2) continue;
    if (DUMMY_OWNERS.has(owner) || DUMMY_REPOS.has(repo)) continue;
    prs.add(m[0]);
  }
}
const MAX_EVENTS = 400; // detail panel only ever renders a tail
// Everything the harness injects into the user turn: skill bodies, hook output,
// slash-command wrappers, compaction summaries. None of it was typed by anyone.
const WRAPPED = /<(system-reminder|command-message|command-name|local-command-[a-z]+|environment_context|user_instructions|app-context)>[\s\S]*?<\/\1>/g;
const INTERRUPTED = /^\[Request interrupted/;

function clean(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

const MAX_MESSAGE_CHARS = 16_000;

// Preserves paragraph/list line breaks for explicit agent messages so questions
// and summaries stay readable in full instead of getting cut off mid-sentence.
function cleanMessage(s: string, max = MAX_MESSAGE_CHARS): string {
  const t = s
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

const ASK_TOOL_RE = /^(AskUserQuestion|ask_question|request_user_input)$/i;

function stripRecommendedTag(raw: string): string {
  const s = raw.trim();
  const mStart = s.match(/^\(Recommended\)\s*(.+)$/i);
  if (mStart) return mStart[1].trim();
  const mEnd = s.match(/^(.+?)\s*\(Recommended\)$/i);
  if (mEnd) return mEnd[1].trim();
  return s;
}

function extractQuestionItems(name: string, rawInput: any): TimelineQuestionItem[] {
  if (!ASK_TOOL_RE.test(name)) return [];
  let input = rawInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return [];
    }
  }
  if (input === null || typeof input !== "object") return [];
  let questions = input.questions;
  if (typeof questions === "string") {
    try {
      questions = JSON.parse(questions);
    } catch {
      const text = cleanMessage(questions);
      return text ? [{ question: text }] : [];
    }
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    const single = typeof input.question === "string" ? cleanMessage(input.question) : "";
    return single ? [{ question: single }] : [];
  }
  const items: TimelineQuestionItem[] = [];
  for (const q of questions) {
    if (!q || typeof q !== "object") continue;
    const text = typeof q.question === "string" ? q.question.trim() : "";
    if (!text) continue;
    const header = typeof q.header === "string" && q.header.trim() !== "" ? q.header.trim() : undefined;
    const opts = Array.isArray(q.options)
      ? q.options
          .map((o: any) => (typeof o === "string" ? o.trim() : typeof o?.label === "string" ? o.label.trim() : ""))
          .filter(Boolean)
      : [];
    items.push({
      ...(header ? { header } : {}),
      question: text,
      ...(opts.length > 0 ? { options: opts } : {}),
    });
  }
  return items;
}

function formatQuestionTimelineText(items: TimelineQuestionItem[]): string {
  if (items.length === 0) return "";
  const hasAnyAnswer = items.some((q) => typeof q.answer === "string" && q.answer.trim() !== "");
  if (!hasAnyAnswer) {
    return cleanMessage(items.map((q) => q.question).join("\n\n"));
  }
  const blocks = items.map((q) => {
    const title = q.header ? `**${q.header} · ${q.question}**` : `**${q.question}**`;
    const ans = typeof q.answer === "string" ? stripRecommendedTag(q.answer) : "";
    if (!ans) return title;
    const quoted = ans
      .split("\n")
      .map((l) => `> ${l.trim()}`)
      .join("\n");
    return `${title}\n${quoted}`;
  });
  return cleanMessage(blocks.join("\n\n"));
}

function normQuestionKey(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function applyAntigravityAnswers(ev: TimelineEvent, content: string): void {
  const qa = ev.qa;
  if (!qa || qa.length === 0 || !content) return;
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && /^(?:Created At|Completed At|Duration):\s*/i.test(lines[i].trim())) {
    i++;
  }
  const bodyLines = lines.slice(i);
  const byIdx = new Map<number, string[]>();
  let curIdx: number | null = null;
  for (const line of bodyLines) {
    const m = line.match(/^A(\d+):\s*(.*)$/);
    if (m) {
      curIdx = Number(m[1]) - 1;
      byIdx.set(curIdx, [m[2]]);
    } else if (curIdx !== null) {
      byIdx.get(curIdx)?.push(line);
    }
  }
  if (byIdx.size > 0) {
    for (const [idx, buf] of byIdx.entries()) {
      if (idx < 0 || idx >= qa.length) continue;
      const val = buf.join("\n").trim();
      if (val !== "") qa[idx].answer = val;
    }
  } else if (qa.length === 1) {
    const fallback = bodyLines.join("\n").trim();
    if (fallback !== "") qa[0].answer = fallback;
  }
  ev.text = formatQuestionTimelineText(qa);
}

function applyAnswerMap(ev: TimelineEvent, rawAnswers: Record<string, unknown>): void {
  const qa = ev.qa;
  if (!qa || qa.length === 0) return;
  const entries = Object.entries(rawAnswers).map(([k, v]) => {
    let val = "";
    if (typeof v === "string") {
      val = v.trim();
    } else if (Array.isArray(v)) {
      val = v.map((x) => String(x ?? "").trim()).filter(Boolean).join(", ");
    } else if (v && typeof v === "object" && Array.isArray((v as any).answers)) {
      val = (v as any).answers.map((x: any) => String(x ?? "").trim()).filter(Boolean).join(", ");
    }
    return { key: k, normKey: normQuestionKey(k), val };
  });
  let matched = 0;
  for (const q of qa) {
    const nq = normQuestionKey(q.question);
    const hit = entries.find((e) => e.val !== "" && (e.key === q.question || e.normKey === nq));
    if (hit) {
      q.answer = hit.val;
      matched++;
    }
  }
  if (matched === 0 && entries.length === qa.length) {
    for (let i = 0; i < qa.length; i++) {
      if (entries[i].val !== "") qa[i].answer = entries[i].val;
    }
  }
  ev.text = formatQuestionTimelineText(qa);
}

function applyClaudeAnswerText(ev: TimelineEvent, content: unknown): void {
  const raw = typeof content === "string" ? content : textOf(content);
  if (!raw) return;
  const answers: Record<string, string> = {};
  for (const m of raw.matchAll(/"([^"]+)"="([^"]*)"/g)) {
    answers[m[1]] = m[2];
  }
  if (Object.keys(answers).length > 0) {
    applyAnswerMap(ev, answers);
  }
}

function unwrap(text: string): string {
  return text.replace(WRAPPED, " ").trim();
}

function isNoise(text: string): boolean {
  return text === "" || text.startsWith("<") || INTERRUPTED.test(text);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: any) => (b && typeof b === "object" ? String(b.text ?? b.input_text ?? "") : ""))
    .join(" ")
    .trim();
}

// One line per tool call: the tool name plus the single argument that says what it
// touched. Anything longer turns the timeline into a log dump.
function toolMeta(input: any): string {
  if (input === null || typeof input !== "object") return "";
  const first = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.url ?? input.prompt;
  return typeof first === "string" ? clean(first, 120) : "";
}

function pushFile(files: string[], input: any): void {
  const p = input?.file_path ?? input?.path;
  if (typeof p === "string" && p !== "" && !files.includes(p)) files.unshift(p);
}

// Codex's `exec` input is a JS snippet that calls other tools, so the tool name in
// the record ("exec") says nothing: the call inside it is the real action.
function codexTool(name: string, input: unknown): { name: string; meta: string } {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  const cmd = text.match(/cmd:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  if (cmd !== undefined) return { name: "shell", meta: clean(cmd.replace(/\\n/g, " "), 120) };
  const inner = text.match(/tools\.([A-Za-z0-9_]+)/)?.[1];
  if (inner !== undefined) {
    return { name: inner.replace(/^mcp__[a-z0-9_]+__/, ""), meta: clean(text, 100) };
  }
  return { name, meta: clean(text, 120) };
}

const AGY_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const AGY_META_BLOCKS_RE = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g;

function unquoteArg(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* keep raw */
    }
  }
  return trimmed;
}

function antigravityToolMeta(args: any, files: string[]): string {
  if (args === null || typeof args !== "object") return "";
  const filePath = unquoteArg(args.Path ?? args.path ?? args.file_path);
  if (filePath !== "" && !files.includes(filePath)) files.unshift(filePath);
  const summary = unquoteArg(args.toolSummary);
  const first =
    filePath ||
    summary ||
    unquoteArg(args.CommandLine ?? args.command ?? args.query ?? args.url ?? args.Prompt ?? args.Role);
  return first !== "" ? clean(first, 120) : "";
}

export async function readTranscript(filePath: string, provider: Provider, modelHint = ""): Promise<Transcript> {
  const events: TimelineEvent[] = [];
  const files: string[] = [];
  const prs = new Set<string>();
  const pendingToolQa = new Map<string, TimelineEvent>();
  let pendingAgyQa: TimelineEvent | null = null;
  let total = 0;
  let model = modelHint;
  const ctxAcc = createContextAccumulator();

  const rl = readline.createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    recordTranscriptContext(ctxAcc, provider, o);
    if (provider === "claude" && o.type === "assistant" && typeof o.message?.model === "string" && o.message.model !== "<synthetic>") {
      model = o.message.model;
    } else if (provider === "antigravity" && o.type === "PLANNER_RESPONSE" && model === "" && typeof o.model === "string" && o.model.trim() !== "") {
      model = o.model.trim();
    } else if (provider === "codex" && typeof o.payload?.model === "string" && o.payload.model !== "") {
      model = o.payload.model;
    }
    const at = typeof o.timestamp === "string" ? o.timestamp : typeof o.created_at === "string" ? o.created_at : "";
    const add = (kind: EventKind, text: string, meta: string, qa?: TimelineQuestionItem[]): TimelineEvent | null => {
      if (text === "" && meta === "" && (!qa || qa.length === 0)) return null;
      total++;
      const ev: TimelineEvent = { at, kind, text, meta, ...(qa && qa.length > 0 ? { qa } : {}) };
      events.push(ev);
      if (events.length > MAX_EVENTS) events.shift();
      return ev;
    };

    if (provider === "claude") {
      if (o.type === "user") {
        if (o.toolUseResult !== undefined && pendingToolQa.size > 0) {
          const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
          for (const b of blocks) {
            if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
            const qaEv = pendingToolQa.get(b.tool_use_id);
            if (!qaEv) continue;
            const ansObj = o.toolUseResult?.answers;
            if (ansObj && typeof ansObj === "object" && !Array.isArray(ansObj)) {
              applyAnswerMap(qaEv, ansObj as Record<string, unknown>);
            } else {
              applyClaudeAnswerText(qaEv, b.content);
            }
            pendingToolQa.delete(b.tool_use_id);
          }
        }
        if (o.isMeta === true || o.isCompactSummary === true || o.toolUseResult !== undefined) continue;
        const t = unwrap(textOf(o.message?.content));
        if (!isNoise(t)) {
          collectPrUrls(t, prs);
          add("prompt", clean(t, 260), "");
        }
      } else if (o.type === "assistant") {
        const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
        for (const b of blocks) {
          if (b?.type === "text" && !isNoise(unwrap(String(b.text ?? "")))) {
            const cleaned = cleanMessage(unwrap(String(b.text)));
            collectPrUrls(cleaned, prs);
            add("assistant", cleaned, "");
          } else if (b?.type === "tool_use") {
            pushFile(files, b.input);
            const toolName = String(b.name ?? "tool");
            const qaItems = extractQuestionItems(toolName, b.input);
            if (qaItems.length > 0) {
              const ev = add("assistant", formatQuestionTimelineText(qaItems), "", qaItems);
              if (ev && typeof b.id === "string" && b.id !== "") pendingToolQa.set(b.id, ev);
            }
            add("tool", toolName, toolMeta(b.input));
          }
        }
      }
    } else if (provider === "antigravity") {
      if (o.type === "USER_INPUT" && o.source === "USER_EXPLICIT") {
        pendingAgyQa = null;
        const raw = typeof o.content === "string" ? o.content : "";
        const m = raw.match(AGY_REQUEST_RE);
        const t = (m ? m[1] : raw.replace(AGY_META_BLOCKS_RE, " ")).trim();
        if (t !== "") {
          collectPrUrls(t, prs);
          add("prompt", clean(t, 260), "");
        }
      } else if (o.type === "PLANNER_RESPONSE") {
        pendingAgyQa = null;
        const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
        for (const tc of calls) {
          if (!tc || typeof tc !== "object") continue;
          const toolName = String(tc.name ?? "tool");
          const qaItems = extractQuestionItems(toolName, tc.args);
          if (qaItems.length > 0) {
            const ev = add("assistant", formatQuestionTimelineText(qaItems), "", qaItems);
            if (ev) pendingAgyQa = ev;
          }
          add("tool", toolName, antigravityToolMeta(tc.args, files));
        }
        if (typeof o.content === "string" && o.content.trim() !== "") {
          const cleaned = cleanMessage(o.content);
          collectPrUrls(cleaned, prs);
          add("assistant", cleaned, "");
        }
      } else if (o.type === "GENERIC") {
        if (pendingAgyQa && typeof o.content === "string") {
          applyAntigravityAnswers(pendingAgyQa, o.content);
        }
        pendingAgyQa = null;
      }
    } else {
      const p = o.payload ?? {};
      if (p.type === "message" && (p.role === "user" || p.role === "assistant")) {
        const t = unwrap(textOf(p.content));
        if (!isNoise(t)) {
          collectPrUrls(t, prs);
          add(
            p.role === "user" ? "prompt" : "assistant",
            p.role === "user" ? clean(t, 260) : cleanMessage(t),
            ""
          );
        }
      } else if (p.type === "custom_tool_call" || p.type === "function_call") {
        const rawName = String(p.name ?? "tool");
        const qaItems = extractQuestionItems(rawName, p.input ?? p.arguments);
        if (qaItems.length > 0) {
          const ev = add("assistant", formatQuestionTimelineText(qaItems), "", qaItems);
          const callId = typeof p.call_id === "string" ? p.call_id : "";
          if (ev && callId !== "") pendingToolQa.set(callId, ev);
        }
        const { name, meta } = codexTool(rawName, p.input ?? p.arguments ?? "");
        add("tool", name, meta);
      } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
        const callId = typeof p.call_id === "string" ? p.call_id : "";
        const qaEv = callId !== "" ? pendingToolQa.get(callId) : undefined;
        if (qaEv) {
          let parsed: any = p.output;
          if (typeof parsed === "string") {
            try {
              parsed = JSON.parse(parsed);
            } catch {
              /* ignore */
            }
          }
          if (parsed && typeof parsed === "object" && parsed.answers && typeof parsed.answers === "object") {
            applyAnswerMap(qaEv, parsed.answers as Record<string, unknown>);
          }
          pendingToolQa.delete(callId);
        }
      }
    }
  }

  return {
    events,
    totalEvents: total,
    files: files.slice(0, 12),
    prs: [...prs],
    context: buildContextMetrics(ctxAcc, model, provider),
  };
}
