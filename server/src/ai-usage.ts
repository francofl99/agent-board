import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readAntigravityState } from "./antigravity.js";
import { readCodexState } from "./codex.js";
import { antigravityDirs, CONFIG_DIR, type AppConfig } from "./config.js";
import { readCodexIndex, scanLiveClaude } from "./live.js";
import { walkJsonl } from "./parser.js";
import { costUsd, loadPricing } from "./pricing.js";
import {
  clusterSpans,
  listLocalDays,
  localDayKey,
  parseLocalDayEnd,
  parseLocalDayStart,
  resolveSessionMeta,
  scanTranscripts,
  splitIntervalByLocalDay,
} from "./time.js";
import type { Provider } from "./types.js";

const run = promisify(execFile);

const AGY_CACHE_TTL_MS = 3 * 60_000;
const AGY_REFRESH_COOLDOWN_MS = 10_000;
const CODEX_CACHE_TTL_MS = 30_000;
const CLAUDE_STATUSLINE_FRESH_MS = 10 * 60_000;
const CLAUDE_OAUTH_CACHE_TTL_MS = 8 * 60_000;
const CLAUDE_OAUTH_REFRESH_COOLDOWN_MS = 60_000;
const CLAUDE_OAUTH_429_BACKOFF_MS = 15 * 60_000;
const CLAUDE_QUOTA_FILE = path.join(CONFIG_DIR, "claude-quota.json");

export type QuotaSource =
  | "agy_cli"
  | "codex_transcript"
  | "claude_statusline"
  | "claude_oauth"
  | "none";

export interface QuotaWindow {
  id: string;
  label: string;
  window: "5h" | "weekly" | "other";
  usedPct: number;
  remainingPct: number;
  resetsAt: string | null;
  windowMinutes?: number;
  expired?: boolean;
}

export interface QuotaGroup {
  id: string;
  name: string;
  description?: string;
  windows: QuotaWindow[];
}

export interface ProviderQuota {
  provider: "antigravity" | "claude" | "codex";
  available: boolean;
  source: QuotaSource;
  plan?: string;
  fetchedAt: string;
  stale?: boolean;
  error?: string;
  hint?: string;
  hostId?: string;
  hostName?: string;
  groups: QuotaGroup[];
}

export interface AiUsageTotals {
  sessions: number;
  messages: number;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  costUsd: number;
}

export interface AiUsageProviderRow extends AiUsageTotals {
  provider: Provider;
  liveSessions: number;
}

export interface AiUsageModelRow extends AiUsageTotals {
  provider: Provider;
  model: string;
}

export interface AiUsageHostRow extends AiUsageTotals {
  hostId: string;
  hostName: string;
  isLocal: boolean;
  online: boolean;
  liveSessions: number;
  error?: string;
}

export interface AiUsageDailyBucket {
  date: string;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  sessions: number;
}

export interface AiUsageSessionRow {
  id: string;
  provider: Provider;
  title: string;
  project: string;
  model: string;
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  messages: number;
  lastActivityMs: number;
  live: boolean;
  hostId?: string;
  hostName?: string;
}

export interface NodeAiUsagePayload {
  hostname: string;
  platform: string;
  range: { from: string; to: string; fromMs: number; toMs: number };
  quotas: ProviderQuota[];
  summary: AiUsageTotals;
  byProvider: AiUsageProviderRow[];
  byModel: AiUsageModelRow[];
  daily: AiUsageDailyBucket[];
  topSessions: AiUsageSessionRow[];
  liveSessions: number;
  scannedAt: string;
}

export interface FederatedAiUsageReport {
  range: { from: string; to: string; fromMs: number; toMs: number };
  quotas: ProviderQuota[];
  summary: AiUsageTotals;
  byProvider: AiUsageProviderRow[];
  byModel: AiUsageModelRow[];
  byHost: AiUsageHostRow[];
  daily: AiUsageDailyBucket[];
  topSessions: AiUsageSessionRow[];
  scannedAt: string;
}

export interface AiUsageQuery {
  from?: string;
  to?: string;
  refresh?: boolean;
  localOnly?: boolean;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
const clampPct = (v: number): number => Math.max(0, Math.min(100, round1(v)));

function normalizeResetIso(raw: unknown): string | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Unix seconds vs milliseconds
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        const ms = n < 1e12 ? n * 1000 : n;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d.toISOString() : null;
      }
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function emptyTotals(): AiUsageTotals {
  return {
    sessions: 0,
    messages: 0,
    durationMs: 0,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    costUsd: 0,
  };
}

function finalizeTotals<T extends AiUsageTotals>(t: T): T {
  t.tokensIn = Math.round(t.tokensIn);
  t.tokensOut = Math.round(t.tokensOut);
  t.cacheReadTokens = Math.round(t.cacheReadTokens);
  t.cacheWriteTokens = Math.round(t.cacheWriteTokens);
  t.totalTokens = t.tokensIn + t.tokensOut + t.cacheReadTokens + t.cacheWriteTokens;
  const inputDenom = t.tokensIn + t.cacheReadTokens + t.cacheWriteTokens;
  t.cacheHitRate = inputDenom > 0 ? round1((t.cacheReadTokens / inputDenom) * 100) : 0;
  t.costUsd = Math.round(t.costUsd * 10000) / 10000;
  t.messages = Math.round(t.messages);
  t.durationMs = Math.round(t.durationMs);
  return t;
}

