import type { NodeAiUsagePayload, RemoteNodeAiUsageChunk } from "./ai-usage.js";
import type { ManagedProcessId, MentionsConfig, RemoteHostConfig } from "./config.js";
import type {
  CredentialKey,
  CredentialStatus,
  CredentialTestResult,
  NodeCredentialsPayload,
} from "./credentials.js";
import type {
  CreateCustomEnvironmentInput,
  CustomDispatchEnvironment,
  DirectoryBrowseResponse,
  DispatchHostOptions,
  DispatchOptionsResponse,
  DispatchRecord,
  LaunchDispatchInput,
} from "./dispatch.js";
import type { LocalProcessStatus, ProcessInboxData, RunLog, WatchRefs } from "./mentions.js";
import type { NodeMetricsLive, NodeMetricsPayload } from "./metrics.js";
import { remoteDefaultTarget, remoteOptionsFor, type OpenOption } from "./open.js";
import type { NodePowerAction } from "./power.js";
import type { NodeProcessesPayload, NodeProcessSummary, ProcessTransferPayload } from "./processes.js";
import type { SessionFilePayload } from "./session-file.js";
import type { Sent, SlackTarget } from "./slack.js";
import type { FleetSession } from "./types.js";
import type { NodeVpnState, VpnAction, VpnHostEntry } from "./vpn.js";

export class RemoteFetchError extends Error {
  status?: number;
  data?: Record<string, unknown>;
  constructor(message: string, status?: number, data?: Record<string, unknown>) {
    super(message);
    this.name = "RemoteFetchError";
    this.status = status;
    this.data = data;
  }
}

const REMOTE_PREFIX = "remote:";

export function encodeRemoteId(remoteId: string, rawId: string): string {
  return `${REMOTE_PREFIX}${remoteId}:${rawId}`;
}

export function decodeRemoteId(id: string): { remoteId: string; rawId: string } | null {
  if (!id.startsWith(REMOTE_PREFIX)) return null;
  const rest = id.slice(REMOTE_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return null;
  return {
    remoteId: rest.slice(0, colon),
    rawId: rest.slice(colon + 1),
  };
}

export function sanitizeRemoteId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function validateRemoteUrl(raw: string): string {
  const clean = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error("URL inválida (usá http:// o https://)");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("La URL debe empezar con http:// o https://");
  }
  return clean;
}

export interface RemoteHostStatus {
  id: string;
  name: string;
  url: string;
  sshHost: string;
  enabled: boolean;
  online: boolean;
  sessionCount: number;
  error?: string;
  lastOkAt?: string;
}

export interface MaskedRemoteHost extends RemoteHostConfig {
  hasToken: boolean;
}

export function maskRemote(r: RemoteHostConfig): MaskedRemoteHost {
  return {
    ...r,
    hasToken: r.token.trim() !== "",
    token: r.token.trim() !== "" ? "••••••••" : "",
  };
}

export interface RemoteNodeInfo {
  hostname: string;
  platform: string;
  nodeMode: boolean;
  tailscaleDnsName: string;
  timeWindowDays: number;
  home?: boolean;
}

export interface RemoteRawTimeEntry {
  id: string;
  sessionId: string | null;
  kind: "auto";
  provider: "claude" | "codex" | "antigravity" | "opencode";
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
  date: string;
  edited: boolean;
  hidden: boolean;
  live: boolean;
  costUsd: number;
}

export interface RemoteTimeEntriesPayload {
  entries: RemoteRawTimeEntry[];
  cachedFiles: number;
  windowDays: number;
  scannedAt: string;
}

// Keep the last observed health per remote so Settings and Status indicators can show it
// even between Fleet scans.
const statusCache = new Map<string, RemoteHostStatus>();

export function getCachedRemoteStatus(remote: RemoteHostConfig): RemoteHostStatus {
  const hit = statusCache.get(remote.id);
  if (hit) {
    return {
      ...hit,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: remote.enabled,
      ...(remote.enabled ? {} : { online: false, error: undefined }),
    };
  }
  return {
    id: remote.id,
    name: remote.name,
    url: remote.url,
    sshHost: remote.sshHost,
    enabled: remote.enabled,
    online: false,
    sessionCount: 0,
  };
}

