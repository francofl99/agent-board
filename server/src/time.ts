import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { primaryWorkspace, readAntigravityState, readGitBranch } from "./antigravity.js";
import { getCalendarTimeData, warmCalendarCache, type CalendarTimeSummary } from "./calendar.js";
import { readCodexState } from "./codex.js";
import { antigravityDirs, CONFIG_DIR, type AppConfig } from "./config.js";
import { readCodexIndex, scanLiveClaude } from "./live.js";
import { walkJsonl } from "./parser.js";
import { costUsd, loadPricing } from "./pricing.js";
import {
  encodeRemoteId,
  fetchRemoteTimeEntries,
  type RemoteHostStatus,
  type RemoteRawTimeEntry,
  type RemoteTimeEntriesPayload,
} from "./remotes.js";
import {
  loadTimeData,
  type EntryOverride,
  type ManualTimeEntry,
  type SessionOverride,
  type TimeStoreData,
} from "./time-store.js";
import type { Provider } from "./types.js";

const CACHE_FILE = path.join(CONFIG_DIR, "time-cache.json");
const CACHE_VERSION = 1;
const MICRO_SPAN_GAP_MS = 60_000; // compress events within 1 min into micro-spans
const MIN_BLOCK_MS = 60_000; // a single-turn block counts as at least 1 minute
const MAX_TITLE_LEN = 140;
const FAST_LINE_LIMIT = 32_768; // lines larger than 32KB use fast regex extraction
const SCAN_CONCURRENCY = 8;

export type TimeProvider = Provider | "manual" | "calendar";

// Cached per-file transcript summary with compressed 1-minute micro-spans.
// Keeping micro-spans allows instant re-clustering at any idle gap (5m..60m)
// without re-reading gigabytes of transcripts.
export interface CachedTranscript {
  filePath: string;
  provider: "claude" | "codex" | "antigravity";
  slug: string;
  mtimeMs: number;
  sizeBytes: number;
  ino: number;
  byteOffset: number;
  isRoutine: boolean;
  hasUserInput: boolean;
  id: string;
  customTitle: string;
  firstUserText: string;
  projectPath: string | null;
  gitBranch: string | null;
  model: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  messageCount: number;
  lastRole: string;
  lastStop: string | null;
  turnsStarted: number;
  turnsDone: number;
  // Sorted, non-overlapping micro-spans [startMs, endMs] of real activity events.
  spans: [number, number][];
}

interface DiskCache {
  version: number;
  entries: Record<string, CachedTranscript>;
}

export interface TimeEntry {
  id: string;
  sessionId: string | null;
  kind: "auto" | "manual";
  provider: TimeProvider;
  title: string;
  originalTitle: string;
  project: string;
  originalProject: string;
  gitBranch: string | null;
  model: string;
  tags: string[];
  notes: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  originalStartMs: number;
  originalEndMs: number;
  date: string; // YYYY-MM-DD in local time
  edited: boolean;
  hidden: boolean;
  live: boolean;
  costUsd: number;
  hostId?: string;
  hostName?: string;
}

export interface TimeSessionSummary {
  sessionId: string;
  provider: TimeProvider;
  title: string;
  originalTitle: string;
  project: string;
  originalProject: string;
  gitBranch: string | null;
  model: string;
  tags: string[];
  notes: string;
  totalMs: number;
  blockCount: number;
  firstStartMs: number;
  lastEndMs: number;
  costUsd: number;
  edited: boolean;
  hidden: boolean;
  live: boolean;
  entries: TimeEntry[];
  hostId?: string;
  hostName?: string;
}

export interface DailyBucket {
  date: string; // YYYY-MM-DD local
  totalMs: number;
  wallClockMs: number;
  byProject: Record<string, number>;
}

export interface ProjectBreakdown {
  project: string;
  totalMs: number;
  wallClockMs: number;
  share: number;
  sessionCount: number;
  entryCount: number;
  costUsd: number;
}

export interface ProviderBreakdown {
  provider: TimeProvider;
  totalMs: number;
  sessionCount: number;
  entryCount: number;
  costUsd: number;
}

export interface TagBreakdown {
  tag: string;
  totalMs: number;
  entryCount: number;
}

export interface TimeReport {
  range: { from: string; to: string; fromMs: number; toMs: number };
  summary: {
    totalMs: number;
    wallClockMs: number;
    overlapMs: number;
    parallelism: number;
    entryCount: number;
    sessionCount: number;
    projectCount: number;
    activeDays: number;
    totalCostUsd: number;
    activeNowCount: number;
    hiddenCount: number;
  };
  daily: DailyBucket[];
  byProject: ProjectBreakdown[];
  byProvider: ProviderBreakdown[];
  byTag: TagBreakdown[];
  entries: TimeEntry[];
  sessions: TimeSessionSummary[];
  facets: {
    projects: string[];
    tags: string[];
    providers: TimeProvider[];
  };
  meta: {
    windowDays: number;
    maxRangeDays: number;
    gapMinutes: number;
    cachedFiles: number;
    scannedAt: string;
    calendar: CalendarTimeSummary;
    remotes?: RemoteHostStatus[];
  };
}

export interface TimeQuery {
  from?: string;
  to?: string;
  gap?: number;
  project?: string;
  provider?: string;
  tag?: string;
  q?: string;
  includeHidden?: boolean;
  localOnly?: boolean;
}

// ---------------------------------------------------------------------------
// Local date helpers (always local timezone, never UTC-shifted)
// ---------------------------------------------------------------------------