function addTotals(dst: AiUsageTotals, src: AiUsageTotals): void {
  dst.sessions += src.sessions;
  dst.messages += src.messages;
  dst.durationMs += src.durationMs;
  dst.tokensIn += src.tokensIn;
  dst.tokensOut += src.tokensOut;
  dst.cacheReadTokens += src.cacheReadTokens;
  dst.cacheWriteTokens += src.cacheWriteTokens;
  dst.costUsd += src.costUsd;
}

// ---------------------------------------------------------------------------
// 1. Antigravity quota collector (`agy usage --json`)
// ---------------------------------------------------------------------------

export function parseAgyUsageOutput(raw: string, nowMs = Date.now()): ProviderQuota | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  const groups: QuotaGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const windows: QuotaWindow[] = [];
    for (const b of rawBuckets) {
      if (!b || typeof b !== "object") continue;
      const frac = Number(b.remaining_fraction);
      if (!Number.isFinite(frac)) continue;
      const resetsAt = normalizeResetIso(b.reset_time);
      const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
      const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
      const remainingPct = expired ? 100 : clampPct(frac * 100);
      const usedPct = clampPct(100 - remainingPct);
      const winRaw = String(b.window ?? "").toLowerCase();
      const windowKind: QuotaWindow["window"] =
        winRaw === "5h" ? "5h" : winRaw === "weekly" ? "weekly" : "other";
      const label =
        windowKind === "5h"
          ? "5 horas"
          : windowKind === "weekly"
            ? "Semanal"
            : String(b.name ?? b.id ?? "Límite");
      windows.push({
        id: String(b.id ?? `${g.name}-${windowKind}`),
        label,
        window: windowKind,
        usedPct,
        remainingPct,
        resetsAt,
        windowMinutes: windowKind === "5h" ? 300 : windowKind === "weekly" ? 10_080 : undefined,
        ...(expired ? { expired: true } : {}),
      });
    }
    if (windows.length === 0) continue;
    // Show 5h before weekly for consistent reading across providers
    windows.sort((a, b) => {
      const rank = (w: QuotaWindow["window"]) => (w === "5h" ? 0 : w === "weekly" ? 1 : 2);
      return rank(a.window) - rank(b.window);
    });
    const name = String(g.name ?? "Antigravity");
    groups.push({
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      name,
      ...(typeof g.description === "string" && g.description ? { description: g.description } : {}),
      windows,
    });
  }

  if (groups.length === 0) return null;
  return {
    provider: "antigravity",
    available: true,
    source: "agy_cli",
    fetchedAt: new Date(nowMs).toISOString(),
    groups,
  };
}

let agyCache: { at: number; quota: ProviderQuota } | null = null;
let agyInflight: Promise<ProviderQuota> | null = null;

async function resolveAgyBin(cfg: AppConfig): Promise<string | null> {
  const candidates = [
    cfg.dispatch.antigravityBin,
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/Applications/Gemini.app/Contents/Helpers/agy",
    "/Applications/Antigravity.app/Contents/Helpers/agy",
  ].filter((c): c is string => Boolean(c && c.trim() !== ""));

  for (const bin of candidates) {
    try {
      await fs.access(bin);
      return bin;
    } catch {
      /* continue */
    }
  }
  return "agy";
}

async function runAgyUsage(bin: string): Promise<string> {
  const opts = { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 };
  try {
    const { stdout } = await run(bin, ["usage", "--json"], opts);
    return stdout;
  } catch (e) {
    const msg = String((e as Error)?.message ?? "");
    // On Linux systemd user services (e.g. Pop!_OS node), agy checks the desktop keyring unless
    // SSH_TTY is set, whereas sessions authenticated over SSH store credentials in agy's file backend.
    if (process.platform === "linux" && !process.env.SSH_TTY && /sign in/i.test(msg)) {
      const { stdout } = await run(bin, ["usage", "--json"], {
        ...opts,
        env: { ...process.env, SSH_TTY: "/dev/pts/0" },
      });
      return stdout;
    }
    throw e;
  }
}