async function remoteFetchJson<T>(
  baseUrl: string,
  token: string,
  pathname: string,
  init?: RequestInit,
  timeoutMs = 3500
): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, "")}${pathname}`;
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  if (token.trim() !== "") headers["authorization"] = `Bearer ${token.trim()}`;

  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      throw new Error(`Timeout conectando con ${baseUrl}`);
    }
    throw new Error(`No se pudo conectar con ${baseUrl}: ${err.message}`);
  }

  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let data: Record<string, unknown> | undefined;
    try {
      const txt = await res.text();
      if (txt) {
        try {
          const parsed = JSON.parse(txt) as Record<string, unknown>;
          data = parsed;
          msg = (typeof parsed.error === "string" && parsed.error) || txt;
        } catch {
          msg = txt;
        }
      }
    } catch {
      /* ignore */
    }
    if (res.status === 401) {
      throw new RemoteFetchError("Token inválido o faltante (401)", 401, data);
    }
    throw new RemoteFetchError(msg, res.status, data);
  }

  return (await res.json()) as T;
}

interface RemoteFleetWire {
  sessions?: FleetSession[];
  dispatches?: DispatchRecord[];
  paths?: { path: string; found: number }[];
  scannedAt?: string;
}

export interface RemoteFleetChunk {
  status: RemoteHostStatus;
  sessions: FleetSession[];
  dispatches: DispatchRecord[];
  paths: { path: string; found: number }[];
}

function decorateRemoteSession(remote: RemoteHostConfig, s: FleetSession): FleetSession {
  return {
    ...s,
    id: encodeRemoteId(remote.id, s.id),
    ...(s.tmuxSession ? { tmuxSession: encodeRemoteId(remote.id, s.tmuxSession) } : {}),
    hostId: remote.id,
    hostName: remote.name,
    ...(remote.sshHost ? { sshHost: remote.sshHost } : {}),
  };
}

function decorateRemoteDispatch(remote: RemoteHostConfig, d: DispatchRecord): DispatchRecord {
  return {
    ...d,
    id: encodeRemoteId(remote.id, d.id),
    tmuxSession: encodeRemoteId(remote.id, d.tmuxSession),
    hostId: remote.id,
    hostName: remote.name,
  };
}

export async function fetchRemoteFleet(remote: RemoteHostConfig, timeoutMs = 3000): Promise<RemoteFleetChunk> {
  if (!remote.enabled) {
    const st: RemoteHostStatus = {
      id: remote.id,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: false,
      online: false,
      sessionCount: 0,
    };
    statusCache.set(remote.id, st);
    return { status: st, sessions: [], dispatches: [], paths: [] };
  }

  try {
    const data = await remoteFetchJson<RemoteFleetWire>(
      remote.url,
      remote.token,
      "/api/fleet?localOnly=1",
      { method: "GET" },
      timeoutMs
    );
    const sessions = Array.isArray(data.sessions)
      ? data.sessions.map((s) => decorateRemoteSession(remote, s))
      : [];
    const dispatches = Array.isArray(data.dispatches)
      ? data.dispatches.map((d) => decorateRemoteDispatch(remote, d))
      : [];
    const paths = Array.isArray(data.paths)
      ? data.paths.map((p) => ({ path: `${remote.name}:${p.path}`, found: p.found }))
      : [];

    const st: RemoteHostStatus = {
      id: remote.id,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: true,
      online: true,
      sessionCount: sessions.length,
      lastOkAt: new Date().toISOString(),
    };
    statusCache.set(remote.id, st);
    return { status: st, sessions, dispatches, paths };
  } catch (e) {
    const prev = statusCache.get(remote.id);
    const st: RemoteHostStatus = {
      id: remote.id,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: true,
      online: false,
      sessionCount: 0,
      error: (e as Error).message,
      ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
    };
    statusCache.set(remote.id, st);
    return { status: st, sessions: [], dispatches: [], paths: [] };
  }
}

export async function fetchAllRemoteFleets(remotes: RemoteHostConfig[]): Promise<{
  sessions: FleetSession[];
  dispatches: DispatchRecord[];
  paths: { path: string; found: number }[];
  statuses: RemoteHostStatus[];
}> {
  if (remotes.length === 0) {
    return { sessions: [], dispatches: [], paths: [], statuses: [] };
  }
  const chunks = await Promise.all(remotes.map((r) => fetchRemoteFleet(r)));
  return {
    sessions: chunks.flatMap((c) => c.sessions),
    dispatches: chunks.flatMap((c) => c.dispatches),
    paths: chunks.flatMap((c) => c.paths),
    statuses: chunks.map((c) => c.status),
  };
}

export async function fetchRemoteSessionHistory(
  remote: RemoteHostConfig,
  days: number,
  timeoutMs = 15_000
): Promise<{
  status: RemoteHostStatus;
  sessions: FleetSession[];
}> {
  if (!remote.enabled) {
    return { status: getCachedRemoteStatus(remote), sessions: [] };
  }
  const qs = new URLSearchParams({ days: String(days), localOnly: "1" });
  try {
    const data = await remoteFetchJson<RemoteFleetWire>(
      remote.url,
      remote.token,
      `/api/sessions/history?${qs.toString()}`,
      { method: "GET" },
      timeoutMs
    );
    const sessions = Array.isArray(data.sessions)
      ? data.sessions.map((s) => decorateRemoteSession(remote, s))
      : [];
    const prev = statusCache.get(remote.id);
    const st: RemoteHostStatus = {
      id: remote.id,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: true,
      online: true,
      sessionCount: prev?.sessionCount ?? sessions.length,
      lastOkAt: new Date().toISOString(),
    };
    return { status: st, sessions };
  } catch (e) {
    const prev = statusCache.get(remote.id);
    return {
      status: {
        id: remote.id,
        name: remote.name,
        url: remote.url,
        sshHost: remote.sshHost,
        enabled: true,
        online: false,
        sessionCount: prev?.sessionCount ?? 0,
        error: (e as Error).message,
        ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
      },
      sessions: [],
    };
  }
}

export async function fetchAllRemoteSessionHistory(
  remotes: RemoteHostConfig[],
  days: number
): Promise<{
  sessions: FleetSession[];
  statuses: RemoteHostStatus[];
}> {
  if (remotes.length === 0) {
    return { sessions: [], statuses: [] };
  }
  const chunks = await Promise.all(remotes.map((r) => fetchRemoteSessionHistory(r, days)));
  return {
    sessions: chunks.flatMap((c) => c.sessions),
    statuses: chunks.map((c) => c.status),
  };
}

export interface RemoteDetailWire {
  session: FleetSession;
  timeline: { at: string; kind: "prompt" | "assistant" | "tool"; text: string; meta: string }[];
  totalEvents: number;
  files: string[];
  prs: string[];
  context?: FleetSession["context"];
  openOptions: OpenOption[];
  defaultTarget: string;
}

export async function fetchRemoteDetail(
  remote: RemoteHostConfig,
  rawId: string,
  localSession?: FleetSession
): Promise<RemoteDetailWire> {
  const data = await remoteFetchJson<RemoteDetailWire>(
    remote.url,
    remote.token,
    `/api/sessions/${encodeURIComponent(rawId)}`,
    { method: "GET" },
    8000
  );
  const decorated = decorateRemoteSession(remote, data.session);
  const session: FleetSession = localSession
    ? {
        ...decorated,
        group: localSession.group,
        notes: localSession.notes,
        dismissed: localSession.dismissed,
        dismissedAt: localSession.dismissedAt,
      }
    : decorated;

  return {
    ...data,
    session,
    openOptions: remoteOptionsFor(session.provider, rawId, remote.sshHost, session.projectPath ?? ""),
    defaultTarget: remoteDefaultTarget(session.provider, remote.sshHost),
  };
}

export async function fetchRemoteTimeEntries(
  remote: RemoteHostConfig,
  params: { from: string; to: string; gap: number }
): Promise<{
  status: RemoteHostStatus;
  entries: RemoteRawTimeEntry[];
  cachedFiles: number;
  windowDays: number;
}> {
  if (!remote.enabled) {
    return {
      status: getCachedRemoteStatus(remote),
      entries: [],
      cachedFiles: 0,
      windowDays: 0,
    };
  }
  const qs = new URLSearchParams({
    from: params.from,
    to: params.to,
    gap: String(params.gap),
  });
  try {
    const data = await remoteFetchJson<RemoteTimeEntriesPayload>(
      remote.url,
      remote.token,
      `/api/node/time-entries?${qs.toString()}`,
      { method: "GET" },
      8000
    );
    const prev = statusCache.get(remote.id);
    const st: RemoteHostStatus = {
      id: remote.id,
      name: remote.name,
      url: remote.url,
      sshHost: remote.sshHost,
      enabled: true,
      online: true,
      sessionCount: prev?.sessionCount ?? 0,
      lastOkAt: new Date().toISOString(),
    };
    return {
      status: st,
      entries: Array.isArray(data.entries) ? data.entries : [],
      cachedFiles: Number(data.cachedFiles ?? 0) || 0,
      windowDays: Number(data.windowDays ?? 0) || 0,
    };
  } catch (e) {
    const prev = statusCache.get(remote.id);
    return {
      status: {
        id: remote.id,
        name: remote.name,
        url: remote.url,
        sshHost: remote.sshHost,
        enabled: true,
        online: false,
        sessionCount: 0,
        error: (e as Error).message,
        ...(prev?.lastOkAt ? { lastOkAt: prev.lastOkAt } : {}),
      },
      entries: [],
      cachedFiles: 0,
      windowDays: 0,
    };
  }
}

export async function fetchRemoteDispatchOptions(remote: RemoteHostConfig): Promise<DispatchHostOptions> {
  if (!remote.enabled) {
    return {
      id: remote.id,
      name: remote.name,
      isLocal: false,
      online: false,
      tmuxAvailable: false,
      providers: [],
      recent: [],
    };
  }
  try {
    const data = await remoteFetchJson<DispatchOptionsResponse>(
      remote.url,
      remote.token,
      "/api/dispatch/options?localOnly=1",
      { method: "GET" },
      4000
    );
    return {
      id: remote.id,
      name: remote.name,
      isLocal: false,
      online: true,
      tmuxAvailable: Boolean(data.tmuxAvailable),
      providers: Array.isArray(data.providers) ? data.providers : [],
      recent: Array.isArray(data.recent)
        ? data.recent.map((d) => decorateRemoteDispatch(remote, d))
        : [],
    };
  } catch (e) {
    return {
      id: remote.id,
      name: remote.name,
      isLocal: false,
      online: false,
      error: (e as Error).message,
      tmuxAvailable: false,
      providers: [],
      recent: [],
    };
  }
}

export async function proxyRemoteDispatchLaunch(
  remote: RemoteHostConfig,
  input: LaunchDispatchInput
): Promise<DispatchRecord> {
  const res = await remoteFetchJson<{ ok: boolean; dispatch: DispatchRecord }>(
    remote.url,
    remote.token,
    "/api/dispatch",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    30_000
  );
  return decorateRemoteDispatch(remote, res.dispatch);
}

export async function proxyRemoteDispatchDirs(
  remote: RemoteHostConfig,
  dirPath = "",
  showHidden = false
): Promise<DirectoryBrowseResponse> {
  const qs = new URLSearchParams();
  if (dirPath.trim()) qs.set("path", dirPath.trim());
  if (showHidden) qs.set("showHidden", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return remoteFetchJson<DirectoryBrowseResponse>(
    remote.url,
    remote.token,
    `/api/dispatch/dirs${suffix}`,
    { method: "GET" },
    8_000
  );
}

export async function proxyRemoteCreateEnvironment(
  remote: RemoteHostConfig,
  input: CreateCustomEnvironmentInput
): Promise<CustomDispatchEnvironment> {
  const res = await remoteFetchJson<{ ok: boolean; environment: CustomDispatchEnvironment }>(
    remote.url,
    remote.token,
    "/api/dispatch/environments",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    10_000
  );
  return res.environment;
}

export async function proxyRemoteDeleteEnvironment(
  remote: RemoteHostConfig,
  id: string
): Promise<boolean> {
  const res = await remoteFetchJson<{ ok: boolean; deleted?: boolean }>(
    remote.url,
    remote.token,
    `/api/dispatch/environments/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    10_000
  );
  return res.deleted !== false;
}