export function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseLocalDayStart(ymd: string): number | null {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

export function parseLocalDayEnd(ymd: string): number | null {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

export function listLocalDays(fromMs: number, toMs: number): string[] {
  const out: string[] = [];
  const cur = new Date(fromMs);
  cur.setHours(0, 0, 0, 0);
  const end = new Date(toMs);
  end.setHours(0, 0, 0, 0);
  while (cur.getTime() <= end.getTime()) {
    out.push(localDayKey(cur.getTime()));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

export function splitIntervalByLocalDay(startMs: number, endMs: number): { date: string; startMs: number; endMs: number }[] {
  const out: { date: string; startMs: number; endMs: number }[] = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const d = new Date(cursor);
    const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    const segEnd = Math.min(endMs, nextMidnight);
    if (segEnd > cursor) {
      out.push({ date: localDayKey(cursor), startMs: cursor, endMs: segEnd });
    }
    cursor = segEnd;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Interval math (micro-spans -> blocks, interval union for wall-clock time)
// ---------------------------------------------------------------------------

function pushTimestamp(spans: [number, number][], ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (spans.length === 0) {
    spans.push([ms, ms]);
    return;
  }
  const last = spans[spans.length - 1];
  if (ms >= last[0]) {
    if (ms <= last[1] + MICRO_SPAN_GAP_MS) {
      if (ms > last[1]) last[1] = ms;
    } else {
      spans.push([ms, ms]);
    }
    return;
  }
  // Out-of-order timestamp (rare): append and normalize later.
  spans.push([ms, ms]);
}

function normalizeSpans(spans: [number, number][]): [number, number][] {
  if (spans.length <= 1) return spans;
  let sorted = true;
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] < spans[i - 1][0]) {
      sorted = false;
      break;
    }
  }
  const ordered = sorted ? spans : [...spans].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [[ordered[0][0], ordered[0][1]]];
  for (let i = 1; i < ordered.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = ordered[i];
    if (cur[0] <= prev[1] + MICRO_SPAN_GAP_MS) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

export function clusterSpans(spans: [number, number][], gapMs: number, nowMs: number): [number, number][] {
  if (spans.length === 0) return [];
  const blocks: [number, number][] = [[spans[0][0], spans[0][1]]];
  for (let i = 1; i < spans.length; i++) {
    const prev = blocks[blocks.length - 1];
    const cur = spans[i];
    if (cur[0] <= prev[1] + gapMs) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      blocks.push([cur[0], cur[1]]);
    }
  }
  return blocks.map(([s, e]) => {
    const minEnd = Math.min(nowMs, s + MIN_BLOCK_MS);
    return [s, Math.max(e, minEnd)];
  });
}

export function mergedDurationMs(intervals: [number, number][]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = sorted[0][0];
  let curEnd = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += Math.max(0, curEnd - curStart);
      curStart = s;
      curEnd = e;
    }
  }
  total += Math.max(0, curEnd - curStart);
  return total;
}

// ---------------------------------------------------------------------------
// Fast transcript parsers with incremental append support
// ---------------------------------------------------------------------------

function truncate(s: string, max = MAX_TITLE_LEN): string {
  const clean = s.replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max) + "…" : clean;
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

function projectName(p: string | null, slug: string): string {
  const base = (p ?? "").split("/").filter(Boolean).pop();
  return base ?? slug;
}

const TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;
const TYPE_RE = /"type"\s*:\s*"([^"]+)"/;
const CWD_RE = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const BRANCH_RE = /"gitBranch"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const NOISE_PREFIXES = ["<environment_context>", "<user_instructions>"];
const AGY_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const AGY_MODEL_RE = /`Model Selection` from .*? to ([^.\n]+)/;
const AGY_META_BLOCKS_RE = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g;

async function isClaudeRoutineHead(filePath: string): Promise<boolean> {
  const fh = await fs.open(filePath, "r").catch(() => null);
  if (fh === null) return false;
  try {
    const buf = Buffer.alloc(16_384);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.toString("utf8", 0, bytesRead);
    return head.includes("<scheduled-task name=");
  } finally {
    await fh.close();
  }
}

async function parseClaudeIncremental(
  filePath: string,
  slug: string,
  stat: { mtimeMs: number; size: number; ino: number },
  prev: CachedTranscript | undefined
): Promise<CachedTranscript> {
  const canAppend =
    prev !== undefined &&
    prev.provider === "claude" &&
    prev.ino === stat.ino &&
    stat.size >= prev.byteOffset &&
    prev.byteOffset > 0;

  if (canAppend && prev.isRoutine) {
    return { ...prev, mtimeMs: stat.mtimeMs, sizeBytes: stat.size, byteOffset: stat.size };
  }

  if (!canAppend && (await isClaudeRoutineHead(filePath))) {
    return {
      filePath,
      provider: "claude",
      slug,
      mtimeMs: stat.mtimeMs,
      sizeBytes: stat.size,
      ino: stat.ino,
      byteOffset: stat.size,
      isRoutine: true,
      hasUserInput: false,
      id: path.basename(filePath, ".jsonl"),
      customTitle: "",
      firstUserText: "",
      projectPath: null,
      gitBranch: null,
      model: "",
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      messageCount: 0,
      lastRole: "",
      lastStop: null,
      turnsStarted: 0,
      turnsDone: 0,
      spans: [],
    };
  }

  const state: CachedTranscript = canAppend
    ? { ...prev, spans: prev.spans.map(([a, b]) => [a, b] as [number, number]) }
    : {
        filePath,
        provider: "claude",
        slug,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        ino: stat.ino,
        byteOffset: 0,
        isRoutine: false,
        hasUserInput: false,
        id: path.basename(filePath, ".jsonl"),
        customTitle: "",
        firstUserText: "",
        projectPath: null,
        gitBranch: null,
        model: "",
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messageCount: 0,
        lastRole: "",
        lastStop: null,
        turnsStarted: 0,
        turnsDone: 0,
        spans: [],
      };

  const startOffset = canAppend ? prev.byteOffset : 0;
  const stream = createReadStream(filePath, { start: startOffset });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (line.trim() === "") continue;

    // Fast path for massive lines (tool outputs with base64 screenshots or huge diffs):
    // extract only timestamp/type/cwd/branch without parsing megabytes of JSON.
    if (line.length > FAST_LINE_LIMIT) {
      const tm = line.match(TYPE_RE);
      const t = tm?.[1] ?? "";
      if (t === "user" || t === "assistant") {
        const tsm = line.match(TS_RE);
        if (tsm) pushTimestamp(state.spans, Date.parse(tsm[1]));
        state.messageCount++;
        state.lastRole = t;
        if (state.projectPath === null) {
          const cm = line.match(CWD_RE);
          if (cm) state.projectPath = cm[1].replace(/\\"/g, '"');
        }
        if (state.gitBranch === null) {
          const bm = line.match(BRANCH_RE);
          if (bm) state.gitBranch = bm[1].replace(/\\"/g, '"');
        }
      }
      continue;
    }

    // Skip lines that are clearly non-relevant metadata before JSON.parse.
    if (
      !line.includes('"user"') &&
      !line.includes('"assistant"') &&
      !line.includes('"custom-title"')
    ) {
      continue;
    }

    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }

    const type = o.type;
    if (type === "custom-title" && typeof o.customTitle === "string") {
      state.customTitle = o.customTitle;
      continue;
    }
    if (type !== "user" && type !== "assistant") continue;

    if (typeof o.timestamp === "string") {
      pushTimestamp(state.spans, Date.parse(o.timestamp));
    }
    if (typeof o.cwd === "string" && o.cwd !== "" && state.projectPath === null) state.projectPath = o.cwd;
    if (typeof o.gitBranch === "string" && o.gitBranch !== "") state.gitBranch = o.gitBranch;

    state.messageCount++;
    state.lastRole = type;
    state.lastStop = type === "assistant" ? o.message?.stop_reason ?? null : null;

    if (type === "assistant") {
      if (typeof o.message?.model === "string") state.model = o.message.model;
      const u = o.message?.usage;
      if (u) {
        state.tokensOut += u.output_tokens ?? 0;
        state.tokensIn += u.input_tokens ?? 0;
        state.cacheReadTokens += u.cache_read_input_tokens ?? 0;
        state.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      }
    } else if (state.firstUserText === "") {
      const injected = o.isMeta === true || o.toolUseResult !== undefined;
      if (!injected) {
        const text = extractText(o.message?.content);
        if (text.includes("<scheduled-task name=")) {
          state.isRoutine = true;
          break;
        }
        if (text !== "" && !text.trimStart().startsWith("<")) {
          state.firstUserText = truncate(text);
          state.hasUserInput = true;
        }
      }
    }
  }

  state.spans = normalizeSpans(state.spans);
  state.mtimeMs = stat.mtimeMs;
  state.sizeBytes = stat.size;
  state.ino = stat.ino;
  state.byteOffset = stat.size;
  return state;
}