async function fetchAntigravityQuota(cfg: AppConfig, refresh: boolean): Promise<ProviderQuota> {
  const now = Date.now();
  if (agyCache) {
    const age = now - agyCache.at;
    if ((!refresh && age < AGY_CACHE_TTL_MS) || (refresh && age < AGY_REFRESH_COOLDOWN_MS)) {
      return agyCache.quota;
    }
  }
  if (agyInflight) return agyInflight;

  agyInflight = (async (): Promise<ProviderQuota> => {
    const bin = await resolveAgyBin(cfg);
    if (!bin) {
      return {
        provider: "antigravity",
        available: false,
        source: "none",
        fetchedAt: new Date().toISOString(),
        groups: [],
      };
    }
    try {
      const stdout = await runAgyUsage(bin);
      const parsed = parseAgyUsageOutput(stdout);
      if (parsed) {
        agyCache = { at: Date.now(), quota: parsed };
        return parsed;
      }
      if (agyCache?.quota.available) {
        return { ...agyCache.quota, stale: true, error: "No se pudo interpretar la salida de agy usage" };
      }
      return {
        provider: "antigravity",
        available: false,
        source: "none",
        fetchedAt: new Date().toISOString(),
        error: "agy usage no devolvió datos de cuota",
        groups: [],
      };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        const empty: ProviderQuota = {
          provider: "antigravity",
          available: false,
          source: "none",
          fetchedAt: new Date().toISOString(),
          groups: [],
        };
        agyCache = { at: Date.now(), quota: empty };
        return empty;
      }
      if (agyCache?.quota.available) {
        return { ...agyCache.quota, stale: true, error: `Error consultando agy: ${err.message}` };
      }
      return {
        provider: "antigravity",
        available: false,
        source: "none",
        fetchedAt: new Date().toISOString(),
        error: `No se pudo leer cuota de agy (${err.message})`,
        groups: [],
      };
    }
  })().finally(() => {
    agyInflight = null;
  });

  return agyInflight;
}

// ---------------------------------------------------------------------------
// 2. Codex quota collector (last `rate_limits` in local rollout transcripts)
// ---------------------------------------------------------------------------

function makeCodexWindow(
  id: string,
  fallbackKind: "5h" | "weekly",
  raw: any,
  nowMs: number
): QuotaWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const usedRaw = Number(raw.used_percent ?? raw.usedPercent);
  if (!Number.isFinite(usedRaw)) return null;
  const windowMinutes = Number(raw.window_minutes ?? raw.windowMinutes);
  const resetsAt = normalizeResetIso(raw.resets_at ?? raw.resetsAt);
  const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
  const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
  const usedPct = expired ? 0 : clampPct(usedRaw);
  const remainingPct = clampPct(100 - usedPct);

  let windowKind: QuotaWindow["window"] = fallbackKind;
  if (Number.isFinite(windowMinutes) && windowMinutes > 0) {
    if (windowMinutes <= 400) windowKind = "5h";
    else if (windowMinutes >= 7 * 24 * 60 - 60) windowKind = "weekly";
    else windowKind = "other";
  }
  const label =
    windowKind === "5h"
      ? "5 horas"
      : windowKind === "weekly"
        ? "Semanal"
        : Number.isFinite(windowMinutes) && windowMinutes > 0
          ? `${Math.round(windowMinutes / 60)} horas`
          : "Límite";

  return {
    id,
    label,
    window: windowKind,
    usedPct,
    remainingPct,
    resetsAt,
    ...(Number.isFinite(windowMinutes) && windowMinutes > 0 ? { windowMinutes } : {}),
    ...(expired ? { expired: true } : {}),
  };
}

export function parseCodexRateLimitsText(text: string, nowMs = Date.now()): ProviderQuota | null {
  let latestRl: any = null;
  let latestTs = "";

  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes("rate_limits")) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = obj?.payload?.rate_limits ?? obj?.rate_limits;
    if (rl && typeof rl === "object" && (rl.primary || rl.secondary)) {
      latestRl = rl;
      latestTs = typeof obj.timestamp === "string" ? obj.timestamp : "";
      break;
    }
  }

  if (!latestRl) return null;

  const windows: QuotaWindow[] = [];
  const primary = makeCodexWindow("codex-primary", "5h", latestRl.primary, nowMs);
  const secondary = makeCodexWindow("codex-secondary", "weekly", latestRl.secondary, nowMs);
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);
  if (windows.length === 0) return null;

  const plan = typeof latestRl.plan_type === "string" && latestRl.plan_type ? latestRl.plan_type : undefined;
  const fetchedAt = normalizeResetIso(latestTs) ?? new Date(nowMs).toISOString();

  return {
    provider: "codex",
    available: true,
    source: "codex_transcript",
    ...(plan ? { plan } : {}),
    fetchedAt,
    groups: [
      {
        id: "codex-plan",
        name: plan ? `Codex (${plan})` : "Codex",
        windows,
      },
    ],
  };
}

let codexCache: { at: number; quota: ProviderQuota } | null = null;

