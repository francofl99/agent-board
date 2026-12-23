import { execFile } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  loadAppConfig,
  MANAGED_PROCESS_IDS,
  saveAppConfig,
  type AppConfig,
  type ManagedProcessId,
  type MentionsConfig,
  type ProcessScheduleConfig,
  type RemoteHostConfig,
} from "./config.js";
import { onCredentialChanged, resolveCredentialValue } from "./credentials.js";
import { gmailConfigured } from "./gmail.js";
import {
  decisionsForProcess,
  importProcessDecisions,
  loadReport,
  type Decision,
} from "./inbox.js";
import {
  exportProcessState,
  importProcessState,
  localProcessStatus,
  onProcessConfigUpdated,
  runningProcessesSummary,
  sanitizeMentionsPatch,
  sanitizeSchedulePatch,
  type LocalProcessStatus,
  type MentionThread,
  type ProcessTransferState,
  type RunLog,
} from "./mentions.js";
import {
  fetchRemoteProcesses,
  fetchRemoteProcessSummary,
  proxyRemoteProcessConfig,
  proxyRemoteProcessExport,
  proxyRemoteProcessImport,
  type RemoteProcessesChunk,
} from "./remotes.js";
import { slackConfigured } from "./slack.js";

const run = promisify(execFile);

export interface PreflightCheck {
  id: string;
  label: string;
  ok: boolean;
  severity: "error" | "warn";
  detail: string;
}

export interface ProcessPreflight {
  ok: boolean;
  checks: PreflightCheck[];
}

export type HostPreflightMap = Record<ManagedProcessId, ProcessPreflight>;

export interface NodeProcessesPayload {
  hostname: string;
  platform: string;
  config: MentionsConfig;
  hostSpentToday: number;
  runningTotal: number;
  preflight: HostPreflightMap;
  processes: Record<ManagedProcessId, LocalProcessStatus>;
}

export interface NodeProcessSummary {
  enabledIds: ManagedProcessId[];
  runningIds: ManagedProcessId[];
  inScheduleIds: ManagedProcessId[];
}

export interface ProcessTransferPayload {
  schedule: ProcessScheduleConfig;
  mentions: Partial<MentionsConfig>;
  state: ProcessTransferState;
  decisions?: Record<string, Decision>;
}

export interface ProcessMetaDescriptor {
  id: ManagedProcessId;
  name: string;
  shortName: string;
  description: string;
}

export const PROCESS_DESCRIPTORS: Record<ManagedProcessId, ProcessMetaDescriptor> = {
  slack: {
    id: "slack",
    name: "Menciones de Slack",
    shortName: "Slack",
    description:
      "Detecta menciones en canales y DMs, lanza un análisis solo lectura de Claude en el repo y limpia hilos respondidos o reaccionados.",
  },
  prs: {
    id: "prs",
    name: "PRs y Reviews",
    shortName: "PRs",
    description:
      "Revisa con tu checklist PRs pedidos en GitHub (solo listos: no draft, CI verde, mergeable) y PRs pasados por DM, actualizando gates y limpiando resueltos.",
  },
  mirror: {
    id: "mirror",
    name: "Mirror · Sprint y Novedades",
    shortName: "Mirror",
    description:
      "Evalúa candidatas del sprint para el autopilot y detecta novedades (menciones, comentarios, asignaciones y vencimientos próximos).",
  },
  mail: {
    id: "mail",
    name: "Mail y Alertas (Gmail)",
    shortName: "Mail",
    description:
      "Filtra correos relevantes de personas, Docs compartidos y alertas de infra vía Gmail API solo lectura, resumiendo y proponiendo respuestas.",
  },
  notes: {
    id: "notes",
    name: "Notas propias (⌘⇧A)",
    shortName: "Notas",
    description:
      "Enriquece tus notas abiertas con contexto del link (Slack, PR, Mirror o mail), sugiere próximos pasos y detecta cuando ya se resolvieron.",
  },
};

export function isManagedProcessId(raw: string): raw is ManagedProcessId {
  return raw === "slack" || raw === "prs" || raw === "mirror" || raw === "mail" || raw === "notes";
}

export function localHostDisplayName(): string {
  return process.platform === "darwin" ? "Mac (local)" : `${os.hostname()} (local)`;
}

function cliEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
  };
}

async function checkExecutable(binPath: string, fallbackCmd?: string): Promise<{ ok: boolean; resolved: string }> {
  const clean = binPath.trim();
  if (clean !== "") {
    try {
      await fs.access(clean, fsConstants.X_OK);
      return { ok: true, resolved: clean };
    } catch {
      /* fall through to PATH lookup */
    }
  }
  const cmd = fallbackCmd || (clean !== "" && !clean.includes(path.sep) ? clean : "");
  if (cmd !== "") {
    try {
      const { stdout } = await run("which", [cmd], { env: cliEnv(), timeout: 2500 });
      const found = stdout.trim().split("\n")[0]?.trim() ?? "";
      if (found !== "") return { ok: true, resolved: found };
    } catch {
      /* not in PATH */
    }
  }
  return { ok: false, resolved: clean || cmd };
}

async function checkDirExists(dirPath: string): Promise<boolean> {
  const clean = dirPath.trim();
  if (clean === "") return false;
  try {
    return (await fs.stat(clean)).isDirectory();
  } catch {
    return false;
  }
}

async function checkFileExists(filePath: string): Promise<boolean> {
  const clean = filePath.trim();
  if (clean === "") return false;
  try {
    return (await fs.stat(clean)).isFile();
  } catch {
    return false;
  }
}

// Cache `gh auth status` briefly so 5-second UI polling doesn't spawn gh constantly.
let ghAuthCache: { at: number; ok: boolean; detail: string } | null = null;
const GH_AUTH_TTL_MS = 20_000;

onCredentialChanged((key) => {
  if (key === "GH_TOKEN") ghAuthCache = null;
});

async function checkGhAuth(): Promise<{ ok: boolean; detail: string }> {
  if (ghAuthCache !== null && Date.now() - ghAuthCache.at < GH_AUTH_TTL_MS) {
    return { ok: ghAuthCache.ok, detail: ghAuthCache.detail };
  }
  const bin = await checkExecutable("gh", "gh");
  if (!bin.ok) {
    ghAuthCache = { at: Date.now(), ok: false, detail: "CLI `gh` no encontrado en PATH" };
    return { ok: false, detail: ghAuthCache.detail };
  }
  const ghToken = await resolveCredentialValue("GH_TOKEN");
  try {
    const { stdout } = await run("gh", ["api", "user", "-q", ".login"], {
      env: { ...cliEnv(), ...(ghToken !== "" ? { GH_TOKEN: ghToken } : {}) },
      timeout: 4000,
    });
    const login = stdout.trim();
    ghAuthCache = {
      at: Date.now(),
      ok: login !== "",
      detail: login !== "" ? `Autenticado como @${login}` : "gh sin sesión activa",
    };
  } catch {
    ghAuthCache = { at: Date.now(), ok: false, detail: "gh sin autenticar (corré `gh auth login` o cargá GH_TOKEN)" };
  }
  return { ok: ghAuthCache.ok, detail: ghAuthCache.detail };
}