async function parseCodexIncremental(
  filePath: string,
  stat: { mtimeMs: number; size: number; ino: number },
  prev: CachedTranscript | undefined
): Promise<CachedTranscript> {
  const canAppend =
    prev !== undefined &&
    prev.provider === "codex" &&
    prev.ino === stat.ino &&
    stat.size >= prev.byteOffset &&
    prev.byteOffset > 0;

  const state: CachedTranscript = canAppend
    ? { ...prev, spans: prev.spans.map(([a, b]) => [a, b] as [number, number]) }
    : {
        filePath,
        provider: "codex",
        slug: "codex",
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        ino: stat.ino,
        byteOffset: 0,
        isRoutine: false,
        hasUserInput: false,
        id: path.basename(filePath, ".jsonl"),
        customTitle: "",
        firstUserText: "",
        projectPath: null,
        gitBranch: null,
        model: "",
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messageCount: 0,
        lastRole: "",
        lastStop: null,
        turnsStarted: 0,
        turnsDone: 0,
        spans: [],
      };

  const stream = createReadStream(filePath, { start: canAppend ? prev.byteOffset : 0 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const p = o.payload ?? {};
    if (typeof p.model === "string") state.model = p.model;
    const tu = p.info?.total_token_usage ?? p.total_token_usage;
    if (tu?.output_tokens != null) state.tokensOut = tu.output_tokens;
    if (tu?.input_tokens != null) state.tokensIn = tu.input_tokens;
    if (tu?.cached_input_tokens != null) state.cacheReadTokens = tu.cached_input_tokens;
    if (tu?.cache_write_input_tokens != null) state.cacheWriteTokens = tu.cache_write_input_tokens;

    const ts = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;

    if (o.type === "session_meta") {
      if (p.id) state.id = p.id;
      if (p.cwd) state.projectPath = p.cwd;
      if (p.git?.branch) state.gitBranch = p.git.branch;
      if (p.thread_source === "automation") state.isRoutine = true;
    } else if (p.type === "task_started") {
      state.turnsStarted++;
      pushTimestamp(state.spans, ts);
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      state.turnsDone++;
      pushTimestamp(state.spans, ts);
    } else if (
      p.type === "custom_tool_call" ||
      p.type === "function_call" ||
      p.type === "custom_tool_call_output" ||
      p.type === "function_call_output"
    ) {
      pushTimestamp(state.spans, ts);
    } else if (o.type === "response_item" && p.type === "message") {
      const role = p.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractText(p.content);
      if (text === "") continue;
      state.messageCount++;
      state.lastRole = role;
      pushTimestamp(state.spans, ts);
      if (
        role === "user" &&
        state.firstUserText === "" &&
        !NOISE_PREFIXES.some((np) => text.trimStart().startsWith(np)) &&
        !text.trimStart().startsWith("<")
      ) {
        state.firstUserText = truncate(text);
        state.hasUserInput = true;
      }
    }
  }

  state.spans = normalizeSpans(state.spans);
  state.mtimeMs = stat.mtimeMs;
  state.sizeBytes = stat.size;
  state.ino = stat.ino;
  state.byteOffset = stat.size;
  return state;
}

async function parseAntigravityIncremental(
  filePath: string,
  slug: string,
  stat: { mtimeMs: number; size: number; ino: number },
  prev: CachedTranscript | undefined
): Promise<CachedTranscript> {
  const canAppend =
    prev !== undefined &&
    prev.provider === "antigravity" &&
    prev.ino === stat.ino &&
    stat.size >= prev.byteOffset &&
    prev.byteOffset > 0;

  const state: CachedTranscript = canAppend
    ? { ...prev, spans: prev.spans.map(([a, b]) => [a, b] as [number, number]) }
    : {
        filePath,
        provider: "antigravity",
        slug,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        ino: stat.ino,
        byteOffset: 0,
        isRoutine: false,
        hasUserInput: false,
        id: slug,
        customTitle: "",
        firstUserText: "",
        projectPath: null,
        gitBranch: null,
        model: "",
        tokensIn: 0,
        tokensOut: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        messageCount: 0,
        lastRole: "",
        lastStop: null,
        turnsStarted: 0,
        turnsDone: 0,
        spans: [],
      };

  const stream = createReadStream(filePath, { start: canAppend ? prev.byteOffset : 0 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (line.trim() === "") continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = typeof o.created_at === "string" ? Date.parse(o.created_at) : NaN;
    const type = o.type;

    if (type === "USER_INPUT") {
      pushTimestamp(state.spans, ts);
      const rawContent = typeof o.content === "string" ? o.content : "";
      const modelMatch = rawContent.match(AGY_MODEL_RE);
      if (modelMatch) state.model = modelMatch[1].trim();
      if (o.source === "USER_EXPLICIT") state.hasUserInput = true;
      state.messageCount++;
      state.lastRole = "user";
      if (state.firstUserText === "") {
        const m = rawContent.match(AGY_REQUEST_RE);
        const text = (m ? m[1] : rawContent.replace(AGY_META_BLOCKS_RE, " ")).trim();
        if (text.includes("<scheduled-task name=")) state.isRoutine = true;
        if (text !== "") state.firstUserText = truncate(text);
      }
    } else if (type === "PLANNER_RESPONSE") {
      pushTimestamp(state.spans, ts);
      state.tokensIn += Number(o.input_tokens ?? 0) || 0;
      state.cacheReadTokens += Number(o.cache_read_tokens ?? 0) || 0;
      state.tokensOut += Number(o.output_tokens ?? 0) || 0;
      state.messageCount++;
      state.lastRole = "assistant";
    } else if (type === "GENERIC") {
      pushTimestamp(state.spans, ts);
    }
  }

  state.spans = normalizeSpans(state.spans);
  state.mtimeMs = stat.mtimeMs;
  state.sizeBytes = stat.size;
  state.ino = stat.ino;
  state.byteOffset = stat.size;
  return state;
}

// ---------------------------------------------------------------------------
// Persistent Disk Cache + Concurrent Scanner
// ---------------------------------------------------------------------------

let memCache: Map<string, CachedTranscript> | null = null;
let inflightRefresh: Promise<CachedTranscript[]> | null = null;
let lastScanAt = 0;
const TIME_SCAN_TTL_MS = 4000;

async function loadDiskCache(): Promise<Map<string, CachedTranscript>> {
  if (memCache !== null) return memCache;
  const map = new Map<string, CachedTranscript>();
  const raw = await fs.readFile(CACHE_FILE, "utf8").catch(() => "");
  if (raw !== "") {
    try {
      const parsed = JSON.parse(raw) as DiskCache;
      if (parsed.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === "object") {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (v && typeof v === "object" && Array.isArray(v.spans)) map.set(k, v);
        }
      }
    } catch {
      /* corrupt cache is ignored and rebuilt */
    }
  }
  memCache = map;
  return map;
}

async function saveDiskCache(map: Map<string, CachedTranscript>): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const payload: DiskCache = {
    version: CACHE_VERSION,
    entries: Object.fromEntries(map.entries()),
  };
  const tmp = CACHE_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(payload));
  await fs.rename(tmp, CACHE_FILE);
}