export async function proxyRemoteDispatchAction(
  remote: RemoteHostConfig,
  rawTmuxSession: string,
  action: "reply" | "trust" | "answer" | "kill",
  body: unknown
): Promise<Record<string, unknown>> {
  const res = await remoteFetchJson<Record<string, unknown>>(
    remote.url,
    remote.token,
    `/api/dispatches/${encodeURIComponent(rawTmuxSession)}/${action}`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
    action === "reply" ? 30_000 : 10_000
  );
  return {
    ...res,
    tmuxSession: encodeRemoteId(remote.id, rawTmuxSession),
  };
}

export async function proxyRemoteSessionUser(
  remote: RemoteHostConfig,
  rawSessionId: string,
  patch: { group?: string; notes?: string; dismissed?: boolean; name?: string }
): Promise<Record<string, unknown>> {
  return remoteFetchJson<Record<string, unknown>>(
    remote.url,
    remote.token,
    `/api/sessions/${encodeURIComponent(rawSessionId)}/user`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
    6000
  );
}

export async function proxyRemoteSessionResume(
  remote: RemoteHostConfig,
  rawSessionId: string,
  opts: { force?: boolean } = {}
): Promise<{
  dispatch: DispatchRecord;
  reused: boolean;
  forced: boolean;
  killedTmuxSessions: string[];
}> {
  const res = await remoteFetchJson<{
    ok: boolean;
    dispatch: DispatchRecord;
    reused?: boolean;
    forced?: boolean;
    killedTmuxSessions?: string[];
  }>(
    remote.url,
    remote.token,
    `/api/sessions/${encodeURIComponent(rawSessionId)}/resume`,
    {
      method: "POST",
      body: JSON.stringify(opts.force ? { force: true } : {}),
    },
    15_000
  );
  const decorated = decorateRemoteDispatch(remote, res.dispatch);
  const killedTmuxSessions = Array.isArray(res.killedTmuxSessions)
    ? res.killedTmuxSessions
        .filter((x): x is string => typeof x === "string" && x.trim() !== "")
        .map((x) => encodeRemoteId(remote.id, x))
    : [];
  return {
    dispatch: {
      ...decorated,
      sessionId: encodeRemoteId(remote.id, rawSessionId),
    },
    reused: Boolean(res.reused),
    forced: Boolean(res.forced ?? opts.force),
    killedTmuxSessions,
  };
}