export async function runLocalPreflight(cfg: AppConfig): Promise<HostPreflightMap> {
  const m = cfg.mentions;
  const [claude, slackOk, gh, repoOk, skillOk, mirror, mirrorToken, gmailOk] = await Promise.all([
    checkExecutable(m.claudeBin, "claude"),
    slackConfigured(),
    checkGhAuth(),
    checkDirExists(m.cwd),
    m.prReviewSkill.trim() !== "" ? checkFileExists(m.prReviewSkill) : Promise.resolve(true),
    checkExecutable(m.mirrorBin, "mirror"),
    resolveCredentialValue("MIRROR_TOKEN"),
    gmailConfigured(),
  ]);

  const claudeCheck: PreflightCheck = {
    id: "claude",
    label: "Claude CLI",
    ok: claude.ok,
    severity: "error",
    detail: claude.ok ? claude.resolved : `No se encontró \`claude\` (esperado en ${m.claudeBin})`,
  };
  const slackCheckErr: PreflightCheck = {
    id: "slackToken",
    label: "Token de Slack",
    ok: slackOk,
    severity: "error",
    detail: slackOk ? "SLACK_USER_TOKEN configurado" : "Falta SLACK_USER_TOKEN (configuralo en Ajustes → Credenciales)",
  };
  const slackCheckWarn: PreflightCheck = {
    id: "slackToken",
    label: "Token de Slack (DMs de PR)",
    ok: slackOk,
    severity: "warn",
    detail: slackOk
      ? "SLACK_USER_TOKEN configurado"
      : "Sin token de Slack: solo limpia PRs en GitHub, no lee PRs pasados por DM",
  };
  const ghCheck: PreflightCheck = {
    id: "gh",
    label: "GitHub CLI (gh)",
    ok: gh.ok,
    severity: "error",
    detail: gh.detail,
  };
  const repoCheck: PreflightCheck = {
    id: "cwd",
    label: "Repo de trabajo",
    ok: repoOk,
    severity: "error",
    detail: repoOk ? m.cwd : `No existe el directorio ${m.cwd}`,
  };
  const skillCheck: PreflightCheck = {
    id: "prReviewSkill",
    label: "Skill pr-review",
    ok: skillOk,
    severity: "warn",
    detail:
      m.prReviewSkill.trim() === ""
        ? "Sin skill configurado (usa prompt base)"
        : skillOk
          ? m.prReviewSkill
          : `No se encontró ${m.prReviewSkill}`,
  };
  const mirrorCheck: PreflightCheck = {
    id: "mirror",
    label: "Mirror CLI",
    ok: mirror.ok,
    severity: "error",
    detail: mirror.ok ? mirror.resolved : `No se encontró \`mirror\` (esperado en ${m.mirrorBin})`,
  };
  const mirrorTokenCheck: PreflightCheck = {
    id: "mirrorToken",
    label: "Token de Mirror",
    ok: mirrorToken !== "",
    severity: "error",
    detail:
      mirrorToken !== ""
        ? "MIRROR_TOKEN configurado"
        : "Falta MIRROR_TOKEN (configuralo o copialo desde Mac en Ajustes → Credenciales)",
  };
  const gmailCheck: PreflightCheck = {
    id: "gmailAuth",
    label: "Gmail OAuth (solo lectura)",
    ok: gmailOk,
    severity: "error",
    detail: gmailOk
      ? "GMAIL_OAUTH_JSON configurado"
      : "Falta GMAIL_OAUTH_JSON (conectalo o copialo desde Mac en Ajustes → Credenciales)",
  };
  const ghWarnCheck: PreflightCheck = {
    ...ghCheck,
    severity: "warn",
  };

  const build = (checks: PreflightCheck[]): ProcessPreflight => ({
    ok: checks.every((c) => c.ok || c.severity === "warn"),
    checks,
  });

  return {
    slack: build([claudeCheck, slackCheckErr, repoCheck]),
    prs: build([claudeCheck, ghCheck, repoCheck, slackCheckWarn, skillCheck]),
    mirror: build([claudeCheck, mirrorCheck, mirrorTokenCheck, repoCheck]),
    mail: build([claudeCheck, gmailCheck, repoCheck]),
    notes: build([claudeCheck, repoCheck, slackCheckWarn, ghWarnCheck]),
  };
}

export async function getLocalProcessesPayload(): Promise<NodeProcessesPayload> {
  const cfg = await loadAppConfig();
  const [preflight, slack, prs, mirror, mail, notes] = await Promise.all([
    runLocalPreflight(cfg),
    localProcessStatus("slack"),
    localProcessStatus("prs"),
    localProcessStatus("mirror"),
    localProcessStatus("mail"),
    localProcessStatus("notes"),
  ]);
  const { liveCount } = runningProcessesSummary();
  return {
    hostname: os.hostname(),
    platform: process.platform,
    config: cfg.mentions,
    hostSpentToday: slack.hostSpentToday,
    runningTotal: liveCount,
    preflight,
    processes: { slack, prs, mirror, mail, notes },
  };
}