async function fetchCodexQuota(cfg: AppConfig, refresh: boolean): Promise<ProviderQuota> {
  const now = Date.now();
  if (!refresh && codexCache && now - codexCache.at < CODEX_CACHE_TTL_MS) {
    return codexCache.quota;
  }

  const files: string[] = [];
  await walkJsonl(cfg.codexDir, files);
  if (files.length === 0) {
    const empty: ProviderQuota = {
      provider: "codex",
      available: false,
      source: "none",
      fetchedAt: new Date(now).toISOString(),
      groups: [],
    };
    codexCache = { at: now, quota: empty };
    return empty;
  }

  const stats = await Promise.all(
    files.map(async (file) => {
      const st = await fs.stat(file).catch(() => null);
      return st ? { file, mtimeMs: st.mtimeMs, size: st.size } : null;
    })
  );
  const newest = stats
    .filter((x): x is { file: string; mtimeMs: number; size: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 15);

  for (const item of newest) {
    try {
      // Read up to the last 512 KB of the rollout — `token_count` events appear frequently near EOF.
      const fh = await fs.open(item.file, "r");
      try {
        const readLen = Math.min(item.size, 512 * 1024);
        const startPos = Math.max(0, item.size - readLen);
        const buf = Buffer.alloc(readLen);
        const { bytesRead } = await fh.read(buf, 0, readLen, startPos);
        const tail = buf.toString("utf8", 0, bytesRead);
        const parsed = parseCodexRateLimitsText(tail, now);
        if (parsed) {
          codexCache = { at: now, quota: parsed };
          return parsed;
        }
      } finally {
        await fh.close();
      }
    } catch {
      /* ignore unreadable rollout */
    }
  }

  const empty: ProviderQuota = {
    provider: "codex",
    available: false,
    source: "none",
    fetchedAt: new Date(now).toISOString(),
    hint: "Codex registra la cuota en sus sesiones al completar un turno.",
    groups: [],
  };
  codexCache = { at: now, quota: empty };
  return empty;
}

// ---------------------------------------------------------------------------
// 3. Claude quota collector (passive statusLine snapshot + OAuth fallback)
// ---------------------------------------------------------------------------

function makeClaudeWindow(
  id: string,
  label: string,
  windowKind: QuotaWindow["window"],
  raw: any,
  nowMs: number
): QuotaWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const pctRaw = Number(raw.used_percentage ?? raw.utilization ?? raw.usedPct);
  if (!Number.isFinite(pctRaw)) return null;
  const resetsAt = normalizeResetIso(raw.resets_at ?? raw.resetsAt);
  const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
  const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
  const usedPct = expired ? 0 : clampPct(pctRaw);
  const remainingPct = clampPct(100 - usedPct);
  return {
    id,
    label,
    window: windowKind,
    usedPct,
    remainingPct,
    resetsAt,
    windowMinutes: windowKind === "5h" ? 300 : windowKind === "weekly" ? 10_080 : undefined,
    ...(expired ? { expired: true } : {}),
  };
}

export function parseClaudeQuotaPayload(
  raw: unknown,
  source: "claude_statusline" | "claude_oauth",
  fetchedAtIso: string,
  nowMs = Date.now()
): ProviderQuota | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, any>;
  const root = obj.rate_limits && typeof obj.rate_limits === "object" ? obj.rate_limits : obj;

  const mainWindows: QuotaWindow[] = [];
  const fiveH = makeClaudeWindow("claude-5h", "5 horas", "5h", root.five_hour, nowMs);
  const sevenD = makeClaudeWindow("claude-7d", "Semanal", "weekly", root.seven_day, nowMs);
  if (fiveH) mainWindows.push(fiveH);
  if (sevenD) mainWindows.push(sevenD);

  const extraWindows: QuotaWindow[] = [];
  const opus = makeClaudeWindow("claude-7d-opus", "Opus (semanal)", "weekly", root.seven_day_opus, nowMs);
  const sonnet = makeClaudeWindow("claude-7d-sonnet", "Sonnet (semanal)", "weekly", root.seven_day_sonnet, nowMs);
  if (opus) extraWindows.push(opus);
  if (sonnet) extraWindows.push(sonnet);

  const groups: QuotaGroup[] = [];
  if (mainWindows.length > 0) {
    groups.push({ id: "claude-plan", name: "Claude", windows: mainWindows });
  }
  if (extraWindows.length > 0) {
    groups.push({ id: "claude-models", name: "Por modelo", windows: extraWindows });
  }
  if (groups.length === 0) return null;

  const updatedAt = normalizeResetIso(obj.updatedAt ?? obj.updated_at) ?? fetchedAtIso;

  return {
    provider: "claude",
    available: true,
    source,
    fetchedAt: updatedAt,
    groups,
  };
}

async function readClaudeStatusLineSnapshot(nowMs: number): Promise<{ quota: ProviderQuota; ageMs: number } | null> {
  try {
    const st = await fs.stat(CLAUDE_QUOTA_FILE);
    const raw = await fs.readFile(CLAUDE_QUOTA_FILE, "utf8");
    const parsedJson = JSON.parse(raw);
    const fallbackIso = new Date(st.mtimeMs).toISOString();
    const quota = parseClaudeQuotaPayload(parsedJson, "claude_statusline", fallbackIso, nowMs);
    if (!quota) return null;
    const tsMs = Date.parse(quota.fetchedAt);
    const ageMs = Number.isFinite(tsMs) ? Math.max(0, nowMs - tsMs) : Math.max(0, nowMs - st.mtimeMs);
    return { quota, ageMs };
  } catch {
    return null;
  }
}