export async function proxyRemoteSessionFile(
  remote: RemoteHostConfig,
  rawSessionId: string,
  filePath: string
): Promise<SessionFilePayload> {
  return remoteFetchJson<SessionFilePayload>(
    remote.url,
    remote.token,
    `/api/sessions/${encodeURIComponent(rawSessionId)}/file?path=${encodeURIComponent(filePath)}`,
    { method: "GET" },
    10_000
  );
}

export interface RemoteHostMetrics {
  id: string;
  name: string;
  online: boolean;
  rttMs?: number;
  error?: string;
  live?: NodeMetricsLive;
  history?: NodeMetricsPayload["history"];
}

export async function fetchRemoteMetrics(
  remote: RemoteHostConfig,
  timeoutMs = 3500
): Promise<RemoteHostMetrics> {
  if (!remote.enabled) {
    return { id: remote.id, name: remote.name, online: false };
  }
  const t0 = Date.now();
  try {
    const data = await remoteFetchJson<NodeMetricsPayload>(
      remote.url,
      remote.token,
      "/api/node/metrics",
      { method: "GET" },
      timeoutMs
    );
    const rttMs = Math.max(1, Date.now() - t0);
    if (!data?.live) {
      return { id: remote.id, name: remote.name, online: false, error: "invalid metrics payload" };
    }
    return {
      id: remote.id,
      name: remote.name,
      online: true,
      rttMs,
      live: data.live,
      history: data.history,
    };
  } catch (e) {
    return {
      id: remote.id,
      name: remote.name,
      online: false,
      error: (e as Error).message,
    };
  }
}