export async function getLocalProcessSummary(): Promise<NodeProcessSummary> {
  const [cfg, slack, prs, mirror, mail, notes] = await Promise.all([
    loadAppConfig(),
    localProcessStatus("slack"),
    localProcessStatus("prs"),
    localProcessStatus("mirror"),
    localProcessStatus("mail"),
    localProcessStatus("notes"),
  ]);
  const statuses: Record<ManagedProcessId, LocalProcessStatus> = { slack, prs, mirror, mail, notes };
  return {
    enabledIds: MANAGED_PROCESS_IDS.filter((id) => cfg.processes.schedules[id].enabled),
    runningIds: MANAGED_PROCESS_IDS.filter((id) => statuses[id].running > 0 || statuses[id].ticking),
    inScheduleIds: MANAGED_PROCESS_IDS.filter(
      (id) => cfg.processes.schedules[id].enabled && statuses[id].inSchedule
    ),
  };
}

export async function getExternalTriageView() {
  const report = await loadReport();
  return {
    id: "triage" as const,
    name: "Barrido horario (Claude)",
    description:
      "Rutina externa de Claude Desktop que genera inbox.json con mail, PRs solicitados y notas. Próxima iteración: proceso gestionado por agent-board.",
    mode: "external" as const,
    hostId: "local" as const,
    hostName: localHostDisplayName(),
    generatedAt: report.generatedAt,
    nextRunAt: report.nextRunAt,
    itemCount: report.items.length,
    sourcesDown: report.sourcesDown,
  };
}

// Only OS-independent fields are copied across hosts when migrating a process, so Mac paths
// (/Users/...) never clobber Linux paths (/home/...) on Noxi.
const PORTABLE_MENTIONS_KEYS: (keyof MentionsConfig)[] = [
  "lookbackHours",
  "userId",
  "model",
  "maxConcurrent",
  "maxBudgetUsd",
  "maxDailyUsd",
  "sessionTimeoutMin",
  "ignoredChannels",
  "ignoredUsers",
  "includeDms",
  "allowedTools",
  "disallowedTools",
  "extraInstructions",
  "prRepoOwner",
  "prBaseBranch",
  "prApproveAuthors",
  "prMaxLinksPerMessage",
  "prReviewRequestedEnabled",
  "prMaxReviewsPerTick",
  "issueQuery",
  "mirrorUserId",
  "mirrorUpdatesEnabled",
  "mirrorDueWindowDays",
  "mailLookbackDays",
  "mailIgnoredSenders",
];