async function readClaudeOAuthToken(): Promise<{ token: string; subscriptionType?: string } | null> {
  // 1. Credentials file (~/.claude/.credentials.json on Linux/macOS)
  const credFile = path.join(os.homedir(), ".claude", ".credentials.json");
  try {
    const raw = await fs.readFile(credFile, "utf8");
    const parsed = JSON.parse(raw);
    const oauth = parsed?.claudeAiOauth;
    if (typeof oauth?.accessToken === "string" && oauth.accessToken.trim() !== "") {
      if (!oauth.expiresAt || Number(oauth.expiresAt) > Date.now() + 60_000) {
        return {
          token: oauth.accessToken.trim(),
          subscriptionType: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : undefined,
        };
      }
    }
  } catch {
    /* fall through */
  }

  // 2. macOS Keychain ("Claude Code-credentials")
  if (process.platform === "darwin") {
    try {
      const { stdout } = await run(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeout: 3000 }
      );
      const raw = stdout.trim();
      if (raw !== "") {
        const parsed = JSON.parse(raw);
        const oauth = parsed?.claudeAiOauth;
        if (typeof oauth?.accessToken === "string" && oauth.accessToken.trim() !== "") {
          if (!oauth.expiresAt || Number(oauth.expiresAt) > Date.now() + 60_000) {
            return {
              token: oauth.accessToken.trim(),
              subscriptionType: typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : undefined,
            };
          }
        }
      }
    } catch {
      /* not in keychain or locked */
    }
  }
  return null;
}

let claudeOAuthCache: { at: number; quota: ProviderQuota } | null = null;
let claudeOAuthBackoffUntil = 0;
let claudeInflight: Promise<ProviderQuota> | null = null;

async function fetchClaudeQuota(refresh: boolean): Promise<ProviderQuota> {
  const now = Date.now();
  const snap = await readClaudeStatusLineSnapshot(now);

  // If the passive statusLine snapshot is fresh and the user didn't force refresh, use it with zero API calls.
  if (snap && !refresh && snap.ageMs < CLAUDE_STATUSLINE_FRESH_MS) {
    return snap.quota;
  }

  // If we have a valid OAuth cache within TTL (or within refresh cooldown / 429 backoff), reuse it.
  if (claudeOAuthCache) {
    const age = now - claudeOAuthCache.at;
    if (
      (!refresh && age < CLAUDE_OAUTH_CACHE_TTL_MS) ||
      (refresh && age < CLAUDE_OAUTH_REFRESH_COOLDOWN_MS)
    ) {
      // Pick whichever is fresher between statusLine snapshot and OAuth cache.
      if (snap && Date.parse(snap.quota.fetchedAt) > Date.parse(claudeOAuthCache.quota.fetchedAt)) {
        return snap.quota;
      }
      return claudeOAuthCache.quota;
    }
  }

  if (now < claudeOAuthBackoffUntil) {
    if (snap) return snap.quota;
    if (claudeOAuthCache) {
      return {
        ...claudeOAuthCache.quota,
        stale: true,
        error: "Anthropic limitó temporalmente la consulta de cuota (429); mostrando último dato.",
      };
    }
  }

  if (claudeInflight) return claudeInflight;

  claudeInflight = (async (): Promise<ProviderQuota> => {
    const creds = await readClaudeOAuthToken();
    if (!creds) {
      if (snap) return snap.quota;
      return {
        provider: "claude",
        available: false,
        source: "none",
        fetchedAt: new Date(now).toISOString(),
        hint: "Sin token OAuth local de Claude. Podés habilitar el script statusLine en ~/.claude/settings.json para capturar la cuota sin llamadas extra.",
        groups: [],
      };
    }

    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        method: "GET",
        headers: {
          authorization: `Bearer ${creds.token}`,
          "anthropic-beta": "oauth-2025-04-20",
          "user-agent": "claude-code/2.1.80",
          accept: "application/json",
        },
        signal: AbortSignal.timeout(6000),
      });

      if (res.status === 429) {
        const retryAfterSec = Number(res.headers.get("retry-after"));
        const backoffMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(30 * 60_000, Math.max(60_000, retryAfterSec * 1000))
            : CLAUDE_OAUTH_429_BACKOFF_MS;
        claudeOAuthBackoffUntil = Date.now() + backoffMs;
        if (snap) return snap.quota;
        if (claudeOAuthCache) {
          return {
            ...claudeOAuthCache.quota,
            stale: true,
            error: "Rate limit (429) en /api/oauth/usage; mostrando último dato.",
          };
        }
        return {
          provider: "claude",
          available: false,
          source: "none",
          fetchedAt: new Date().toISOString(),
          error: "Rate limit temporal (429) consultando cuota de Claude.",
          hint: "Usá el script statusLine de agent-board para capturar la cuota de Claude sin pegar a la API.",
          groups: [],
        };
      }

      if (!res.ok) {
        if (snap) return snap.quota;
        if (claudeOAuthCache) {
          return { ...claudeOAuthCache.quota, stale: true, error: `HTTP ${res.status} consultando cuota de Claude` };
        }
        return {
          provider: "claude",
          available: false,
          source: "none",
          fetchedAt: new Date().toISOString(),
          error: `No se pudo leer cuota de Claude (HTTP ${res.status})`,
          groups: [],
        };
      }

      const body = await res.json();
      const parsed = parseClaudeQuotaPayload(body, "claude_oauth", new Date().toISOString());
      if (parsed) {
        if (creds.subscriptionType) parsed.plan = creds.subscriptionType;
        claudeOAuthCache = { at: Date.now(), quota: parsed };
        return parsed;
      }
      if (snap) return snap.quota;
      return {
        provider: "claude",
        available: false,
        source: "none",
        fetchedAt: new Date().toISOString(),
        error: "Respuesta inesperada de /api/oauth/usage",
        groups: [],
      };
    } catch (e) {
      if (snap) return snap.quota;
      if (claudeOAuthCache) {
        return { ...claudeOAuthCache.quota, stale: true, error: `Sin conexión con Anthropic: ${(e as Error).message}` };
      }
      return {
        provider: "claude",
        available: false,
        source: "none",
        fetchedAt: new Date().toISOString(),
        error: `No se pudo consultar cuota de Claude: ${(e as Error).message}`,
        groups: [],
      };
    }
  })().finally(() => {
    claudeInflight = null;
  });

  return claudeInflight;
}