export async function fetchAllRemoteMetrics(
  remotes: RemoteHostConfig[]
): Promise<RemoteHostMetrics[]> {
  const enabled = remotes.filter((r) => r.enabled);
  if (enabled.length === 0) return [];
  return Promise.all(enabled.map((r) => fetchRemoteMetrics(r)));
}

export async function fetchRemoteAiUsage(
  remote: RemoteHostConfig,
  params: { from?: string; to?: string; refresh?: boolean },
  timeoutMs = 15_000
): Promise<RemoteNodeAiUsageChunk> {
  if (!remote.enabled) {
    return { id: remote.id, name: remote.name, online: false };
  }
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.refresh) qs.set("refresh", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  try {
    const data = await remoteFetchJson<NodeAiUsagePayload>(
      remote.url,
      remote.token,
      `/api/node/ai-usage${suffix}`,
      { method: "GET" },
      timeoutMs
    );
    if (!data || !data.summary) {
      return { id: remote.id, name: remote.name, online: false, error: "respuesta inválida de ai-usage" };
    }
    return {
      id: remote.id,
      name: remote.name,
      online: true,
      payload: data,
    };
  } catch (e) {
    return {
      id: remote.id,
      name: remote.name,
      online: false,
      error: (e as Error).message,
    };
  }
}

export async function fetchAllRemoteAiUsage(
  remotes: RemoteHostConfig[],
  params: { from?: string; to?: string; refresh?: boolean }
): Promise<RemoteNodeAiUsageChunk[]> {
  const enabled = remotes.filter((r) => r.enabled);
  if (enabled.length === 0) return [];
  return Promise.all(enabled.map((r) => fetchRemoteAiUsage(r, params)));
}

export interface RemotePowerResult {
  ok: true;
  remoteId: string;
  remoteName: string;
  action: NodePowerAction;
  scheduled: boolean;
  alreadyScheduled?: boolean;
  hostname?: string;
}

export async function triggerRemotePowerAction(
  remote: RemoteHostConfig,
  action: NodePowerAction
): Promise<RemotePowerResult> {
  const res = await remoteFetchJson<{
    ok?: boolean;
    action?: NodePowerAction;
    scheduled?: boolean;
    alreadyScheduled?: boolean;
    hostname?: string;
  }>(
    remote.url,
    remote.token,
    "/api/node/power",
    {
      method: "POST",
      body: JSON.stringify({ action }),
    },
    6000
  );
  return {
    ok: true,
    remoteId: remote.id,
    remoteName: remote.name,
    action: res.action ?? action,
    scheduled: res.scheduled !== false,
    ...(res.alreadyScheduled ? { alreadyScheduled: true } : {}),
    ...(res.hostname ? { hostname: res.hostname } : {}),
  };
}