interface Candidate {
  filePath: string;
  slug: string;
  provider: "claude" | "codex" | "antigravity";
  mtimeMs: number;
  size: number;
  ino: number;
}

async function discoverCandidates(cfg: AppConfig, cutoffMs: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const agyRoots = antigravityDirs(cfg);

  const [claudeSlugs, codexFiles, agyPerRoot] = await Promise.all([
    fs.readdir(cfg.claudeProjectsDir).catch(() => [] as string[]),
    (async () => {
      const acc: string[] = [];
      await walkJsonl(cfg.codexDir, acc);
      return acc;
    })(),
    Promise.all(
      agyRoots.map(async (root) => ({
        root,
        entries: await fs.readdir(path.join(root, "brain"), { withFileTypes: true }).catch(() => []),
      }))
    ),
  ]);

  const agyBySlug = new Map<string, Candidate>();
  await Promise.all([
    Promise.all(
      claudeSlugs.map(async (slug) => {
        const dir = path.join(cfg.claudeProjectsDir, slug);
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        await Promise.all(
          entries.map(async (e) => {
            if (!e.isFile() || !e.name.endsWith(".jsonl")) return;
            const full = path.join(dir, e.name);
            const st = await fs.stat(full).catch(() => null);
            if (st && st.mtimeMs >= cutoffMs) {
              out.push({ filePath: full, slug, provider: "claude", mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
            }
          })
        );
      })
    ),
    Promise.all(
      codexFiles.map(async (f) => {
        const st = await fs.stat(f).catch(() => null);
        if (st && st.mtimeMs >= cutoffMs) {
          out.push({ filePath: f, slug: "codex", provider: "codex", mtimeMs: st.mtimeMs, size: st.size, ino: st.ino });
        }
      })
    ),
    Promise.all(
      agyPerRoot.map(async ({ root, entries }) => {
        await Promise.all(
          entries.map(async (e) => {
            if (!e.isDirectory()) return;
            const full = path.join(root, "brain", e.name, ".system_generated", "logs", "transcript.jsonl");
            const st = await fs.stat(full).catch(() => null);
            if (st && st.isFile() && st.mtimeMs >= cutoffMs) {
              const prev = agyBySlug.get(e.name);
              if (!prev || st.mtimeMs >= prev.mtimeMs) {
                agyBySlug.set(e.name, {
                  filePath: full,
                  slug: e.name,
                  provider: "antigravity",
                  mtimeMs: st.mtimeMs,
                  size: st.size,
                  ino: st.ino,
                });
              }
            }
          })
        );
      })
    ),
  ]);

  out.push(...agyBySlug.values());
  return out;
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) break;
      await fn(items[i]);
    }
  });
  await Promise.all(workers);
}

export async function scanTranscripts(cfg: AppConfig, force = false): Promise<CachedTranscript[]> {
  const cache = await loadDiskCache();
  if (!force && lastScanAt > 0 && Date.now() - lastScanAt < TIME_SCAN_TTL_MS) {
    return [...cache.values()];
  }
  if (inflightRefresh !== null) return inflightRefresh;

  inflightRefresh = (async () => {
    const windowDays = Math.max(1, cfg.timeWindowDays || 30);
    const cutoffMs = Date.now() - windowDays * 86_400_000;
    const candidates = await discoverCandidates(cfg, cutoffMs);
    const activePaths = new Set(candidates.map((c) => c.filePath));
    let dirty = false;

    // Evict stale entries outside the rolling window so the disk cache stays small.
    for (const key of cache.keys()) {
      if (!activePaths.has(key)) {
        cache.delete(key);
        dirty = true;
      }
    }

    const toParse = candidates.filter((c) => {
      const hit = cache.get(c.filePath);
      return !hit || hit.mtimeMs !== c.mtimeMs || hit.sizeBytes !== c.size;
    });

    if (toParse.length > 0) {
      await runPool(toParse, SCAN_CONCURRENCY, async (c) => {
        const prev = cache.get(c.filePath);
        try {
          const parsed =
            c.provider === "claude"
              ? await parseClaudeIncremental(c.filePath, c.slug, c, prev)
              : c.provider === "codex"
                ? await parseCodexIncremental(c.filePath, c, prev)
                : await parseAntigravityIncremental(c.filePath, c.slug, c, prev);
          cache.set(c.filePath, parsed);
          dirty = true;
        } catch {
          /* ignore unreadable or half-written file */
        }
      });
    }

    if (dirty) {
      await saveDiskCache(cache).catch(() => {});
    }
    lastScanAt = Date.now();
    return [...cache.values()];
  })();

  try {
    return await inflightRefresh;
  } finally {
    inflightRefresh = null;
  }
}

export function warmTimeCache(cfg: AppConfig, opts: { calendar?: boolean } = {}): void {
  scanTranscripts(cfg).catch(() => {});
  if (opts.calendar !== false) warmCalendarCache(cfg);
}

// ---------------------------------------------------------------------------
// Report Builder (Clockify-style aggregation)
// ---------------------------------------------------------------------------