// ---------------------------------------------------------------------------
// 4. Local Node AI Usage Aggregation
// ---------------------------------------------------------------------------

function resolveRange(query: { from?: string; to?: string }, nowMs = Date.now()): {
  from: string;
  to: string;
  fromMs: number;
  toMs: number;
} {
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
  return {
    from: localDayKey(fromMs),
    to: localDayKey(toMs),
    fromMs,
    toMs,
  };
}

export async function collectLocalAiUsage(
  cfg: AppConfig,
  query: AiUsageQuery = {}
): Promise<NodeAiUsagePayload> {
  const nowMs = Date.now();
  const range = resolveRange(query, nowMs);
  const gapMs = Math.max(1, cfg.timeGapMinutes || 15) * 60_000;
  const refresh = query.refresh === true;

  const [transcripts, liveClaude, codexIndex, codexState, agyState, pricing, agyQuota, codexQuota, claudeQuota] =
    await Promise.all([
      scanTranscripts(cfg),
      scanLiveClaude(cfg),
      readCodexIndex(cfg),
      readCodexState(),
      readAntigravityState(antigravityDirs(cfg)),
      loadPricing(),
      fetchAntigravityQuota(cfg, refresh),
      fetchCodexQuota(cfg, refresh),
      fetchClaudeQuota(refresh),
    ]);

  const summary = emptyTotals();
  const byProviderMap = new Map<Provider, AiUsageProviderRow>();
  const byModelMap = new Map<string, AiUsageModelRow>();
  const dayKeys = listLocalDays(range.fromMs, range.toMs);
  const dailyMap = new Map<string, AiUsageDailyBucket & { sessionIds: Set<string> }>();
  for (const dk of dayKeys) {
    dailyMap.set(dk, {
      date: dk,
      durationMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      sessions: 0,
      sessionIds: new Set(),
    });
  }

  const sessions: AiUsageSessionRow[] = [];
  let totalLiveSessions = 0;

  for (const t of transcripts) {
    const meta = resolveSessionMeta(t, liveClaude, codexIndex, codexState, agyState);
    if (meta.skip) continue;

    const blocks = clusterSpans(t.spans, gapMs, nowMs);
    if (blocks.length === 0) continue;

    if (meta.liveWorking) {
      const last = blocks[blocks.length - 1];
      if (nowMs - last[1] <= gapMs && nowMs > last[1]) {
        last[1] = nowMs;
      }
    }

    const totalSessionDurationMs = blocks.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    const totalSessionCost = costUsd(t, pricing);

    let overlapDurationMs = 0;
    let lastActivityMs = 0;
    const dayFractions: { date: string; frac: number; durMs: number }[] = [];

    for (const [origStart, origEnd] of blocks) {
      if (origEnd <= range.fromMs || origStart >= range.toMs) continue;
      const startMs = Math.max(origStart, range.fromMs);
      const endMs = Math.min(origEnd, range.toMs);
      if (endMs <= startMs) continue;

      const dur = endMs - startMs;
      overlapDurationMs += dur;
      if (endMs > lastActivityMs) lastActivityMs = endMs;

      const parts = splitIntervalByLocalDay(startMs, endMs);
      for (const part of parts) {
        const partDur = part.endMs - part.startMs;
        const frac = totalSessionDurationMs > 0 ? partDur / totalSessionDurationMs : 0;
        dayFractions.push({ date: part.date, frac, durMs: partDur });
      }
    }

    if (overlapDurationMs <= 0) continue;

    const ratio = totalSessionDurationMs > 0 ? Math.min(1, overlapDurationMs / totalSessionDurationMs) : 1;
    const sTokensIn = t.tokensIn * ratio;
    const sTokensOut = t.tokensOut * ratio;
    const sCacheRead = t.cacheReadTokens * ratio;
    const sCacheWrite = t.cacheWriteTokens * ratio;
    const sCost = totalSessionCost * ratio;
    const sMsgs = Math.max(1, Math.round(t.messageCount * ratio));

    const itemTotals: AiUsageTotals = {
      sessions: 1,
      messages: sMsgs,
      durationMs: overlapDurationMs,
      tokensIn: sTokensIn,
      tokensOut: sTokensOut,
      cacheReadTokens: sCacheRead,
      cacheWriteTokens: sCacheWrite,
      totalTokens: 0,
      cacheHitRate: 0,
      costUsd: sCost,
    };

    addTotals(summary, itemTotals);
    if (meta.liveWorking) totalLiveSessions++;

    let provRow = byProviderMap.get(t.provider);
    if (!provRow) {
      provRow = { ...emptyTotals(), provider: t.provider, liveSessions: 0 };
      byProviderMap.set(t.provider, provRow);
    }
    addTotals(provRow, itemTotals);
    if (meta.liveWorking) provRow.liveSessions++;

    const modelName = t.model?.trim() || "Desconocido";
    const modelKey = `${t.provider}::${modelName}`;
    let modelRow = byModelMap.get(modelKey);
    if (!modelRow) {
      modelRow = { ...emptyTotals(), provider: t.provider, model: modelName };
      byModelMap.set(modelKey, modelRow);
    }
    addTotals(modelRow, itemTotals);

    for (const df of dayFractions) {
      const bucket = dailyMap.get(df.date);
      if (!bucket) continue;
      bucket.durationMs += df.durMs;
      bucket.tokensIn += t.tokensIn * df.frac;
      bucket.tokensOut += t.tokensOut * df.frac;
      bucket.cacheReadTokens += t.cacheReadTokens * df.frac;
      bucket.cacheWriteTokens += t.cacheWriteTokens * df.frac;
      bucket.costUsd += totalSessionCost * df.frac;
      bucket.sessionIds.add(t.id);
    }

    const rIn = Math.round(sTokensIn);
    const rOut = Math.round(sTokensOut);
    const rCr = Math.round(sCacheRead);
    const rCw = Math.round(sCacheWrite);
    sessions.push({
      id: t.id,
      provider: t.provider,
      title: meta.title,
      project: meta.project,
      model: modelName,
      durationMs: Math.round(overlapDurationMs),
      tokensIn: rIn,
      tokensOut: rOut,
      cacheReadTokens: rCr,
      cacheWriteTokens: rCw,
      totalTokens: rIn + rOut + rCr + rCw,
      costUsd: Math.round(sCost * 10000) / 10000,
      messages: sMsgs,
      lastActivityMs,
      live: meta.liveWorking,
    });
  }

  finalizeTotals(summary);
  const byProvider = [...byProviderMap.values()]
    .map(finalizeTotals)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);
  const byModel = [...byModelMap.values()]
    .map(finalizeTotals)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);
  const daily: AiUsageDailyBucket[] = dayKeys.map((dk) => {
    const b = dailyMap.get(dk)!;
    const tIn = Math.round(b.tokensIn);
    const tOut = Math.round(b.tokensOut);
    const tCr = Math.round(b.cacheReadTokens);
    const tCw = Math.round(b.cacheWriteTokens);
    return {
      date: dk,
      durationMs: Math.round(b.durationMs),
      tokensIn: tIn,
      tokensOut: tOut,
      cacheReadTokens: tCr,
      cacheWriteTokens: tCw,
      totalTokens: tIn + tOut + tCr + tCw,
      costUsd: Math.round(b.costUsd * 10000) / 10000,
      sessions: b.sessionIds.size,
    };
  });
  sessions.sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);

  const hostname = os.hostname();
  const quotas = [antigravityQuotaWithHost(agyQuota, hostname), claudeQuotaWithHost(claudeQuota, hostname), codexQuotaWithHost(codexQuota, hostname)];

  return {
    hostname,
    platform: process.platform,
    range,
    quotas,
    summary,
    byProvider,
    byModel,
    daily,
    topSessions: sessions.slice(0, 15),
    liveSessions: totalLiveSessions,
    scannedAt: new Date().toISOString(),
  };
}