export function extractPortableMentionsConfig(cfg: MentionsConfig): Partial<MentionsConfig> {
  const out: Partial<MentionsConfig> = {};
  const rec = out as Record<string, unknown>;
  const src = cfg as unknown as Record<string, unknown>;
  for (const k of PORTABLE_MENTIONS_KEYS) {
    const v = src[k];
    rec[k] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

export async function exportLocalProcessTransfer(id: ManagedProcessId): Promise<ProcessTransferPayload> {
  const [cfg, state, decisions] = await Promise.all([
    loadAppConfig(),
    exportProcessState(id),
    decisionsForProcess(id),
  ]);
  return {
    schedule: { ...cfg.processes.schedules[id], days: [...cfg.processes.schedules[id].days] },
    mentions: extractPortableMentionsConfig(cfg.mentions),
    state,
    ...(Object.keys(decisions).length > 0 ? { decisions } : {}),
  };
}

export async function applyLocalProcessConfig(
  id: ManagedProcessId,
  body: { schedule?: unknown; mentions?: unknown }
): Promise<{ ok: true; status: LocalProcessStatus; config: MentionsConfig } | { ok: false; error: string }> {
  const cur = await loadAppConfig();
  let nextSchedule = cur.processes.schedules[id];
  if (body.schedule !== undefined) {
    const res = sanitizeSchedulePatch(id, cur.processes.schedules[id], body.schedule);
    if (!res.ok) return res;
    nextSchedule = { ...nextSchedule, ...res.patch };
  }
  let nextMentions = cur.mentions;
  if (body.mentions !== undefined) {
    const res = sanitizeMentionsPatch(cur.mentions, body.mentions);
    if (!res.ok) return res;
    nextMentions = { ...nextMentions, ...res.patch };
  }

  // Keep legacy MentionsConfig flags loosely aligned so older readers remain consistent.
  const syncedMentions: MentionsConfig = {
    ...nextMentions,
    ...(id === "slack"
      ? {
          enabled: nextSchedule.enabled,
          intervalSec: nextSchedule.intervalSec,
          fromHour: nextSchedule.fromHour,
          toHour: nextSchedule.toHour,
        }
      : {}),
    ...(id === "prs" ? { prReviewEnabled: nextSchedule.enabled } : {}),
    ...(id === "mirror"
      ? {
          issueReviewEnabled: nextSchedule.enabled,
          issueIntervalMin: Math.max(1, Math.round(nextSchedule.intervalSec / 60)),
        }
      : {}),
  };

  const saved = await saveAppConfig({
    mentions: syncedMentions,
    processes: {
      ...cur.processes,
      schedules: {
        ...cur.processes.schedules,
        [id]: nextSchedule,
      },
    },
  });
  await onProcessConfigUpdated(id);
  return { ok: true, status: await localProcessStatus(id), config: saved.mentions };
}

export async function importLocalProcessTransfer(
  id: ManagedProcessId,
  payload: Partial<ProcessTransferPayload>
): Promise<{ ok: true; status: LocalProcessStatus; config: MentionsConfig } | { ok: false; error: string }> {
  const portable: Partial<MentionsConfig> = {};
  if (payload.mentions && typeof payload.mentions === "object") {
    const src = payload.mentions as Record<string, unknown>;
    const dst = portable as Record<string, unknown>;
    for (const k of PORTABLE_MENTIONS_KEYS) {
      if (k in src) dst[k] = src[k];
    }
  }
  const applied = await applyLocalProcessConfig(id, {
    ...(payload.schedule !== undefined ? { schedule: payload.schedule } : {}),
    ...(Object.keys(portable).length > 0 ? { mentions: portable } : {}),
  });
  if (!applied.ok) return applied;
  if (payload.state && typeof payload.state === "object") {
    await importProcessState(id, payload.state);
  }
  if (payload.decisions && typeof payload.decisions === "object") {
    await importProcessDecisions(payload.decisions);
  }
  return { ok: true, status: await localProcessStatus(id), config: applied.config };
}

export interface HubHostInfo {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  platform: string;
  hostname: string;
  error?: string;
  hostSpentToday: number;
  maxDailyUsd: number;
  runningTotal: number;
  preflight?: HostPreflightMap;
}

export interface HubProcessView {
  id: ManagedProcessId;
  name: string;
  shortName: string;
  description: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  hostError?: string;
  configured: boolean;
  preflight: ProcessPreflight;
  schedule: ProcessScheduleConfig;
  config: MentionsConfig;
  paused: boolean;
  inSchedule: boolean;
  ticking: boolean;
  lastTickAt: string;
  nextTickAt: string;
  running: number;
  queued: number;
  spentToday: number;
  hostSpentToday: number;
  threads: MentionThread[];
  runs: RunLog[];
}

export interface HubProcessesOverview {
  hosts: HubHostInfo[];
  processes: HubProcessView[];
  external: Awaited<ReturnType<typeof getExternalTriageView>>[];
}

export function resolveProcessHost(
  cfg: AppConfig,
  id: ManagedProcessId
): { isLocal: true; hostId: "local"; hostName: string } | { isLocal: false; hostId: string; hostName: string; remote?: RemoteHostConfig } {
  const hostId = cfg.processes.hosts[id] || "local";
  if (hostId === "local") {
    return { isLocal: true, hostId: "local", hostName: localHostDisplayName() };
  }
  const remote = cfg.remotes.find((r) => r.id === hostId && r.enabled);
  return {
    isLocal: false,
    hostId,
    hostName: remote?.name ?? hostId,
    remote,
  };
}

export async function getHubProcessesOverview(cfg?: AppConfig): Promise<HubProcessesOverview> {
  const appCfg = cfg ?? (await loadAppConfig());
  const enabledRemotes = appCfg.remotes.filter((r) => r.enabled);
  const [localPayload, triage, ...remoteChunks] = await Promise.all([
    getLocalProcessesPayload(),
    getExternalTriageView(),
    ...enabledRemotes.map((r) => fetchRemoteProcesses(r)),
  ]);

  const remoteById = new Map<string, RemoteProcessesChunk>(remoteChunks.map((c) => [c.id, c]));

  const hosts: HubHostInfo[] = [
    {
      id: "local",
      name: localHostDisplayName(),
      isLocal: true,
      online: true,
      platform: localPayload.platform,
      hostname: localPayload.hostname,
      hostSpentToday: localPayload.hostSpentToday,
      maxDailyUsd: localPayload.config.maxDailyUsd,
      runningTotal: localPayload.runningTotal,
      preflight: localPayload.preflight,
    },
    ...enabledRemotes.map((r) => {
      const chunk = remoteById.get(r.id);
      const p = chunk?.payload;
      return {
        id: r.id,
        name: r.name,
        isLocal: false,
        online: Boolean(chunk?.online && p),
        platform: p?.platform ?? "",
        hostname: p?.hostname ?? "",
        ...(chunk?.error ? { error: chunk.error } : {}),
        hostSpentToday: p?.hostSpentToday ?? 0,
        maxDailyUsd: p?.config.maxDailyUsd ?? appCfg.mentions.maxDailyUsd,
        runningTotal: p?.runningTotal ?? 0,
        ...(p?.preflight ? { preflight: p.preflight } : {}),
      };
    }),
  ];

  const processes: HubProcessView[] = MANAGED_PROCESS_IDS.map((id) => {
    const desc = PROCESS_DESCRIPTORS[id];
    const resolved = resolveProcessHost(appCfg, id);
    if (resolved.isLocal) {
      const st = localPayload.processes[id];
      const pf = localPayload.preflight[id];
      return {
        id,
        name: desc.name,
        shortName: desc.shortName,
        description: desc.description,
        hostId: "local",
        hostName: resolved.hostName,
        hostOnline: true,
        configured: pf.ok,
        preflight: pf,
        schedule: st.schedule,
        config: localPayload.config,
        paused: st.paused,
        inSchedule: st.inSchedule,
        ticking: st.ticking,
        lastTickAt: st.lastTickAt,
        nextTickAt: st.nextTickAt,
        running: st.running,
        queued: st.queued,
        spentToday: st.spentToday,
        hostSpentToday: localPayload.hostSpentToday,
        threads: st.threads,
        runs: st.runs,
      };
    }

    const chunk = remoteById.get(resolved.hostId);
    const p = chunk?.payload;
    if (chunk?.online && p && p.processes?.[id]) {
      const st = p.processes[id];
      const pf = p.preflight[id];
      return {
        id,
        name: desc.name,
        shortName: desc.shortName,
        description: desc.description,
        hostId: resolved.hostId,
        hostName: resolved.hostName,
        hostOnline: true,
        configured: pf.ok,
        preflight: pf,
        schedule: st.schedule,
        config: p.config,
        paused: st.paused,
        inSchedule: st.inSchedule,
        ticking: st.ticking,
        lastTickAt: st.lastTickAt,
        nextTickAt: st.nextTickAt,
        running: st.running,
        queued: st.queued,
        spentToday: st.spentToday,
        hostSpentToday: p.hostSpentToday,
        threads: st.threads,
        runs: st.runs,
      };
    }

    const fallbackSched = appCfg.processes.schedules[id];
    return {
      id,
      name: desc.name,
      shortName: desc.shortName,
      description: desc.description,
      hostId: resolved.hostId,
      hostName: resolved.hostName,
      hostOnline: false,
      hostError:
        chunk?.error ??
        (resolved.remote === undefined
          ? "Servidor remoto deshabilitado o eliminado"
          : "No se pudo conectar con el servidor remoto"),
      configured: false,
      preflight: { ok: false, checks: [] },
      schedule: fallbackSched,
      config: appCfg.mentions,
      paused: !fallbackSched.enabled,
      inSchedule: false,
      ticking: false,
      lastTickAt: "",
      nextTickAt: "",
      running: 0,
      queued: 0,
      spentToday: 0,
      hostSpentToday: 0,
      threads: [],
      runs: [],
    };
  });

  return { hosts, processes, external: [triage] };
}

export type SwitchHostResult =
  | { ok: true; overview: HubProcessesOverview }
  | { ok: false; status: number; error: string; preflight?: ProcessPreflight };

export async function switchProcessHost(
  id: ManagedProcessId,
  targetHostId: string,
  opts: { force?: boolean } = {}
): Promise<SwitchHostResult> {
  const cfg = await loadAppConfig();
  const cleanTarget = targetHostId.trim() || "local";
  const curHostId = cfg.processes.hosts[id] || "local";

  if (cleanTarget === curHostId) {
    return { ok: true, overview: await getHubProcessesOverview(cfg) };
  }

  let targetRemote: RemoteHostConfig | undefined;
  let targetPreflight: ProcessPreflight;

  if (cleanTarget === "local") {
    const local = await getLocalProcessesPayload();
    targetPreflight = local.preflight[id];
  } else {
    targetRemote = cfg.remotes.find((r) => r.id === cleanTarget && r.enabled);
    if (!targetRemote) {
      return { ok: false, status: 404, error: `Servidor remoto no encontrado o deshabilitado: ${cleanTarget}` };
    }
    const remoteChunk = await fetchRemoteProcesses(targetRemote, 6000);
    if (!remoteChunk.online || !remoteChunk.payload) {
      return {
        ok: false,
        status: 502,
        error: remoteChunk.error || `No se pudo conectar con ${targetRemote.name}`,
      };
    }
    targetPreflight = remoteChunk.payload.preflight[id];
  }

  if (!targetPreflight.ok && !opts.force) {
    const missing = targetPreflight.checks
      .filter((c) => !c.ok && c.severity === "error")
      .map((c) => c.label)
      .join(", ");
    return {
      ok: false,
      status: 409,
      error: `Faltan requisitos en el destino (${missing}). Configuralos primero o forzá el cambio.`,
      preflight: targetPreflight,
    };
  }

  // 1. Export portable config + schedule + cursor from current owner (best-effort if offline).
  const curRemote = curHostId !== "local" ? cfg.remotes.find((r) => r.id === curHostId && r.enabled) : undefined;
  let transfer: ProcessTransferPayload;
  if (curHostId === "local") {
    transfer = await exportLocalProcessTransfer(id);
  } else if (curRemote) {
    transfer = await proxyRemoteProcessExport(curRemote, id).catch(() => exportLocalProcessTransfer(id));
  } else {
    transfer = await exportLocalProcessTransfer(id);
  }

  // 2. Import onto destination (keeping destination's OS paths intact).
  if (cleanTarget === "local") {
    const res = await importLocalProcessTransfer(id, transfer);
    if (!res.ok) return { ok: false, status: 400, error: res.error };
  } else if (targetRemote) {
    try {
      await proxyRemoteProcessImport(targetRemote, id, transfer);
    } catch (e) {
      return { ok: false, status: 502, error: `No se pudo transferir al servidor remoto: ${(e as Error).message}` };
    }
  }

  // 3. Pause on previous owner so both hosts never run the same process concurrently.
  if (curHostId === "local") {
    await applyLocalProcessConfig(id, { schedule: { enabled: false } }).catch(() => undefined);
  } else if (curRemote) {
    await proxyRemoteProcessConfig(curRemote, id, { schedule: { enabled: false } }).catch(() => undefined);
  }

  // 4. Persist new owner on Hub.
  const latest = await loadAppConfig();
  const saved = await saveAppConfig({
    processes: {
      ...latest.processes,
      hosts: {
        ...latest.processes.hosts,
        [id]: cleanTarget,
      },
    },
  });

  return { ok: true, overview: await getHubProcessesOverview(saved) };
}

export interface RemoteActiveProcessesInfo {
  assigned: { id: ManagedProcessId; name: string }[];
  enabled: { id: ManagedProcessId; name: string }[];
  running: { id: ManagedProcessId; name: string }[];
}

export async function getActiveProcessesForRemote(
  cfg: AppConfig,
  remote: RemoteHostConfig
): Promise<RemoteActiveProcessesInfo> {
  const assignedIds = MANAGED_PROCESS_IDS.filter((id) => cfg.processes.hosts[id] === remote.id);
  const toRef = (id: ManagedProcessId) => ({ id, name: PROCESS_DESCRIPTORS[id].shortName });
  if (assignedIds.length === 0) {
    return { assigned: [], enabled: [], running: [] };
  }
  const summary = await fetchRemoteProcessSummary(remote);
  if (!summary) {
    return { assigned: assignedIds.map(toRef), enabled: [], running: [] };
  }
  return {
    assigned: assignedIds.map(toRef),
    enabled: assignedIds.filter((id) => summary.enabledIds.includes(id)).map(toRef),
    running: assignedIds.filter((id) => summary.runningIds.includes(id)).map(toRef),
  };
}
