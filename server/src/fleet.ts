import { promises as fs } from "node:fs";
import path from "node:path";
import { parseAntigravitySession, parseCodexSession, parseSession, walkJsonl } from "./parser.js";
import { readCodexIndex, scanLiveClaude, type LiveProcess } from "./live.js";
import { readCodexState, type CodexState } from "./codex.js";
import {
  deriveAntigravityStatus,
  primaryWorkspace,
  readAntigravityState,
  readGitBranch,
  type AntigravityState,
} from "./antigravity.js";
import { readAllDispatchHistory, resolveDispatchMetadata, type DispatchRecord } from "./dispatch.js";
import { costUsd, loadPricing } from "./pricing.js";
import { loadUserData, userDataFor } from "./store.js";
import { antigravityDirs, type AppConfig, type ManagedProcessId } from "./config.js";
import {
  inferInboxProcessFromName,
  loadInboxSessionIndex,
  type InboxSessionIndex,
} from "./mentions.js";
import type { Client, FleetSession, RawSession } from "./types.js";

interface CacheEntry {
  mtimeMs: number;
  session: RawSession;
}

// Transcripts are append-only, so a file whose mtime hasn't moved cannot have
// changed: re-parsing it on every 5s refresh would read hundreds of MB for nothing.
const cache = new Map<string, CacheEntry>();

export function clearSessionParseCache(filePath?: string): void {
  if (filePath) cache.delete(filePath);
  else cache.clear();
}

interface Candidate {
  filePath: string;
  slug: string;
  provider: "claude" | "codex" | "antigravity";
  mtimeMs: number;
}