function antigravityQuotaWithHost(q: ProviderQuota, hostname: string): ProviderQuota {
  return { ...q, hostId: "local", hostName: hostname };
}
function claudeQuotaWithHost(q: ProviderQuota, hostname: string): ProviderQuota {
  return { ...q, hostId: "local", hostName: hostname };
}
function codexQuotaWithHost(q: ProviderQuota, hostname: string): ProviderQuota {
  return { ...q, hostId: "local", hostName: hostname };
}

// ---------------------------------------------------------------------------
// 5. Federated Hub Merge (Local + Remote Nodes)
// ---------------------------------------------------------------------------

export interface RemoteNodeAiUsageChunk {
  id: string;
  name: string;
  online: boolean;
  error?: string;
  payload?: NodeAiUsagePayload;
}

function quotaPriority(q: ProviderQuota): number {
  let score = 0;
  if (q.available) score += 100;
  if (!q.stale) score += 20;
  if (q.source === "claude_statusline" || q.source === "agy_cli" || q.source === "codex_transcript") score += 5;
  if (q.error) score -= 2;
  return score;
}

function pickBestQuota(candidates: ProviderQuota[]): ProviderQuota | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const diff = quotaPriority(b) - quotaPriority(a);
    if (diff !== 0) return diff;
    const ta = Date.parse(a.fetchedAt) || 0;
    const tb = Date.parse(b.fetchedAt) || 0;
    return tb - ta;
  });
  return sorted[0];
}

