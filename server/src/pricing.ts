import { promises as fs } from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "./config.js";
import type { Provider, SessionContextMetrics } from "./types.js";

// USD per 1M tokens. Cache reads/writes are billed apart from fresh input, so a
// session's cost is meaningless without them: agent transcripts are mostly cache.
export interface Rate {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// Longest matching prefix wins (case-insensitive), so "claude-opus-4-8" beats "claude-opus".
const BUILT_IN: Record<string, Rate> = {
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-4": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // Antigravity display names for 3rd-party Claude models
  "claude opus 5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude opus 4": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude sonnet 5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude sonnet 4": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  // OpenAI rates are the coarse ones: override them in ~/.agent-board/pricing.json
  // if your plan differs.
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "o4": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  "o3": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  // Reference API-equivalent rates for Gemini / Antigravity models (overridable in ~/.agent-board/pricing.json).
  "gemini-3": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini neon": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini carbon": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gemini helium": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini hydrogen": { input: 0.15, output: 1.2, cacheRead: 0.015, cacheWrite: 0 },
  "orchestrator (neon)": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "orchestrator (carbon)": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
};

let overrides: Record<string, Rate> | null = null;

export async function loadPricing(): Promise<Record<string, Rate>> {
  if (overrides !== null) return { ...BUILT_IN, ...overrides };
  const raw = await fs.readFile(path.join(CONFIG_DIR, "pricing.json"), "utf8").catch(() => "");
  try {
    overrides = raw === "" ? {} : (JSON.parse(raw) as Record<string, Rate>);
  } catch {
    overrides = {};
  }
  return { ...BUILT_IN, ...overrides };
}

export function rateFor(model: string, table: Record<string, Rate>): Rate | null {
  const norm = model.trim().toLowerCase();
  if (norm === "") return null;
  let best: Rate | null = null;
  let bestLen = 0;
  for (const [prefix, rate] of Object.entries(table)) {
    const p = prefix.toLowerCase();
    if (norm.startsWith(p) && p.length > bestLen) {
      best = rate;
      bestLen = p.length;
    }
  }
  return best;
}

export interface Usage {
  model: string;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

// Returns 0 for unknown models rather than guessing: an invented number in a cost
// view is worse than a visible zero.
export function costUsd(u: Usage, table: Record<string, Rate>): number {
  const r = rateFor(u.model, table);
  if (r === null) return 0;
  return (
    (u.tokensIn * r.input +
      u.tokensOut * r.output +
      u.cacheReadTokens * r.cacheRead +
      u.cacheWriteTokens * r.cacheWrite) /
    1_000_000
  );
}

function isClaude1MModel(m: string): boolean {
  // Claude Opus/Sonnet 4.6+ and 5+ (plus Fable 5+) ship natively with a 1M context window
  // in Claude Code without appending "[1m]" to message.model in transcripts.
  return (
    /^claude[- ](?:opus|sonnet)[- ](?:4[-.](?:[6-9]|\d{2,})|[5-9]\b|[5-9][-.]|\d{2,}\b)/.test(m) ||
    /^claude[- ]fable[- ](?:[5-9]|\d{2,})\b/.test(m)
  );
}

export function contextWindowFor(
  model: string,
  provider: Provider,
  reportedWindow?: number | null,
  usedTokens = 0
): { windowTokens: number | null; windowSource: "transcript" | "model" | "unknown" } {
  if (typeof reportedWindow === "number" && Number.isFinite(reportedWindow) && reportedWindow > 0) {
    return { windowTokens: Math.round(reportedWindow), windowSource: "transcript" };
  }
  const m = model.trim().toLowerCase();
  if (m !== "" && m !== "<synthetic>") {
    if (/\[1m\]|\b1m\b/.test(m)) return { windowTokens: 1_000_000, windowSource: "model" };
    if (/\[200k\]|\b200k\b/.test(m)) {
      return { windowTokens: usedTokens > 200_000 ? 1_000_000 : 200_000, windowSource: "model" };
    }
    if (m.startsWith("gemini") || m.startsWith("orchestrator (")) {
      return { windowTokens: 1_000_000, windowSource: "model" };
    }
    if (m.startsWith("claude")) {
      if (isClaude1MModel(m) || usedTokens > 200_000) {
        return { windowTokens: 1_000_000, windowSource: "model" };
      }
      return { windowTokens: 200_000, windowSource: "model" };
    }
    if (m.startsWith("gpt-5") || m.includes("codex")) {
      return { windowTokens: usedTokens > 272_000 ? 400_000 : 272_000, windowSource: "model" };
    }
    if (m.startsWith("gpt-4.1")) return { windowTokens: 1_000_000, windowSource: "model" };
    if (m.startsWith("gpt-4o")) return { windowTokens: 128_000, windowSource: "model" };
    if (m.startsWith("o3") || m.startsWith("o4")) return { windowTokens: 200_000, windowSource: "model" };
  }
  if (provider === "antigravity") return { windowTokens: 1_000_000, windowSource: "model" };
  if (provider === "claude") {
    return { windowTokens: usedTokens > 200_000 ? 1_000_000 : 200_000, windowSource: "model" };
  }
  if (provider === "codex") {
    return { windowTokens: usedTokens > 272_000 ? 400_000 : 272_000, windowSource: "model" };
  }
  return { windowTokens: null, windowSource: "unknown" };
}

export interface ContextAccumulator {
  usedTokens: number;
  peakUsedTokens: number;
  reportedWindow: number | null;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastCacheWriteTokens: number;
  lastOutputTokens: number;
  lastTurnAt: string;
  turnCount: number;
  compactions: number;
  lastCompactedAt: string;
  compactedAfterLastTurn: boolean;
  preCompactTokens?: number;
  _lastClaudeMsgId: string;
  _lastCompactWasBoundary: boolean;
  _lastCodexUsageSig: string;
}

export function createContextAccumulator(): ContextAccumulator {
  return {
    usedTokens: 0,
    peakUsedTokens: 0,
    reportedWindow: null,
    lastInputTokens: 0,
    lastCacheReadTokens: 0,
    lastCacheWriteTokens: 0,
    lastOutputTokens: 0,
    lastTurnAt: "",
    turnCount: 0,
    compactions: 0,
    lastCompactedAt: "",
    compactedAfterLastTurn: false,
    _lastClaudeMsgId: "",
    _lastCompactWasBoundary: false,
    _lastCodexUsageSig: "",
  };
}

export function recordTranscriptContext(acc: ContextAccumulator, provider: Provider, o: any): void {
  if (!o || typeof o !== "object") return;
  if (provider === "claude") {
    if (o.type === "api-request") {
      if (o.querySource !== "subagent" && Array.isArray(o.params?.betas)) {
        if (o.params.betas.some((b: unknown) => typeof b === "string" && /^context-1m/i.test(b))) {
          acc.reportedWindow = Math.max(acc.reportedWindow ?? 0, 1_000_000);
        }
      }
      return;
    }
    if (o.type === "assistant") {
      acc._lastCompactWasBoundary = false;
      const m = typeof o.message?.model === "string" ? o.message.model : "";
      const u = o.message?.usage;
      if (u && typeof u === "object" && m !== "<synthetic>") {
        const inTok = Number(u.input_tokens ?? 0) || 0;
        const crTok = Number(u.cache_read_input_tokens ?? 0) || 0;
        const cwTok = Number(u.cache_creation_input_tokens ?? 0) || 0;
        const outTok = Number(u.output_tokens ?? 0) || 0;
        const used = inTok + crTok + cwTok;
        if (used > 0) {
          const msgId = typeof o.message?.id === "string" ? o.message.id : "";
          if (!msgId || msgId !== acc._lastClaudeMsgId) {
            acc.turnCount++;
            if (msgId) acc._lastClaudeMsgId = msgId;
          }
          acc.usedTokens = used;
          if (used > acc.peakUsedTokens) acc.peakUsedTokens = used;
          acc.lastInputTokens = inTok;
          acc.lastCacheReadTokens = crTok;
          acc.lastCacheWriteTokens = cwTok;
          acc.lastOutputTokens = outTok;
          if (typeof o.timestamp === "string" && o.timestamp !== "") acc.lastTurnAt = o.timestamp;
          acc.compactedAfterLastTurn = false;
        }
      }
    } else if (o.type === "system" && o.subtype === "compact_boundary") {
      acc.compactions++;
      if (typeof o.timestamp === "string" && o.timestamp !== "") acc.lastCompactedAt = o.timestamp;
      acc.compactedAfterLastTurn = true;
      acc._lastCompactWasBoundary = true;
      const metaWin =
        Number(
          o.compactMetadata?.contextWindow ??
            o.compactMetadata?.maxTokens ??
            o.compactMetadata?.windowTokens ??
            0
        ) || 0;
      if (metaWin > 0) acc.reportedWindow = metaWin;
      const pre = Number(o.compactMetadata?.preTokens ?? 0) || 0;
      if (pre > acc.peakUsedTokens) acc.peakUsedTokens = pre;
      if (pre > 0) acc.preCompactTokens = pre;
      else if (acc.usedTokens > 0) acc.preCompactTokens = acc.usedTokens;
    } else if (o.type === "user" && o.isCompactSummary === true) {
      if (!acc._lastCompactWasBoundary) {
        acc.compactions++;
        if (typeof o.timestamp === "string" && o.timestamp !== "") acc.lastCompactedAt = o.timestamp;
        acc.compactedAfterLastTurn = true;
        if (acc.usedTokens > 0) acc.preCompactTokens = acc.usedTokens;
      }
      acc._lastCompactWasBoundary = false;
    }
    return;
  }

  if (provider === "antigravity") {
    if (o.type === "PLANNER_RESPONSE") {
      const inTok = Number(o.input_tokens ?? 0) || 0;
      const crTok = Number(o.cache_read_tokens ?? 0) || 0;
      const outTok = Number(o.output_tokens ?? 0) || 0;
      const used = inTok + crTok;
      if (used > 0) {
        acc.turnCount++;
        acc.usedTokens = used;
        if (used > acc.peakUsedTokens) acc.peakUsedTokens = used;
        acc.lastInputTokens = inTok;
        acc.lastCacheReadTokens = crTok;
        acc.lastCacheWriteTokens = 0;
        acc.lastOutputTokens = outTok;
        if (typeof o.created_at === "string" && o.created_at !== "") acc.lastTurnAt = o.created_at;
        acc.compactedAfterLastTurn = false;
      }
    } else if (o.type === "CHECKPOINT") {
      acc.compactions++;
      if (typeof o.created_at === "string" && o.created_at !== "") acc.lastCompactedAt = o.created_at;
      acc.compactedAfterLastTurn = true;
      const cpCtx = (Number(o.input_tokens ?? 0) || 0) + (Number(o.cache_read_tokens ?? 0) || 0);
      if (cpCtx > acc.peakUsedTokens) acc.peakUsedTokens = cpCtx;
      if (cpCtx > 0) acc.preCompactTokens = cpCtx;
      else if (acc.usedTokens > 0) acc.preCompactTokens = acc.usedTokens;
    }
    return;
  }

  // Codex / OpenAI-compatible rollouts
  const p = o.payload ?? {};
  const mw = Number(p.info?.model_context_window ?? p.model_context_window ?? 0) || 0;
  if (mw > 0) acc.reportedWindow = mw;
  const ltu = p.info?.last_token_usage ?? p.last_token_usage;
  if (ltu && typeof ltu === "object") {
    const rawIn = Number(ltu.input_tokens ?? 0) || 0;
    const crTok = Number(ltu.cached_input_tokens ?? 0) || 0;
    const cwTok = Number(ltu.cache_write_input_tokens ?? 0) || 0;
    const outTok = Number(ltu.output_tokens ?? 0) || 0;
    // OpenAI/Codex reports cached_input_tokens as a subset of input_tokens.
    const freshIn = crTok <= rawIn ? rawIn - crTok : rawIn;
    const used = crTok <= rawIn ? rawIn + cwTok : rawIn + crTok + cwTok;
    if (used > 0) {
      const sig = `${o.timestamp ?? ""}|${used}|${outTok}|${crTok}`;
      if (sig !== acc._lastCodexUsageSig) {
        acc.turnCount++;
        acc._lastCodexUsageSig = sig;
      }
      acc.usedTokens = used;
      if (used > acc.peakUsedTokens) acc.peakUsedTokens = used;
      acc.lastInputTokens = freshIn;
      acc.lastCacheReadTokens = crTok;
      acc.lastCacheWriteTokens = cwTok;
      acc.lastOutputTokens = outTok;
      if (typeof o.timestamp === "string" && o.timestamp !== "") acc.lastTurnAt = o.timestamp;
      acc.compactedAfterLastTurn = false;
    }
  }
  if (p.type === "context_compacted" || o.type === "compacted") {
    acc.compactions++;
    if (typeof o.timestamp === "string" && o.timestamp !== "") acc.lastCompactedAt = o.timestamp;
    acc.compactedAfterLastTurn = true;
    if (acc.usedTokens > 0) acc.preCompactTokens = acc.usedTokens;
  }
}

export function buildContextMetrics(
  acc: ContextAccumulator,
  model: string,
  provider: Provider
): SessionContextMetrics {
  const { windowTokens, windowSource } = contextWindowFor(
    model,
    provider,
    acc.reportedWindow,
    Math.max(acc.usedTokens, acc.peakUsedTokens)
  );
  const usedPct =
    windowTokens !== null && windowTokens > 0
      ? Math.min(100, Math.round((acc.usedTokens / windowTokens) * 1000) / 10)
      : null;
  const remainingTokens =
    windowTokens !== null && windowTokens > 0 ? Math.max(0, windowTokens - acc.usedTokens) : null;

  return {
    usedTokens: acc.usedTokens,
    windowTokens,
    usedPct,
    remainingTokens,
    windowSource,
    lastInputTokens: acc.lastInputTokens,
    lastCacheReadTokens: acc.lastCacheReadTokens,
    lastCacheWriteTokens: acc.lastCacheWriteTokens,
    lastOutputTokens: acc.lastOutputTokens,
    lastTurnAt: acc.lastTurnAt,
    turnCount: acc.turnCount,
    compactions: acc.compactions,
    lastCompactedAt: acc.lastCompactedAt,
    compactedAfterLastTurn: acc.compactedAfterLastTurn,
    ...(acc.preCompactTokens && acc.preCompactTokens > 0 ? { preCompactTokens: acc.preCompactTokens } : {}),
  };
}