async function claudeCandidates(cfg: AppConfig): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const slugs = await fs.readdir(cfg.claudeProjectsDir).catch(() => [] as string[]);
  for (const slug of slugs) {
    const dir = path.join(cfg.claudeProjectsDir, slug);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const full = path.join(dir, e.name);
      const st = await fs.stat(full).catch(() => null);
      if (st) out.push({ filePath: full, slug, provider: "claude", mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

async function codexCandidates(cfg: AppConfig): Promise<Candidate[]> {
  const files: string[] = [];
  await walkJsonl(cfg.codexDir, files);
  const out: Candidate[] = [];
  for (const f of files) {
    const st = await fs.stat(f).catch(() => null);
    if (st) out.push({ filePath: f, slug: "codex", provider: "codex", mtimeMs: st.mtimeMs });
  }
  return out;
}

async function antigravityCandidates(cfg: AppConfig): Promise<{ candidates: Candidate[]; perDir: { path: string; found: number }[] }> {
  const dirs = antigravityDirs(cfg);
  const bySlug = new Map<string, Candidate>();
  const perDir: { path: string; found: number }[] = [];

  for (const root of dirs) {
    const brainDir = path.join(root, "brain");
    const entries = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => []);
    let found = 0;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const filePath = path.join(brainDir, e.name, ".system_generated", "logs", "transcript.jsonl");
      const st = await fs.stat(filePath).catch(() => null);
      if (st && st.isFile()) {
        found++;
        const prev = bySlug.get(e.name);
        if (!prev || st.mtimeMs >= prev.mtimeMs) {
          bySlug.set(e.name, { filePath, slug: e.name, provider: "antigravity", mtimeMs: st.mtimeMs });
        }
      }
    }
    if (found > 0 || root === cfg.antigravityDir) {
      perDir.push({ path: root, found });
    }
  }
  return { candidates: [...bySlug.values()], perDir };
}

async function parseCached(c: Candidate): Promise<RawSession | null> {
  const hit = cache.get(c.filePath);
  if (hit && hit.mtimeMs === c.mtimeMs) return hit.session;
  const s =
    c.provider === "claude"
      ? await parseSession(c.filePath, c.slug)
      : c.provider === "codex"
        ? await parseCodexSession(c.filePath)
        : await parseAntigravitySession(c.filePath);
  if (s === null) return null;
  cache.set(c.filePath, { mtimeMs: c.mtimeMs, session: s });
  return s;
}

export const DEFAULT_HISTORY_DAYS = 30;
export const MAX_HISTORY_DAYS = 90;

export interface ScanFleetOptions {
  /** Override cfg.fleetWindowHours (e.g. 30 * 24 for historical sessions). */
  windowHours?: number;
  /**
   * When true, sessions whose transcript mtime is older than cfg.fleetWindowHours
   * (and without a verified live Claude PID) are forced to liveStatus "ended".
   * This prevents old Antigravity/Codex threads from appearing as live/waiting
   * just because their host app is running.
   */
  historicalOutsideLiveWindow?: boolean;
  /** Optional override for dispatch history records (primarily for tests). */
  dispatchHistory?: DispatchRecord[];
  /** When set, scan only candidates matching these session IDs (regardless of mtime window). */
  onlySessionIds?: ReadonlySet<string>;
}

export interface ScanResult {
  sessions: FleetSession[];
  scannedAt: string;
  paths: { path: string; found: number }[];
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function scanFleet(cfg: AppConfig, opts: ScanFleetOptions = {}): Promise<ScanResult> {
  const [
    claude,
    codex,
    agyScan,
    live,
    codexIndex,
    codexState,
    agyState,
    pricing,
    userData,
    inboxIndex,
    dispatchHistory,
  ] = await Promise.all([
    claudeCandidates(cfg),
    codexCandidates(cfg),
    antigravityCandidates(cfg),
    scanLiveClaude(cfg),
    readCodexIndex(cfg),
    readCodexState(),
    readAntigravityState(antigravityDirs(cfg)),
    loadPricing(),
    loadUserData(),
    loadInboxSessionIndex(),
    opts.dispatchHistory !== undefined ? Promise.resolve(opts.dispatchHistory) : readAllDispatchHistory(),
  ]);
  const antigravity = agyScan.candidates;

  const liveByFileId = new Set([...live.values()].map((l) => l.sessionId));
  const now = Date.now();
  const liveWindowCutoff = now - cfg.fleetWindowHours * 3600_000;
  const effectiveWindowHours =
    typeof opts.windowHours === "number" && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours
      : cfg.fleetWindowHours;
  const cutoff = now - effectiveWindowHours * 3600_000;
  const forceEndedOutsideLive =
    opts.historicalOutsideLiveWindow ?? effectiveWindowHours > cfg.fleetWindowHours;
  const candidateMatchesIds = (c: Candidate, ids: ReadonlySet<string>): boolean => {
    if (c.provider === "antigravity") return ids.has(c.slug);
    const base = path.basename(c.filePath, ".jsonl");
    if (ids.has(base)) return true;
    if (c.provider === "codex") {
      for (const id of ids) {
        if (base === id || base.endsWith(`-${id}`)) return true;
      }
    }
    return false;
  };
  const candidates = [...claude, ...codex, ...antigravity].filter((c) => {
    if (opts.onlySessionIds) return candidateMatchesIds(c, opts.onlySessionIds);
    return c.mtimeMs >= cutoff || liveByFileId.has(path.basename(c.filePath, ".jsonl"));
  });

  const parsed = await mapPool(candidates, 8, async (c): Promise<FleetSession | null> => {
    if (c.provider === "antigravity") {
      const summary = agyState.summaries.get(c.slug);
      if (summary && (summary.nestingDepth > 0 || summary.parentId !== "")) return null;
    }
    const raw = await parseCached(c);
    if (raw === null || raw.scheduledTask !== "") return null; // routines are automation noise
    const proc = live.get(raw.id) ?? null;
    const idx = codexIndex.get(raw.id);
    const ud = userDataFor(userData, raw.id);
    const dismissed = isDismissed(raw.lastActivity, ud.dismissedAt);
    const outsideLiveWindow = forceEndedOutsideLive && c.mtimeMs < liveWindowCutoff && proc === null;

    let title = raw.title;
    let status = raw.status;
    let client = proc?.client ?? raw.client;
    let projectPath = raw.projectPath ?? codexState.roots.get(raw.id) ?? null;
    let projectSlug = raw.projectSlug === "codex" && projectPath !== null ? projectPath : raw.projectSlug;
    let gitBranch = raw.gitBranch;
    let running = raw.running;
    let pendingQuestion = raw.pendingQuestion ?? null;
    let waitingReason = "";
    let alive: boolean;
    let curatedName = "";

    if (raw.provider === "antigravity") {
      const summary = agyState.summaries.get(raw.id);
      const annotation = agyState.annotations.get(raw.id);
      curatedName = summary?.title || annotation?.title || "";
      if (curatedName !== "") title = curatedName;
      status = deriveAntigravityStatus(raw, summary);
      client =
        (summary && /cli/i.test(summary.source)) || c.filePath.includes("antigravity-cli")
          ? "cli"
          : "desktop";
      const ws = primaryWorkspace(summary);
      projectPath = ws.projectPath;
      projectSlug = ws.projectSlug;
      gitBranch = ws.singleWorkspace ? await readGitBranch(ws.projectPath) : null;
      alive = outsideLiveWindow ? false : antigravityAlive(raw.id, client, agyState);
      if (alive && !agyState.appRunning && status === "working") {
        status = raw.messageCount > 0 ? "waiting_user" : "idle";
      }
      running = alive && agyState.appRunning ? [...raw.running, ...(agyState.runningChildren.get(raw.id) ?? [])] : [];
    } else if (raw.provider === "codex") {
      curatedName = idx?.threadName ?? "";
      alive = outsideLiveWindow ? false : codexAlive(raw, projectPath, codexState);
      running = alive ? raw.running : [];
    } else {
      alive = proc !== null;
      running = alive ? raw.running : [];
      if (alive && proc !== null && proc.status === "waiting") {
        status = "waiting_user";
        waitingReason = proc.waitingFor || "Esperando confirmación";
      }
    }
    if (!alive) {
      pendingQuestion = null;
      waitingReason = "";
    }

    const name = sessionName({ ...raw, title }, proc, curatedName);
    const inboxProcess = resolveInboxProcess(raw, proc, name, inboxIndex);

    return {
      ...raw,
      title,
      status,
      projectPath,
      projectSlug,
      gitBranch,
      client,
      // Nothing can still be running under a session whose process is gone: a
      // transcript abandoned mid-task would otherwise show ghosts forever.
      running,
      pendingQuestion,
      ...(waitingReason !== "" ? { waitingReason } : {}),
      name,
      processName: proc?.name ?? "",
      pid: proc?.pid ?? null,
      ...(inboxProcess !== undefined ? { inboxProcess } : {}),
      liveStatus: deriveLiveStatus(
        { ...raw, status },
        alive,
        raw.provider === "codex" && codexState.unread.has(raw.id)
      ),
      costUsd: costUsd(raw, pricing),
      group: ud.group,
      notes: ud.notes,
      dismissed,
      dismissedAt: ud.dismissedAt,
    };
  });

  const sessions = parsed.filter((s): s is FleetSession => s !== null);
  const dispatchMeta = resolveDispatchMetadata(sessions, dispatchHistory);
  for (const s of sessions) {
    const ud = userDataFor(userData, s.id);
    const meta = dispatchMeta.get(s.id);
    const persisted = ud.customName?.trim() || meta?.name || "";
    if (persisted !== "") s.name = persisted;
    if (meta?.environmentId) s.environmentId = meta.environmentId;
    if (meta?.environmentName) s.environmentName = meta.environmentName;
  }
  sessions.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return {
    sessions,
    scannedAt: new Date().toISOString(),
    paths: [
      { path: cfg.claudeProjectsDir, found: claude.length },
      { path: cfg.claudeSessionsDir, found: live.size },
      { path: cfg.codexDir, found: codex.length },
      ...agyScan.perDir,
    ],
  };
}

export function resolveInboxProcess(
  raw: Pick<RawSession, "id" | "provider" | "title">,
  proc: Pick<LiveProcess, "pid" | "name"> | null,
  name: string,
  index: InboxSessionIndex
): ManagedProcessId | undefined {
  const byId = index.bySessionId.get(raw.id);
  if (byId !== undefined) return byId;
  if (proc !== null) {
    const byPid = index.byPid.get(proc.pid);
    if (byPid !== undefined) return byPid;
  }
  if (raw.provider !== "claude") return undefined;
  return (
    inferInboxProcessFromName(name) ??
    inferInboxProcessFromName(raw.title) ??
    (proc !== null ? inferInboxProcessFromName(proc.name) : undefined)
  );
}

// The registry name is a slug the CLI derives from the cwd ("rocky-console-52"): it
// identifies the process, not the work. The session's own title wins unless you
// renamed the session yourself.
function sessionName(raw: RawSession, proc: LiveProcess | null, threadName: string): string {
  if (proc !== null && proc.nameSource === "user" && proc.name !== "") return proc.name;
  // Codex and Antigravity curate a thread name; Claude's title is the curated one there.
  if ((raw.provider === "codex" || raw.provider === "antigravity") && threadName !== "") return threadName;
  return raw.title || threadName || proc?.name || raw.id;
}

// Claude publishes a pid registry per session. Codex publishes none, so a thread is
// resumable while its host is up: the desktop app-server for a desktop thread, a
// terminal codex process in that directory for a CLI one.
function codexAlive(raw: RawSession, projectPath: string | null, state: CodexState): boolean {
  if (raw.client === "cli") return projectPath !== null && state.cliCwds.has(projectPath);
  return state.appRunning;
}

function antigravityAlive(id: string, client: Client, state: AntigravityState): boolean {
  const summary = state.summaries.get(id);
  if (summary && (summary.killed || summary.archived)) return false;
  // Antigravity CLI threads on headless/Linux servers don't have a persistent desktop host app;
  // keep non-dismissed threads within the live window visible (resumable via `agy --resume`)
  // instead of vanishing whenever the last `agy` process exits and reappearing when another starts.
  if (client === "cli") return true;
  return state.appRunning;
}

export function isDismissed(lastActivity: string, dismissedAt: string): boolean {
  if (dismissedAt === "") return false;
  const lastMs = Date.parse(lastActivity);
  const disMs = Date.parse(dismissedAt);
  if (Number.isFinite(lastMs) && Number.isFinite(disMs)) return lastMs <= disMs;
  return lastActivity <= dismissedAt;
}

// A session nobody is running is "ended", whatever its last turn looked like.
function deriveLiveStatus(
  raw: RawSession,
  hasProcess: boolean,
  unread: boolean
): FleetSession["liveStatus"] {
  if (!hasProcess) return "ended";
  // Codex marks a thread unread until you open the answer: the ball is in your court.
  if (unread || raw.status === "waiting_user") return "waiting_input";
  if (raw.status === "working") return "working";
  return "idle";
}

export async function findSession(
  cfg: AppConfig,
  id: string,
  opts: ScanFleetOptions = {}
): Promise<FleetSession | null> {
  const { sessions } = await scanFleet(cfg, opts);
  return sessions.find((s) => s.id === id) ?? null;
}