export function mergeAiUsagePayloads(
  local: NodeAiUsagePayload,
  remotes: RemoteNodeAiUsageChunk[],
  encodeId: (remoteId: string, rawId: string) => string
): FederatedAiUsageReport {
  const summary = emptyTotals();
  addTotals(summary, local.summary);

  const byProviderMap = new Map<Provider, AiUsageProviderRow>();
  for (const row of local.byProvider) {
    byProviderMap.set(row.provider, { ...row });
  }

  const byModelMap = new Map<string, AiUsageModelRow>();
  for (const row of local.byModel) {
    byModelMap.set(`${row.provider}::${row.model}`, { ...row });
  }

  const dailyMap = new Map<string, AiUsageDailyBucket>();
  for (const d of local.daily) {
    dailyMap.set(d.date, { ...d });
  }

  const byHost: AiUsageHostRow[] = [
    finalizeTotals({
      ...local.summary,
      hostId: "local",
      hostName: local.hostname,
      isLocal: true,
      online: true,
      liveSessions: local.liveSessions,
    }),
  ];

  const allSessions: AiUsageSessionRow[] = local.topSessions.map((s) => ({
    ...s,
    hostId: "local",
    hostName: local.hostname,
  }));

  const quotasByProvider = new Map<ProviderQuota["provider"], ProviderQuota[]>();
  const pushQuota = (q: ProviderQuota) => {
    const list = quotasByProvider.get(q.provider) ?? [];
    list.push(q);
    quotasByProvider.set(q.provider, list);
  };
  for (const q of local.quotas) pushQuota(q);

  for (const r of remotes) {
    if (!r.online || !r.payload) {
      byHost.push({
        ...emptyTotals(),
        hostId: r.id,
        hostName: r.name,
        isLocal: false,
        online: false,
        liveSessions: 0,
        ...(r.error ? { error: r.error } : {}),
      });
      continue;
    }

    const p = r.payload;
    addTotals(summary, p.summary);
    byHost.push(
      finalizeTotals({
        ...p.summary,
        hostId: r.id,
        hostName: r.name,
        isLocal: false,
        online: true,
        liveSessions: p.liveSessions,
      })
    );

    for (const row of p.byProvider) {
      const existing = byProviderMap.get(row.provider);
      if (existing) {
        addTotals(existing, row);
        existing.liveSessions += row.liveSessions;
      } else {
        byProviderMap.set(row.provider, { ...row });
      }
    }

    for (const row of p.byModel) {
      const key = `${row.provider}::${row.model}`;
      const existing = byModelMap.get(key);
      if (existing) {
        addTotals(existing, row);
      } else {
        byModelMap.set(key, { ...row });
      }
    }

    for (const d of p.daily) {
      const existing = dailyMap.get(d.date);
      if (existing) {
        existing.durationMs += d.durationMs;
        existing.tokensIn += d.tokensIn;
        existing.tokensOut += d.tokensOut;
        existing.cacheReadTokens += d.cacheReadTokens;
        existing.cacheWriteTokens += d.cacheWriteTokens;
        existing.totalTokens += d.totalTokens;
        existing.costUsd = Math.round((existing.costUsd + d.costUsd) * 10000) / 10000;
        existing.sessions += d.sessions;
      } else {
        dailyMap.set(d.date, { ...d });
      }
    }

    for (const s of p.topSessions) {
      allSessions.push({
        ...s,
        id: encodeId(r.id, s.id),
        hostId: r.id,
        hostName: r.name,
      });
    }

    for (const q of p.quotas) {
      pushQuota({ ...q, hostId: r.id, hostName: r.name });
    }
  }

  finalizeTotals(summary);
  const byProvider = [...byProviderMap.values()]
    .map(finalizeTotals)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);
  const byModel = [...byModelMap.values()]
    .map(finalizeTotals)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);
  const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  allSessions.sort((a, b) => b.totalTokens - a.totalTokens || b.durationMs - a.durationMs);

  const providersWithUsage = new Set<Provider>(byProvider.map((p) => p.provider));
  const quotaOrder: ProviderQuota["provider"][] = ["antigravity", "claude", "codex"];
  const quotas: ProviderQuota[] = [];
  for (const prov of quotaOrder) {
    const best = pickBestQuota(quotasByProvider.get(prov) ?? []);
    if (!best) continue;
    // Include if quota is available, has an actionable error, or this provider has sessions/usage.
    if (best.available || providersWithUsage.has(prov) || best.error) {
      quotas.push(best);
    }
  }

  return {
    range: local.range,
    quotas,
    summary,
    byProvider,
    byModel,
    byHost,
    daily,
    topSessions: allSessions.slice(0, 15),
    scannedAt: new Date().toISOString(),
  };
}