export function resolveSessionMeta(
  t: CachedTranscript,
  liveClaude: Awaited<ReturnType<typeof scanLiveClaude>>,
  codexIndex: Awaited<ReturnType<typeof readCodexIndex>>,
  codexState: Awaited<ReturnType<typeof readCodexState>>,
  agyState: Awaited<ReturnType<typeof readAntigravityState>>
): {
  skip: boolean;
  title: string;
  project: string;
  projectPath: string | null;
  gitBranch: string | null;
  liveWorking: boolean;
} {
  if (t.isRoutine || t.spans.length === 0) {
    return { skip: true, title: "", project: "", projectPath: null, gitBranch: null, liveWorking: false };
  }

  if (t.provider === "antigravity") {
    const summary = agyState.summaries.get(t.slug);
    if (!t.hasUserInput) return { skip: true, title: "", project: "", projectPath: null, gitBranch: null, liveWorking: false };
    if (summary && (summary.nestingDepth > 0 || summary.parentId !== "")) {
      return { skip: true, title: "", project: "", projectPath: null, gitBranch: null, liveWorking: false };
    }
    const annotation = agyState.annotations.get(t.id);
    const title = truncate(summary?.title || annotation?.title || t.firstUserText || t.id);
    const ws = primaryWorkspace(summary);
    const project = projectName(ws.projectPath, ws.projectSlug);
    const liveWorking =
      agyState.appRunning &&
      summary !== undefined &&
      !summary.killed &&
      !summary.archived &&
      /RUNNING/i.test(summary.status);
    return { skip: false, title, project, projectPath: ws.projectPath, gitBranch: t.gitBranch, liveWorking };
  }

  if (t.provider === "codex") {
    const idx = codexIndex.get(t.id);
    const title = truncate(idx?.threadName || t.firstUserText || t.id);
    const projectPath = t.projectPath ?? codexState.roots.get(t.id) ?? null;
    const project = projectName(projectPath, "codex");
    const liveWorking = t.turnsStarted > t.turnsDone && (codexState.appRunning || (projectPath !== null && codexState.cliCwds.has(projectPath)));
    return { skip: false, title, project, projectPath, gitBranch: t.gitBranch, liveWorking };
  }

  // Claude
  const proc = liveClaude.get(t.id) ?? null;
  const title =
    proc !== null && proc.nameSource === "user" && proc.name !== ""
      ? truncate(proc.name)
      : truncate(t.customTitle || t.firstUserText || proc?.name || t.id);
  const project = projectName(t.projectPath, t.slug);
  const workingStatus =
    t.lastRole === "user" || (t.lastRole === "assistant" && t.lastStop === "tool_use");
  const liveWorking = proc !== null && workingStatus;
  return { skip: false, title, project, projectPath: t.projectPath, gitBranch: t.gitBranch, liveWorking };
}

function mergeTags(sessionOv?: SessionOverride, entryOv?: EntryOverride): string[] {
  if (entryOv?.tags !== undefined) return entryOv.tags;
  if (sessionOv?.tags !== undefined) return sessionOv.tags;
  return [];
}

function buildManualEntry(m: ManualTimeEntry, fromMs: number, toMs: number): TimeEntry | null {
  if (m.endMs <= fromMs || m.startMs >= toMs) return null;
  const startMs = Math.max(m.startMs, fromMs);
  const endMs = Math.min(m.endMs, toMs);
  if (endMs <= startMs) return null;
  return {
    id: m.id,
    sessionId: null,
    kind: "manual",
    provider: "manual",
    title: m.title,
    originalTitle: m.title,
    project: m.project || "General",
    originalProject: m.project || "General",
    gitBranch: null,
    model: "",
    tags: m.tags,
    notes: m.notes,
    startMs,
    endMs,
    durationMs: endMs - startMs,
    originalStartMs: m.startMs,
    originalEndMs: m.endMs,
    date: localDayKey(startMs),
    edited: false,
    hidden: false,
    live: false,
    costUsd: 0,
  };
}

export async function collectLocalTimeEntries(
  cfg: AppConfig,
  query: { from?: string; to?: string; gap?: number } = {}
): Promise<RemoteTimeEntriesPayload> {
  const nowMs = Date.now();
  const windowDays = Math.max(1, cfg.timeWindowDays || 30);
  const gapMinutes =
    typeof query.gap === "number" && Number.isFinite(query.gap) && query.gap >= 1 && query.gap <= 120
      ? Math.round(query.gap)
      : Math.max(1, cfg.timeGapMinutes || 15);
  const gapMs = gapMinutes * 60_000;

  const todayKey = localDayKey(nowMs);
  const defaultFromDate = new Date(nowMs);
  defaultFromDate.setDate(defaultFromDate.getDate() - 6);
  const defaultFromKey = localDayKey(defaultFromDate.getTime());

  const fromKey = query.from && parseLocalDayStart(query.from) !== null ? query.from : defaultFromKey;
  const toKey = query.to && parseLocalDayEnd(query.to) !== null ? query.to : todayKey;
  let fromMs = parseLocalDayStart(fromKey)!;
  let toMs = parseLocalDayEnd(toKey)!;
  if (toMs < fromMs) {
    const tmp = fromMs;
    fromMs = parseLocalDayStart(toKey)!;
    toMs = parseLocalDayEnd(localDayKey(tmp))!;
  }

  const [transcripts, liveClaude, codexIndex, codexState, agyState, pricing] = await Promise.all([
    scanTranscripts(cfg),
    scanLiveClaude(cfg),
    readCodexIndex(cfg),
    readCodexState(),
    readAntigravityState(antigravityDirs(cfg)),
    loadPricing(),
  ]);

  const entries: RemoteRawTimeEntry[] = [];
  const branchCache = new Map<string, string | null>();
  const getBranch = async (p: string | null): Promise<string | null> => {
    if (!p) return null;
    if (branchCache.has(p)) return branchCache.get(p)!;
    const b = await readGitBranch(p);
    branchCache.set(p, b);
    return b;
  };

  for (const t of transcripts) {
    const meta = resolveSessionMeta(t, liveClaude, codexIndex, codexState, agyState);
    if (meta.skip) continue;

    const blocks = clusterSpans(t.spans, gapMs, nowMs);
    if (blocks.length === 0) continue;

    let lastBlockLive = false;
    if (meta.liveWorking) {
      const last = blocks[blocks.length - 1];
      if (nowMs - last[1] <= gapMs && nowMs > last[1]) {
        last[1] = nowMs;
        lastBlockLive = true;
      } else if (nowMs - last[1] <= gapMs) {
        lastBlockLive = true;
      }
    }

    const totalSessionDurationMs = blocks.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    const totalSessionCost = costUsd(t, pricing);
    const gitBranch =
      t.provider === "antigravity" && meta.projectPath ? await getBranch(meta.projectPath) : meta.gitBranch;

    for (let i = 0; i < blocks.length; i++) {
      const [origStart, origEnd] = blocks[i];
      if (origEnd <= fromMs || origStart >= toMs) continue;
      const startMs = Math.max(origStart, fromMs);
      const endMs = Math.min(origEnd, toMs);
      if (endMs <= startMs) continue;

      const durationMs = endMs - startMs;
      const blockOrigDur = Math.max(1, origEnd - origStart);
      const blockCost =
        totalSessionDurationMs > 0
          ? totalSessionCost * (Math.min(durationMs, blockOrigDur) / totalSessionDurationMs)
          : 0;

      entries.push({
        id: `${t.id}:${origStart}`,
        sessionId: t.id,
        kind: "auto",
        provider: t.provider,
        title: meta.title,
        originalTitle: meta.title,
        project: meta.project,
        originalProject: meta.project,
        gitBranch,
        model: t.model,
        tags: [],
        notes: "",
        startMs,
        endMs,
        durationMs,
        originalStartMs: origStart,
        originalEndMs: origEnd,
        date: localDayKey(startMs),
        edited: false,
        hidden: false,
        live: lastBlockLive && i === blocks.length - 1,
        costUsd: blockCost,
      });
    }
  }

  return {
    entries,
    cachedFiles: transcripts.length,
    windowDays,
    scannedAt: new Date().toISOString(),
  };
}