export async function testRemoteConnection(
  rawUrl: string,
  token: string
): Promise<{
  ok: boolean;
  hostname?: string;
  platform?: string;
  sessionCount?: number;
  error?: string;
}> {
  let cleanUrl: string;
  try {
    cleanUrl = validateRemoteUrl(rawUrl);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }

  try {
    const [info, fleet] = await Promise.all([
      remoteFetchJson<RemoteNodeInfo>(cleanUrl, token, "/api/node/info", { method: "GET" }, 5000).catch(
        () => null
      ),
      remoteFetchJson<RemoteFleetWire>(cleanUrl, token, "/api/fleet?localOnly=1", { method: "GET" }, 5000),
    ]);
    return {
      ok: true,
      hostname: info?.hostname ?? "",
      platform: info?.platform ?? "",
      sessionCount: Array.isArray(fleet.sessions) ? fleet.sessions.length : 0,
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export interface RemoteProcessesChunk {
  id: string;
  name: string;
  online: boolean;
  error?: string;
  payload?: NodeProcessesPayload;
}

export async function fetchRemoteProcesses(
  remote: RemoteHostConfig,
  timeoutMs = 5000
): Promise<RemoteProcessesChunk> {
  if (!remote.enabled) {
    return { id: remote.id, name: remote.name, online: false };
  }
  try {
    const payload = await remoteFetchJson<NodeProcessesPayload>(
      remote.url,
      remote.token,
      "/api/node/processes",
      { method: "GET" },
      timeoutMs
    );
    return { id: remote.id, name: remote.name, online: true, payload };
  } catch (e) {
    return { id: remote.id, name: remote.name, online: false, error: (e as Error).message };
  }
}

export async function fetchRemoteProcessSummary(
  remote: RemoteHostConfig,
  timeoutMs = 3500
): Promise<NodeProcessSummary | null> {
  if (!remote.enabled) return null;
  try {
    return await remoteFetchJson<NodeProcessSummary>(
      remote.url,
      remote.token,
      "/api/node/processes/summary",
      { method: "GET" },
      timeoutMs
    );
  } catch {
    return null;
  }
}

export async function proxyRemoteProcessRun(
  remote: RemoteHostConfig,
  id: ManagedProcessId
): Promise<RunLog> {
  return remoteFetchJson<RunLog>(
    remote.url,
    remote.token,
    `/api/node/processes/${encodeURIComponent(id)}/run`,
    { method: "POST", body: "{}" },
    60_000
  );
}

export async function proxyRemoteProcessConfig(
  remote: RemoteHostConfig,
  id: ManagedProcessId,
  body: { schedule?: unknown; mentions?: unknown }
): Promise<{ status: LocalProcessStatus; config: MentionsConfig }> {
  return remoteFetchJson<{ status: LocalProcessStatus; config: MentionsConfig }>(
    remote.url,
    remote.token,
    `/api/node/processes/${encodeURIComponent(id)}/config`,
    { method: "PATCH", body: JSON.stringify(body) },
    8000
  );
}

export async function proxyRemoteProcessExport(
  remote: RemoteHostConfig,
  id: ManagedProcessId
): Promise<ProcessTransferPayload> {
  return remoteFetchJson<ProcessTransferPayload>(
    remote.url,
    remote.token,
    `/api/node/processes/${encodeURIComponent(id)}/export`,
    { method: "GET" },
    6000
  );
}

export async function proxyRemoteProcessImport(
  remote: RemoteHostConfig,
  id: ManagedProcessId,
  payload: Partial<ProcessTransferPayload>
): Promise<{ status: LocalProcessStatus; config: MentionsConfig }> {
  return remoteFetchJson<{ status: LocalProcessStatus; config: MentionsConfig }>(
    remote.url,
    remote.token,
    `/api/node/processes/${encodeURIComponent(id)}/import`,
    { method: "POST", body: JSON.stringify(payload) },
    8000
  );
}

export async function proxyRemoteThreadRetry(
  remote: RemoteHostConfig,
  key: string
): Promise<{ ok: boolean }> {
  return remoteFetchJson<{ ok: boolean }>(
    remote.url,
    remote.token,
    `/api/node/processes/threads/${encodeURIComponent(key)}/retry`,
    { method: "POST", body: "{}" },
    8000
  );
}

export async function proxyRemoteThreadLog(
  remote: RemoteHostConfig,
  key: string
): Promise<{ log: string }> {
  return remoteFetchJson<{ log: string }>(
    remote.url,
    remote.token,
    `/api/node/processes/threads/${encodeURIComponent(key)}/log`,
    { method: "GET" },
    8000
  );
}

export async function fetchRemoteProcessInboxData(
  remote: RemoteHostConfig,
  id: ManagedProcessId,
  timeoutMs = 5000
): Promise<ProcessInboxData & { decisions?: Record<string, unknown> }> {
  return remoteFetchJson<ProcessInboxData & { decisions?: Record<string, unknown> }>(
    remote.url,
    remote.token,
    `/api/node/processes/${encodeURIComponent(id)}/inbox-data`,
    { method: "GET" },
    timeoutMs
  );
}

export async function pushRemoteWatchRefs(
  remote: RemoteHostConfig,
  refs: WatchRefs
): Promise<void> {
  await remoteFetchJson<{ ok: boolean }>(
    remote.url,
    remote.token,
    "/api/node/processes/watch-refs",
    { method: "POST", body: JSON.stringify(refs) },
    4000
  );
}

export async function proxyRemoteInboxDecision<T = unknown>(
  remote: RemoteHostConfig,
  itemId: string,
  payload: Record<string, unknown>,
  timeoutMs = 5000
): Promise<T> {
  return remoteFetchJson<T>(
    remote.url,
    remote.token,
    `/api/node/inbox/${encodeURIComponent(itemId)}/decision`,
    { method: "POST", body: JSON.stringify(payload) },
    timeoutMs
  );
}

export async function proxyRemoteMarkSlackHandled(
  remote: RemoteHostConfig,
  key: string,
  ts: string
): Promise<void> {
  await remoteFetchJson<{ ok: boolean }>(
    remote.url,
    remote.token,
    "/api/node/processes/slack/handled",
    { method: "POST", body: JSON.stringify({ key, ts }) },
    5000
  );
}

export async function proxyRemoteInboxApprove(
  remote: RemoteHostConfig,
  itemId: string,
  text?: string,
  force = false,
  opts: { prUrl?: string; keepPending?: boolean } = {}
): Promise<{
  ok: boolean;
  url?: string;
  reasons?: string[];
  canForce?: boolean;
  author?: string;
  authorName?: string;
  prUrl?: string;
}> {
  const payload: Record<string, unknown> = {};
  if (text !== undefined) payload.text = text;
  if (force) payload.force = true;
  if (opts.prUrl) payload.prUrl = opts.prUrl;
  if (opts.keepPending) payload.keepPending = true;
  return remoteFetchJson<{
    ok: boolean;
    url?: string;
    reasons?: string[];
    canForce?: boolean;
    author?: string;
    authorName?: string;
    prUrl?: string;
  }>(
    remote.url,
    remote.token,
    `/api/node/inbox/${encodeURIComponent(itemId)}/approve`,
    { method: "POST", body: JSON.stringify(payload) },
    35_000
  );
}

export async function proxyRemoteInboxAutopilot(
  remote: RemoteHostConfig,
  itemId: string
): Promise<{ ok: boolean; did?: string[]; error?: string }> {
  return remoteFetchJson<{ ok: boolean; did?: string[]; error?: string }>(
    remote.url,
    remote.token,
    `/api/node/inbox/${encodeURIComponent(itemId)}/autopilot`,
    { method: "POST", body: "{}" },
    30_000
  );
}

export async function proxyRemotePostCandidates(
  remote: RemoteHostConfig
): Promise<{ posted: string[]; failed: { id: string; error: string }[] }> {
  return remoteFetchJson<{ posted: string[]; failed: { id: string; error: string }[] }>(
    remote.url,
    remote.token,
    "/api/node/autopilot/post-candidates",
    { method: "POST", body: "{}" },
    60_000
  );
}

export async function proxyRemoteSlackSend(
  remote: RemoteHostConfig,
  target: SlackTarget,
  text: string
): Promise<Sent> {
  return remoteFetchJson<Sent>(
    remote.url,
    remote.token,
    "/api/node/slack/send",
    { method: "POST", body: JSON.stringify({ target, text }) },
    15_000
  );
}

export interface RemoteSlackDmAuthorPayload {
  login: string;
  name?: string;
  email?: string;
  text: string;
  preferredChannel?: string;
  preferredUsername?: string;
}

export interface SlackDmAuthorResponse {
  ok: true;
  sent: Sent;
  recipient: {
    username: string;
    channel: string;
    authorLogin: string;
    authorName: string;
  };
}

export async function proxyRemoteSlackDmAuthor(
  remote: RemoteHostConfig,
  payload: RemoteSlackDmAuthorPayload
): Promise<SlackDmAuthorResponse> {
  return remoteFetchJson<SlackDmAuthorResponse>(
    remote.url,
    remote.token,
    "/api/node/slack/dm-author",
    { method: "POST", body: JSON.stringify(payload) },
    25_000
  );
}

export interface RemoteCredentialsChunk {
  id: string;
  name: string;
  online: boolean;
  error?: string;
  payload?: NodeCredentialsPayload;
}

export async function fetchRemoteCredentials(
  remote: RemoteHostConfig,
  timeoutMs = 5000
): Promise<RemoteCredentialsChunk> {
  if (!remote.enabled) {
    return { id: remote.id, name: remote.name, online: false };
  }
  try {
    const payload = await remoteFetchJson<NodeCredentialsPayload>(
      remote.url,
      remote.token,
      "/api/node/credentials",
      { method: "GET" },
      timeoutMs
    );
    return { id: remote.id, name: remote.name, online: true, payload };
  } catch (e) {
    return { id: remote.id, name: remote.name, online: false, error: (e as Error).message };
  }
}

export async function proxyRemoteSetCredential(
  remote: RemoteHostConfig,
  key: CredentialKey,
  value: string
): Promise<CredentialStatus> {
  return remoteFetchJson<CredentialStatus>(
    remote.url,
    remote.token,
    `/api/node/credentials/${encodeURIComponent(key)}`,
    { method: "PUT", body: JSON.stringify({ value }) },
    8000
  );
}

export async function proxyRemoteTestCredential(
  remote: RemoteHostConfig,
  key: CredentialKey
): Promise<CredentialTestResult> {
  return remoteFetchJson<CredentialTestResult>(
    remote.url,
    remote.token,
    `/api/node/credentials/${encodeURIComponent(key)}/test`,
    { method: "POST", body: "{}" },
    12_000
  );
}

export async function proxyRemoteCopyRawCredential(
  remote: RemoteHostConfig,
  key: CredentialKey
): Promise<{ value: string }> {
  return remoteFetchJson<{ value: string }>(
    remote.url,
    remote.token,
    `/api/node/credentials/${encodeURIComponent(key)}/copy-raw`,
    { method: "POST", body: "{}" },
    8000
  );
}

export interface RemoteHomeProxyResult {
  status: number;
  contentType: string;
  raw: string;
}

const homeRemoteCache = new Map<string, { supported: boolean; checkedAt: number }>();
const HOME_REMOTE_TTL_MS = 60_000;

export async function selectHomeRemote(
  remotes: RemoteHostConfig[]
): Promise<RemoteHostConfig | null> {
  const enabled = remotes.filter((r) => r.enabled && r.url.trim() !== "");
  if (enabled.length === 0) return null;
  const now = Date.now();
  for (const r of enabled) {
    const cached = homeRemoteCache.get(r.id);
    if (cached && now - cached.checkedAt < HOME_REMOTE_TTL_MS) {
      if (cached.supported) return r;
      continue;
    }
    try {
      const info = await remoteFetchJson<RemoteNodeInfo>(
        r.url,
        r.token,
        "/api/node/info",
        { method: "GET" },
        3500
      );
      const supported = Boolean(info.home);
      homeRemoteCache.set(r.id, { supported, checkedAt: now });
      if (supported) return r;
    } catch {
      homeRemoteCache.set(r.id, { supported: false, checkedAt: now });
    }
  }
  return null;
}

export async function proxyRemoteHome(
  remote: RemoteHostConfig,
  pathname: string,
  method: string,
  body?: unknown,
  timeoutMs = 15_000
): Promise<RemoteHomeProxyResult> {
  const url = `${remote.url.replace(/\/+$/, "")}${pathname}`;
  const headers: Record<string, string> = {};
  const hasBody = body !== undefined && method !== "GET" && method !== "HEAD" && method !== "DELETE";
  if (hasBody) headers["content-type"] = "application/json";
  if (remote.token.trim() !== "") headers["authorization"] = `Bearer ${remote.token.trim()}`;

  const res = await fetch(url, {
    method,
    headers,
    body: hasBody ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = res.status === 204 ? "" : await res.text().catch(() => "");
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "application/json; charset=utf-8",
    raw,
  };
}

export async function fetchRemoteVpn(
  remote: RemoteHostConfig,
  timeoutMs = 3500
): Promise<VpnHostEntry> {
  if (!remote.enabled) {
    return { id: remote.id, name: remote.name, isLocal: false, online: false, vpn: null };
  }
  try {
    const vpn = await remoteFetchJson<NodeVpnState>(
      remote.url,
      remote.token,
      "/api/node/vpn",
      { method: "GET" },
      timeoutMs
    );
    return { id: remote.id, name: remote.name, isLocal: false, online: true, vpn };
  } catch (e) {
    return {
      id: remote.id,
      name: remote.name,
      isLocal: false,
      online: false,
      vpn: null,
      error: (e as Error).message,
    };
  }
}

export async function fetchAllRemoteVpn(remotes: RemoteHostConfig[]): Promise<VpnHostEntry[]> {
  const enabled = remotes.filter((r) => r.enabled);
  if (enabled.length === 0) return [];
  return Promise.all(enabled.map((r) => fetchRemoteVpn(r)));
}

export async function triggerRemoteVpnAction(
  remote: RemoteHostConfig,
  action: VpnAction
): Promise<NodeVpnState> {
  const timeoutMs = action === "sync" ? 30_000 : 18_000;
  const out = await remoteFetchJson<{ ok: boolean; vpn: NodeVpnState }>(
    remote.url,
    remote.token,
    "/api/node/vpn",
    { method: "POST", body: JSON.stringify({ action }) },
    timeoutMs
  );
  return out.vpn;
}
