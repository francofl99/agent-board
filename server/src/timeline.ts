import { createReadStream } from "node:fs";
import readline from "node:readline";
import type { Provider } from "./types.js";

export type EventKind = "prompt" | "assistant" | "tool";

export interface TimelineEvent {
  at: string; // ISO, "" when the record carries no timestamp
  kind: EventKind;
  text: string;
  meta: string; // path, command, url — always mono in the UI
}

export interface Transcript {
  events: TimelineEvent[];
  totalEvents: number;
  files: string[]; // files the agent read or wrote, most recent first
  prs: string[];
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

function extractQuestionPrompt(name: string, input: any): string {
  if (!/^(AskUserQuestion|ask_question)$/i.test(name)) return "";
  if (input === null || typeof input !== "object") return "";
  let questions = input.questions;
  if (typeof questions === "string") {
    try {
      questions = JSON.parse(questions);
    } catch {
      return cleanMessage(questions);
    }
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    const single = typeof input.question === "string" ? input.question : "";
    return single ? cleanMessage(single) : "";
  }
  const parts: string[] = [];
  for (const q of questions) {
    if (!q || typeof q !== "object") continue;
    const text = typeof q.question === "string" ? q.question.trim() : "";
    if (!text) continue;
    const opts = Array.isArray(q.options)
      ? q.options
          .map((o: any) => (typeof o === "string" ? o : typeof o?.label === "string" ? o.label : ""))
          .filter(Boolean)
      : [];
    parts.push(opts.length > 0 ? `${text} (${opts.join(" / ")})` : text);
  }
  return cleanMessage(parts.join("\n"));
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

export async function readTranscript(filePath: string, provider: Provider): Promise<Transcript> {
  const events: TimelineEvent[] = [];
  const files: string[] = [];
  const prs = new Set<string>();
  let total = 0;

  const rl = readline.createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof o.timestamp === "string" ? o.timestamp : typeof o.created_at === "string" ? o.created_at : "";
    const add = (kind: EventKind, text: string, meta: string) => {
      if (text === "" && meta === "") return;
      total++;
      events.push({ at, kind, text, meta });
      if (events.length > MAX_EVENTS) events.shift();
    };

    if (provider === "claude") {
      if (o.type === "user") {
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
            const qText = extractQuestionPrompt(toolName, b.input);
            if (qText !== "") add("assistant", qText, "");
            add("tool", toolName, toolMeta(b.input));
          }
        }
      }
    } else if (provider === "antigravity") {
      if (o.type === "USER_INPUT" && o.source === "USER_EXPLICIT") {
        const raw = typeof o.content === "string" ? o.content : "";
        const m = raw.match(AGY_REQUEST_RE);
        const t = (m ? m[1] : raw.replace(AGY_META_BLOCKS_RE, " ")).trim();
        if (t !== "") {
          collectPrUrls(t, prs);
          add("prompt", clean(t, 260), "");
        }
      } else if (o.type === "PLANNER_RESPONSE") {
        const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
        for (const tc of calls) {
          if (!tc || typeof tc !== "object") continue;
          const toolName = String(tc.name ?? "tool");
          const qText = extractQuestionPrompt(toolName, tc.args);
          if (qText !== "") add("assistant", qText, "");
          add("tool", toolName, antigravityToolMeta(tc.args, files));
        }
        if (typeof o.content === "string" && o.content.trim() !== "") {
          const cleaned = cleanMessage(o.content);
          collectPrUrls(cleaned, prs);
          add("assistant", cleaned, "");
        }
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
        const { name, meta } = codexTool(String(p.name ?? "tool"), p.input ?? p.arguments ?? "");
        add("tool", name, meta);
      }
    }
  }

  return { events, totalEvents: total, files: files.slice(0, 12), prs: [...prs] };
}