export async function buildTimeReport(cfg: AppConfig, query: TimeQuery = {}): Promise<TimeReport> {
  const nowMs = Date.now();
  const windowDays = Math.max(1, cfg.timeWindowDays || 30);
  const gapMinutes =
    typeof query.gap === "number" && Number.isFinite(query.gap) && query.gap >= 1 && query.gap <= 120
      ? Math.round(query.gap)
      : Math.max(1, cfg.timeGapMinutes || 15);
  const gapMs = gapMinutes * 60_000;

  // Default range: last 7 days ending today (local time).
  const todayKey = localDayKey(nowMs);
  const defaultFromDate = new Date(nowMs);
  defaultFromDate.setDate(defaultFromDate.getDate() - 6);
  const defaultFromKey = localDayKey(defaultFromDate.getTime());

  const fromKey = query.from && parseLocalDayStart(query.from) !== null ? query.from : defaultFromKey;
  const toKey = query.to && parseLocalDayEnd(query.to) !== null ? query.to : todayKey;
  let fromMs = parseLocalDayStart(fromKey)!;
  let toMs = parseLocalDayEnd(toKey)!;
  if (toMs < fromMs) {
    const tmp = fromMs;
    fromMs = parseLocalDayStart(toKey)!;
    toMs = parseLocalDayEnd(localDayKey(tmp))!;
  }

  const remotesToPoll = query.localOnly ? [] : cfg.remotes ?? [];
  const [transcripts, timeData, liveClaude, codexIndex, codexState, agyState, pricing, calendarData, remoteResults] =
    await Promise.all([
      scanTranscripts(cfg),
      loadTimeData(),
      scanLiveClaude(cfg),
      readCodexIndex(cfg),
      readCodexState(),
      readAntigravityState(antigravityDirs(cfg)),
      loadPricing(),
      getCalendarTimeData(cfg),
      Promise.all(
        remotesToPoll.map(async (remote) => ({
          remote,
          data: await fetchRemoteTimeEntries(remote, {
            from: localDayKey(fromMs),
            to: localDayKey(toMs),
            gap: gapMinutes,
          }),
        }))
      ),
    ]);

  const allProjects = new Set<string>();
  const allTags = new Set<string>(timeData.tags);
  const allProviders = new Set<TimeProvider>();

  const candidateEntries: TimeEntry[] = [];
  const sessionTotalsCost = new Map<string, number>();

  // Cache git branch lookups for Antigravity workspaces in this report.
  const branchCache = new Map<string, string | null>();
  const getBranch = async (p: string | null): Promise<string | null> => {
    if (!p) return null;
    if (branchCache.has(p)) return branchCache.get(p)!;
    const b = await readGitBranch(p);
    branchCache.set(p, b);
    return b;
  };

  for (const t of transcripts) {
    const meta = resolveSessionMeta(t, liveClaude, codexIndex, codexState, agyState);
    if (meta.skip) continue;

    const sessionOv = timeData.sessionOverrides[t.id];
    const blocks = clusterSpans(t.spans, gapMs, nowMs);
    if (blocks.length === 0) continue;

    // Extend the last block up to `now` if the session is actively working right now.
    let lastBlockLive = false;
    if (meta.liveWorking) {
      const last = blocks[blocks.length - 1];
      if (nowMs - last[1] <= gapMs && nowMs > last[1]) {
        last[1] = nowMs;
        lastBlockLive = true;
      } else if (nowMs - last[1] <= gapMs) {
        lastBlockLive = true;
      }
    }

    const totalSessionDurationMs = blocks.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    const totalSessionCost = costUsd(t, pricing);
    sessionTotalsCost.set(t.id, totalSessionCost);

    const gitBranch =
      t.provider === "antigravity" && meta.projectPath ? await getBranch(meta.projectPath) : meta.gitBranch;

    for (let i = 0; i < blocks.length; i++) {
      const [origStart, origEnd] = blocks[i];
      const entryId = `${t.id}:${origStart}`;
      const entryOv = timeData.entryOverrides[entryId];

      const rawStart = entryOv?.startMs ?? origStart;
      const rawEnd = entryOv?.endMs ?? origEnd;

      const project = entryOv?.project ?? sessionOv?.project ?? meta.project;
      const tags = mergeTags(sessionOv, entryOv);
      allProjects.add(project);
      for (const tg of tags) allTags.add(tg);
      allProviders.add(t.provider);

      // Check range overlap
      if (rawEnd <= fromMs || rawStart >= toMs) continue;
      const startMs = Math.max(rawStart, fromMs);
      const endMs = Math.min(rawEnd, toMs);
      if (endMs <= startMs) continue;

      const durationMs = endMs - startMs;
      const blockOrigDur = Math.max(1, origEnd - origStart);
      const blockCost =
        totalSessionDurationMs > 0
          ? totalSessionCost * (Math.min(durationMs, blockOrigDur) / totalSessionDurationMs)
          : 0;

      const hidden = Boolean(entryOv?.hidden ?? sessionOv?.hidden ?? false);
      const edited =
        sessionOv !== undefined ||
        (entryOv !== undefined && Object.keys(entryOv).some((k) => k !== "hidden"));

      candidateEntries.push({
        id: entryId,
        sessionId: t.id,
        kind: "auto",
        provider: t.provider,
        title: entryOv?.title ?? sessionOv?.title ?? meta.title,
        originalTitle: meta.title,
        project,
        originalProject: meta.project,
        gitBranch,
        model: t.model,
        tags,
        notes: entryOv?.notes ?? sessionOv?.notes ?? "",
        startMs,
        endMs,
        durationMs,
        originalStartMs: origStart,
        originalEndMs: origEnd,
        date: localDayKey(startMs),
        edited,
        hidden,
        live: lastBlockLive && i === blocks.length - 1,
        costUsd: blockCost,
      });
    }
  }

  // Merge remote nodes' auto time entries, applying Hub-side overrides/tags/hidden flags.
  let remoteCachedFiles = 0;
  let maxRemoteWindowDays = 0;
  const remoteStatuses: RemoteHostStatus[] = [];
  for (const { remote, data } of remoteResults) {
    remoteStatuses.push(data.status);
    remoteCachedFiles += data.cachedFiles;
    if (data.windowDays > maxRemoteWindowDays) maxRemoteWindowDays = data.windowDays;
    for (const raw of data.entries) {
      const entryId = encodeRemoteId(remote.id, raw.id);
      const sessionId = raw.sessionId ? encodeRemoteId(remote.id, raw.sessionId) : null;
      const sessionOv = sessionId ? timeData.sessionOverrides[sessionId] : undefined;
      const entryOv = timeData.entryOverrides[entryId];

      const rawStart = entryOv?.startMs ?? raw.originalStartMs;
      const rawEnd = entryOv?.endMs ?? raw.originalEndMs;
      const project = entryOv?.project ?? sessionOv?.project ?? raw.originalProject;
      const tags = mergeTags(sessionOv, entryOv);

      allProjects.add(project);
      for (const tg of tags) allTags.add(tg);
      allProviders.add(raw.provider);

      if (rawEnd <= fromMs || rawStart >= toMs) continue;
      const startMs = Math.max(rawStart, fromMs);
      const endMs = Math.min(rawEnd, toMs);
      if (endMs <= startMs) continue;

      const hidden = Boolean(entryOv?.hidden ?? sessionOv?.hidden ?? false);
      const edited =
        sessionOv !== undefined ||
        (entryOv !== undefined && Object.keys(entryOv).some((k) => k !== "hidden"));

      candidateEntries.push({
        id: entryId,
        sessionId,
        kind: "auto",
        provider: raw.provider,
        title: entryOv?.title ?? sessionOv?.title ?? raw.originalTitle,
        originalTitle: raw.originalTitle,
        project,
        originalProject: raw.originalProject,
        gitBranch: raw.gitBranch,
        model: raw.model,
        tags,
        notes: entryOv?.notes ?? sessionOv?.notes ?? "",
        startMs,
        endMs,
        durationMs: endMs - startMs,
        originalStartMs: raw.originalStartMs,
        originalEndMs: raw.originalEndMs,
        date: localDayKey(startMs),
        edited,
        hidden,
        live: raw.live,
        costUsd: raw.costUsd,
        hostId: remote.id,
        hostName: remote.name,
      });
    }
  }

  for (const m of timeData.manualEntries) {
    allProjects.add(m.project || "General");
    for (const tg of m.tags) allTags.add(tg);
    allProviders.add("manual");
    const built = buildManualEntry(m, fromMs, toMs);
    if (built) candidateEntries.push(built);
  }

  // Accepted Google Calendar video meetings that have already finished ("cursadas").
  const defaultMeetProject = cfg.calendar.defaultProject?.trim() || "Reuniones";
  for (const ev of calendarData.events) {
    if (ev.endMs > nowMs) continue;
    const entryId = `gcal:${ev.id}`;
    const sessionId = ev.recurringEventId ? `gcal-series:${ev.recurringEventId}` : null;
    const sessionOv = sessionId ? timeData.sessionOverrides[sessionId] : undefined;
    const entryOv = timeData.entryOverrides[entryId];

    const rawStart = entryOv?.startMs ?? ev.startMs;
    const rawEnd = entryOv?.endMs ?? ev.endMs;
    const project = entryOv?.project ?? sessionOv?.project ?? defaultMeetProject;
    const tags = mergeTags(sessionOv, entryOv);

    allProjects.add(project);
    for (const tg of tags) allTags.add(tg);
    allProviders.add("calendar");

    if (rawEnd <= fromMs || rawStart >= toMs) continue;
    const startMs = Math.max(rawStart, fromMs);
    const endMs = Math.min(rawEnd, toMs);
    if (endMs <= startMs) continue;

    const hidden = Boolean(entryOv?.hidden ?? sessionOv?.hidden ?? false);
    const edited =
      sessionOv !== undefined ||
      (entryOv !== undefined && Object.keys(entryOv).some((k) => k !== "hidden"));

    candidateEntries.push({
      id: entryId,
      sessionId,
      kind: "auto",
      provider: "calendar",
      title: entryOv?.title ?? sessionOv?.title ?? ev.title,
      originalTitle: ev.title,
      project,
      originalProject: defaultMeetProject,
      gitBranch: null,
      model: "",
      tags,
      notes: entryOv?.notes ?? sessionOv?.notes ?? "",
      startMs,
      endMs,
      durationMs: endMs - startMs,
      originalStartMs: ev.startMs,
      originalEndMs: ev.endMs,
      date: localDayKey(startMs),
      edited,
      hidden,
      live: false,
      costUsd: 0,
    });
  }

  // Apply user filters (except hidden first, so we can report hiddenCount accurately).
  const filterProject = query.project?.trim() ?? "";
  const filterProvider = query.provider?.trim() ?? "";
  const filterTag = query.tag?.trim().toLowerCase() ?? "";
  const filterQ = query.q?.trim().toLowerCase() ?? "";
  const includeHidden = query.includeHidden === true;

  const matchingFilters = candidateEntries.filter((e) => {
    if (filterProject !== "" && e.project !== filterProject) return false;
    if (filterProvider !== "" && e.provider !== filterProvider) return false;
    if (filterTag !== "" && !e.tags.some((tg) => tg.toLowerCase() === filterTag)) return false;
    if (filterQ !== "") {
      const hay = [e.title, e.project, e.gitBranch ?? "", e.model, e.notes, e.hostName ?? "", ...e.tags]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(filterQ)) return false;
    }
    return true;
  });

  const hiddenCount = matchingFilters.filter((e) => e.hidden).length;
  const visibleEntries = (includeHidden ? matchingFilters : matchingFilters.filter((e) => !e.hidden)).sort(
    (a, b) => b.startMs - a.startMs
  );

  // Totals & KPIs (hidden entries excluded from summary totals even when includeHidden is on so totals stay honest)
  const countedEntries = visibleEntries.filter((e) => !e.hidden);
  const totalMs = countedEntries.reduce((acc, e) => acc + e.durationMs, 0);
  const wallClockMs = mergedDurationMs(countedEntries.map((e) => [e.startMs, e.endMs]));
  const overlapMs = Math.max(0, totalMs - wallClockMs);
  const parallelism = wallClockMs > 0 ? Number((totalMs / wallClockMs).toFixed(2)) : 1;
  const totalCostUsd = countedEntries.reduce((acc, e) => acc + e.costUsd, 0);

  // Daily breakdown (with exact midnight-crossing split!)
  const dayKeys = listLocalDays(fromMs, toMs);
  const dailyMap = new Map<
    string,
    { totalMs: number; intervals: [number, number][]; byProject: Record<string, number> }
  >();
  for (const dk of dayKeys) {
    dailyMap.set(dk, { totalMs: 0, intervals: [], byProject: {} });
  }
  for (const e of countedEntries) {
    const parts = splitIntervalByLocalDay(e.startMs, e.endMs);
    for (const part of parts) {
      const bucket = dailyMap.get(part.date);
      if (!bucket) continue;
      const dur = part.endMs - part.startMs;
      bucket.totalMs += dur;
      bucket.intervals.push([part.startMs, part.endMs]);
      bucket.byProject[e.project] = (bucket.byProject[e.project] ?? 0) + dur;
    }
  }
  const daily: DailyBucket[] = dayKeys.map((date) => {
    const b = dailyMap.get(date)!;
    return {
      date,
      totalMs: b.totalMs,
      wallClockMs: mergedDurationMs(b.intervals),
      byProject: b.byProject,
    };
  });
  const activeDays = daily.filter((d) => d.totalMs > 0).length;

  // Project breakdown
  const projMap = new Map<
    string,
    { totalMs: number; intervals: [number, number][]; sessions: Set<string>; entryCount: number; costUsd: number }
  >();
  for (const e of countedEntries) {
    let p = projMap.get(e.project);
    if (!p) {
      p = { totalMs: 0, intervals: [], sessions: new Set(), entryCount: 0, costUsd: 0 };
      projMap.set(e.project, p);
    }
    p.totalMs += e.durationMs;
    p.intervals.push([e.startMs, e.endMs]);
    if (e.sessionId) p.sessions.add(e.sessionId);
    p.entryCount++;
    p.costUsd += e.costUsd;
  }
  const byProject: ProjectBreakdown[] = [...projMap.entries()]
    .map(([project, p]) => ({
      project,
      totalMs: p.totalMs,
      wallClockMs: mergedDurationMs(p.intervals),
      share: totalMs > 0 ? p.totalMs / totalMs : 0,
      sessionCount: p.sessions.size,
      entryCount: p.entryCount,
      costUsd: p.costUsd,
    }))
    .sort((a, b) => b.totalMs - a.totalMs);

  // Provider breakdown
  const provMap = new Map<
    TimeProvider,
    { totalMs: number; sessions: Set<string>; entryCount: number; costUsd: number }
  >();
  for (const e of countedEntries) {
    let p = provMap.get(e.provider);
    if (!p) {
      p = { totalMs: 0, sessions: new Set(), entryCount: 0, costUsd: 0 };
      provMap.set(e.provider, p);
    }
    p.totalMs += e.durationMs;
    if (e.sessionId) p.sessions.add(e.sessionId);
    p.entryCount++;
    p.costUsd += e.costUsd;
  }
  const byProvider: ProviderBreakdown[] = [...provMap.entries()]
    .map(([provider, p]) => ({
      provider,
      totalMs: p.totalMs,
      sessionCount: p.sessions.size,
      entryCount: p.entryCount,
      costUsd: p.costUsd,
    }))
    .sort((a, b) => b.totalMs - a.totalMs);

  // Tag breakdown
  const tagMap = new Map<string, { totalMs: number; entryCount: number }>();
  for (const e of countedEntries) {
    for (const tg of e.tags) {
      const cur = tagMap.get(tg) ?? { totalMs: 0, entryCount: 0 };
      cur.totalMs += e.durationMs;
      cur.entryCount++;
      tagMap.set(tg, cur);
    }
  }
  const byTag: TagBreakdown[] = [...tagMap.entries()]
    .map(([tag, v]) => ({ tag, totalMs: v.totalMs, entryCount: v.entryCount }))
    .sort((a, b) => b.totalMs - a.totalMs);

  // Session-grouped summaries (includes visible entries, including hidden if includeHidden is on)
  const sessMap = new Map<string, TimeSessionSummary>();
  for (const e of visibleEntries) {
    if (e.sessionId === null || e.provider === "manual") continue;
    let s = sessMap.get(e.sessionId);
    if (!s) {
      const ov = timeData.sessionOverrides[e.sessionId];
      s = {
        sessionId: e.sessionId,
        provider: e.provider,
        title: ov?.title ?? e.originalTitle,
        originalTitle: e.originalTitle,
        project: ov?.project ?? e.originalProject,
        originalProject: e.originalProject,
        gitBranch: e.gitBranch,
        model: e.model,
        tags: ov?.tags ?? e.tags,
        notes: ov?.notes ?? "",
        totalMs: 0,
        blockCount: 0,
        firstStartMs: e.startMs,
        lastEndMs: e.endMs,
        costUsd: 0,
        edited: ov !== undefined,
        hidden: Boolean(ov?.hidden),
        live: false,
        entries: [],
        ...(e.hostId ? { hostId: e.hostId } : {}),
        ...(e.hostName ? { hostName: e.hostName } : {}),
      };
      sessMap.set(e.sessionId, s);
    }
    s.entries.push(e);
    if (!e.hidden) {
      s.totalMs += e.durationMs;
      s.costUsd += e.costUsd;
    }
    s.blockCount++;
    if (e.startMs < s.firstStartMs) s.firstStartMs = e.startMs;
    if (e.endMs > s.lastEndMs) s.lastEndMs = e.endMs;
    if (e.live) s.live = true;
    if (e.edited) s.edited = true;
  }
  const sessions = [...sessMap.values()].sort((a, b) => b.lastEndMs - a.lastEndMs);

  const uniqueCountedSessions = new Set(countedEntries.map((e) => e.sessionId).filter(Boolean));
  const activeNowCount = countedEntries.filter((e) => e.live).length;

  return {
    range: {
      from: localDayKey(fromMs),
      to: localDayKey(toMs),
      fromMs,
      toMs,
    },
    summary: {
      totalMs,
      wallClockMs,
      overlapMs,
      parallelism,
      entryCount: countedEntries.length,
      sessionCount: uniqueCountedSessions.size,
      projectCount: byProject.length,
      activeDays,
      totalCostUsd,
      activeNowCount,
      hiddenCount,
    },
    daily,
    byProject,
    byProvider,
    byTag,
    entries: visibleEntries,
    sessions,
    facets: {
      projects: [...allProjects].sort((a, b) => a.localeCompare(b)),
      tags: [...allTags].sort((a, b) => a.localeCompare(b)),
      providers: [...allProviders],
    },
    meta: {
      windowDays,
      maxRangeDays: Math.max(
        windowDays,
        maxRemoteWindowDays,
        calendarData.summary.connected ? Math.max(7, cfg.calendar.historyDays || 180) : 0
      ),
      gapMinutes,
      cachedFiles: transcripts.length + remoteCachedFiles,
      scannedAt: new Date().toISOString(),
      calendar: calendarData.summary,
      ...(remoteStatuses.length > 0 ? { remotes: remoteStatuses } : {}),
    },
  };
}
