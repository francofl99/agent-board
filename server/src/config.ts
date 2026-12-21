import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface RemoteHostConfig {
  id: string; // stable slug, e.g. "pop-os"
  name: string; // display name shown in badges & pickers
  url: string; // base URL of the remote agent-board node (e.g. "https://pop-os.tail....ts.net:8443")
  token: string; // Bearer token of the remote node
  sshHost: string; // optional SSH target for opening sessions/tmux from Mac (e.g. "user@pop-os")
  enabled: boolean;
}

export type ManagedProcessId = "slack" | "prs" | "mirror" | "mail" | "notes";
export const MANAGED_PROCESS_IDS: readonly ManagedProcessId[] = [
  "slack",
  "prs",
  "mirror",
  "mail",
  "notes",
];

export interface ProcessScheduleConfig {
  enabled: boolean;
  intervalSec: number;
  fromHour: number;
  toHour: number;
  days: number[]; // 0 = Sun, 1 = Mon, ..., 6 = Sat
}

export interface ProcessesConfig {
  hosts: Record<ManagedProcessId, string>; // "local" | remoteHost.id
  schedules: Record<ManagedProcessId, ProcessScheduleConfig>;
}

export interface AppConfig {
  claudeProjectsDir: string;
  claudeSessionsDir: string; // live process registry
  codexDir: string;
  codexIndexFile: string;
  antigravityDir: string;
  refreshMs: number;
  fleetWindowHours: number; // how far back a dead session still shows in Fleet
  timeWindowDays: number; // how far back the Clockify-style time report scans transcripts
  timeGapMinutes: number; // inactivity gap that splits a session into separate time blocks
  port: number;
  theme: string; // a theme id, or "auto" to follow the system appearance
  linkBrowser: LinkBrowser;
  autopilot: Autopilot;
  dispatch: DispatchConfig;
  mentions: MentionsConfig;
  processes: ProcessesConfig;
  calendar: CalendarConfig;
  remotes: RemoteHostConfig[];
}

export interface CalendarConfig {
  clientId: string;
  clientSecret: string;
  calendarId: string; // default "primary"
  defaultProject: string; // default "Reuniones"
  historyDays: number; // default 180 (~6 months)
  autoSyncMinutes: number; // default 10
}

// Remote mobile dispatch (PWA over Tailscale) + provider CLI binaries & project catalogs.
export interface DispatchConfig {
  mobileToken: string; // Bearer token for remote Tailscale requests; AGENT_BOARD_TOKEN env overrides
  tailscalePort: number; // HTTPS port exposed via `tailscale serve --bg --https=<port>`
  tmuxBin: string;
  claudeBin: string;
  codexBin: string;
  antigravityBin: string;
  claudePresetsFile: string;
  antigravityProjectsDir: string;
  codexGlobalStateFile: string;
}

// Slack mention watcher: each mention of userId starts a read-only `claude -p` analysis in cwd.
export interface MentionsConfig {
  enabled: boolean; // false = paused; a manual run still works
  intervalSec: number;
  lookbackHours: number; // first run only: how far back to look
  userId: string;
  cwd: string;
  claudeBin: string;
  model: string;
  maxConcurrent: number;
  maxBudgetUsd: number;
  fromHour: number;
  toHour: number;
  weekdaysOnly: boolean;
  ignoredChannels: string[];
  // Slack search does not flag app messages: apps that post as users are ignored by id or name.
  ignoredUsers: string[];
  // Also watch 1-on-1 DMs (`is:dm`) that don't carry an explicit <@userId> mention.
  includeDms: boolean;
  maxDailyUsd: number; // no new session starts once today's analyses cost this much
  sessionTimeoutMin: number;
  allowedTools: string[];
  disallowedTools: string[];
  extraInstructions: string;
  // PRs that someone sends you by DM or requests your review on GitHub: reviewed by a session, approvable with one click.
  prReviewEnabled: boolean;
  prReviewRequestedEnabled: boolean;
  prMaxReviewsPerTick: number;
  prRepoOwner: string;
  prBaseBranch: string; // only review-requested PRs targeting this base branch (empty = any)
  prApproveAuthors: string[]; // GitHub logins whose PRs can get the Approve button
  prReviewSkill: string;
  prReviewAddDirs: string[];
  prMaxLinksPerMessage: number; // more PR links than this in one DM reads as a digest, not a request
  // Mirror sprint tasks analysed as autopilot candidates + issue novelties/due dates.
  issueReviewEnabled: boolean;
  issueIntervalMin: number;
  issueQuery: string; // LQL for your not-started tasks of the active sprint
  issueAddDirs: string[];
  mirrorBin: string;
  mirrorUserId: string;
  mirrorUpdatesEnabled: boolean;
  mirrorDueWindowDays: number;
  autopilotStateFiles: string[]; // the autopilot's state.json files: .processed[KEY] marks a launched task
  autopilotRunsDirs: string[]; // its runs/<YYYYMMDD-HHMM>/triage.json: what the last run discarded and why
  // Gmail + Infra alerts watcher.
  mailLookbackDays: number;
  mailIgnoredSenders: string[];
}

// What the Bandeja's launch button runs, in a new terminal tab.
export interface Autopilot {
  cwd: string;
  command: string;
}

// Empty profileDirectory hands links to macOS, which picks whichever profile was used last.
export interface LinkBrowser {
  app: string;
  profileDirectory: string;
}

// AGENT_BOARD_DIR gives a board under test its own state, next to the installed one.
export const CONFIG_DIR = process.env.AGENT_BOARD_DIR?.trim() || path.join(os.homedir(), ".agent-board");
const CONFIG_FILE = path.join(CONFIG_DIR, "app.json");

export function defaultDispatchConfig(): DispatchConfig {
  const home = os.homedir();
  const isLinux = process.platform === "linux";
  return {
    mobileToken: "",
    tailscalePort: 8443,
    tmuxBin: isLinux ? "/usr/bin/tmux" : "/opt/homebrew/bin/tmux",
    claudeBin: path.join(home, ".local", "bin", "claude"),
    codexBin: isLinux ? path.join(home, ".local", "bin", "codex") : "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    antigravityBin: isLinux ? path.join(home, ".local", "bin", "agy") : "/Applications/Gemini.app/Contents/Helpers/agy",
    claudePresetsFile: path.join(home, "Library", "Application Support", "Claude", "ccd-session-presets.json"),
    antigravityProjectsDir: path.join(home, ".gemini", "config", "projects"),
    codexGlobalStateFile: path.join(home, ".codex", ".codex-global-state.json"),
  };
}

const SLACK_MCP = "mcp__claude_ai_Slack__";

export function defaultMentionsConfig(): MentionsConfig {
  const home = os.homedir();
  return {
    enabled: false,
    intervalSec: 60,
    lookbackHours: 2,
    userId: "U01JLASEE07",
    cwd: path.join(home, "Projects", "Picallex", "picallex"),
    claudeBin: path.join(home, ".local", "bin", "claude"),
    model: "",
    maxConcurrent: 2,
    maxBudgetUsd: 2,
    fromHour: 9,
    toHour: 19,
    weekdaysOnly: true,
    ignoredChannels: [
      "whatsapp-api-communication-logs",
      "notifications",
      "pcx-wpp-qr-debug",
      "pcx-pull-requests",
    ],
    ignoredUsers: ["U04HWVD9UQ6", "github", "rocky console"],
    includeDms: true,
    maxDailyUsd: 10,
    sessionTimeoutMin: 20,
    allowedTools: [
      "Read",
      "Grep",
      "Glob",
      "Bash(git log:*)",
      "Bash(git show:*)",
      "Bash(git grep:*)",
      "Bash(git diff:*)",
      "Bash(gh pr view:*)",
      "Bash(gh pr diff:*)",
      `${SLACK_MCP}slack_read_thread`,
      `${SLACK_MCP}slack_read_channel`,
      `${SLACK_MCP}slack_search_public_and_private`,
      `${SLACK_MCP}slack_read_user_profile`,
    ],
    disallowedTools: [
      "Edit",
      "Write",
      "NotebookEdit",
      `${SLACK_MCP}slack_send_message`,
      `${SLACK_MCP}slack_send_message_draft`,
      `${SLACK_MCP}slack_schedule_message`,
    ],
    extraInstructions: "",
    prReviewEnabled: true,
    prReviewRequestedEnabled: true,
    prMaxReviewsPerTick: 3,
    prRepoOwner: "picallex",
    prBaseBranch: "master",
    prApproveAuthors: [],
    prReviewSkill: path.join(home, "Projects", "franco-harness", ".agents", "skills", "pr-review", "SKILL.md"),
    prReviewAddDirs: [path.join(home, "Projects", "franco-harness")],
    prMaxLinksPerMessage: 3,
    issueReviewEnabled: true,
    issueIntervalMin: 30,
    issueQuery:
      "assignee = me AND sprint = currentSprint() AND statusCategory = todo AND type not in (Subtask, Epic) ORDER BY priority DESC",
    issueAddDirs: [path.join(home, "Projects")],
    mirrorBin: path.join(home, ".local", "bin", "mirror"),
    mirrorUserId: "01a1fa5d-d91d-73a8-a49c-542cf206c512",
    mirrorUpdatesEnabled: true,
    mirrorDueWindowDays: 14,
    autopilotStateFiles: [
      path.join(home, ".claude", "jira-autopilot", "state.json"),
      path.join(home, ".claude", "scheduled-tasks", "jira-autopilot", "state.json"),
    ],
    autopilotRunsDirs: [
      path.join(home, ".claude", "jira-autopilot", "runs"),
      path.join(home, ".claude", "scheduled-tasks", "jira-autopilot", "runs"),
    ],
    mailLookbackDays: 3,
    mailIgnoredSenders: [],
  };
}

export function defaultCalendarConfig(): CalendarConfig {
  return {
    clientId: "",
    clientSecret: "",
    calendarId: "primary",
    defaultProject: "Reuniones",
    historyDays: 180,
    autoSyncMinutes: 10,
  };
}

export const WEEKDAYS = [1, 2, 3, 4, 5];
export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export function normalizeProcessDays(raw: unknown, fallback: number[] = WEEKDAYS): number[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<number>();
  for (const v of raw) {
    const n = typeof v === "number" ? Math.round(v) : Number.NaN;
    if (Number.isInteger(n) && n >= 0 && n <= 6) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

export function defaultProcessesConfig(mentions: MentionsConfig = defaultMentionsConfig()): ProcessesConfig {
  const days = mentions.weekdaysOnly ? [...WEEKDAYS] : [...ALL_DAYS];
  const baseInterval = Math.max(15, Math.round(mentions.intervalSec || 60));
  const mirrorInterval = Math.max(60, Math.round((mentions.issueIntervalMin || 30) * 60));
  return {
    hosts: {
      slack: "local",
      prs: "local",
      mirror: "local",
      mail: "local",
      notes: "local",
    },
    schedules: {
      slack: {
        enabled: Boolean(mentions.enabled),
        intervalSec: baseInterval,
        fromHour: mentions.fromHour,
        toHour: mentions.toHour,
        days: [...days],
      },
      prs: {
        enabled: Boolean(mentions.enabled && mentions.prReviewEnabled),
        intervalSec: baseInterval,
        fromHour: mentions.fromHour,
        toHour: mentions.toHour,
        days: [...days],
      },
      mirror: {
        enabled: Boolean(mentions.enabled && mentions.issueReviewEnabled),
        intervalSec: mirrorInterval,
        fromHour: mentions.fromHour,
        toHour: mentions.toHour,
        days: [...days],
      },
      mail: {
        enabled: false,
        intervalSec: 900,
        fromHour: mentions.fromHour,
        toHour: mentions.toHour,
        days: [...days],
      },
      notes: {
        enabled: false,
        intervalSec: 300,
        fromHour: mentions.fromHour,
        toHour: mentions.toHour,
        days: [...days],
      },
    },
  };
}

function normalizeSchedule(
  raw: Partial<ProcessScheduleConfig> | undefined,
  fallback: ProcessScheduleConfig,
  minIntervalSec: number
): ProcessScheduleConfig {
  if (!raw || typeof raw !== "object") return { ...fallback, days: [...fallback.days] };
  const fromHour =
    typeof raw.fromHour === "number" && Number.isFinite(raw.fromHour)
      ? Math.max(0, Math.min(23, Math.round(raw.fromHour)))
      : fallback.fromHour;
  const toHourRaw =
    typeof raw.toHour === "number" && Number.isFinite(raw.toHour)
      ? Math.max(1, Math.min(24, Math.round(raw.toHour)))
      : fallback.toHour;
  const toHour = toHourRaw > fromHour ? toHourRaw : Math.min(24, fromHour + 1);
  const intervalSec =
    typeof raw.intervalSec === "number" && Number.isFinite(raw.intervalSec)
      ? Math.max(minIntervalSec, Math.round(raw.intervalSec))
      : fallback.intervalSec;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
    intervalSec,
    fromHour,
    toHour,
    days: raw.days !== undefined ? normalizeProcessDays(raw.days, fallback.days) : [...fallback.days],
  };
}

function normalizeProcesses(
  raw: Partial<ProcessesConfig> | undefined,
  mentions: MentionsConfig
): ProcessesConfig {
  const derived = defaultProcessesConfig(mentions);
  if (!raw || typeof raw !== "object") return derived;
  const hostsRaw = (raw.hosts && typeof raw.hosts === "object" ? raw.hosts : {}) as Partial<Record<ManagedProcessId, unknown>>;
  const schedRaw = (raw.schedules && typeof raw.schedules === "object" ? raw.schedules : {}) as Partial<
    Record<ManagedProcessId, Partial<ProcessScheduleConfig>>
  >;
  const hostOf = (id: ManagedProcessId) => {
    const v = hostsRaw[id];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : derived.hosts[id];
  };
  return {
    hosts: {
      slack: hostOf("slack"),
      prs: hostOf("prs"),
      mirror: hostOf("mirror"),
      mail: hostOf("mail"),
      notes: hostOf("notes"),
    },
    schedules: {
      slack: normalizeSchedule(schedRaw.slack, derived.schedules.slack, 15),
      prs: normalizeSchedule(schedRaw.prs, derived.schedules.prs, 15),
      mirror: normalizeSchedule(schedRaw.mirror, derived.schedules.mirror, 60),
      mail: normalizeSchedule(schedRaw.mail, derived.schedules.mail, 60),
      notes: normalizeSchedule(schedRaw.notes, derived.schedules.notes, 30),
    },
  };
}

export function defaultConfig(): AppConfig {
  const home = os.homedir();
  const mentions = defaultMentionsConfig();
  return {
    claudeProjectsDir: path.join(home, ".claude", "projects"),
    claudeSessionsDir: path.join(home, ".claude", "sessions"),
    codexDir: path.join(home, ".codex", "sessions"),
    codexIndexFile: path.join(home, ".codex", "session_index.jsonl"),
    antigravityDir: path.join(home, ".gemini", "antigravity"),
    refreshMs: 5000,
    fleetWindowHours: 24,
    timeWindowDays: 30,
    timeGapMinutes: 15,
    port: 4319,
    theme: "auto",
    linkBrowser: { app: "Brave Browser", profileDirectory: "" },
    autopilot: { cwd: path.join(home, "Projects", "Picallex", "picallex"), command: "claude '/jira-autopilot'" },
    dispatch: defaultDispatchConfig(),
    mentions,
    processes: defaultProcessesConfig(mentions),
    calendar: defaultCalendarConfig(),
    remotes: [],
  };
}

// Antigravity stores desktop sessions under ~/.gemini/antigravity and standalone CLI
// sessions under ~/.gemini/antigravity-cli. Scanning both ensures CLI-only hosts
// (like Linux servers) and mixed macOS machines work without manual path tweaks.
export function antigravityDirs(cfg: AppConfig): string[] {
  const dirs = new Set<string>();
  const primary = cfg.antigravityDir?.trim();
  if (primary) dirs.add(primary);
  const cliDir = path.join(os.homedir(), ".gemini", "antigravity-cli");
  dirs.add(cliDir);
  return [...dirs];
}

function normalizeRemotes(raw: unknown): RemoteHostConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteHostConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Partial<RemoteHostConfig>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const url = typeof r.url === "string" ? r.url.trim().replace(/\/+$/, "") : "";
    if (!id || !url || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: (typeof r.name === "string" && r.name.trim() !== "" ? r.name.trim() : id),
      url,
      token: typeof r.token === "string" ? r.token.trim() : "",
      sshHost: typeof r.sshHost === "string" ? r.sshHost.trim() : "",
      enabled: r.enabled !== false,
    });
  }
  return out;
}

export async function loadAppConfig(): Promise<AppConfig> {
  const defaults = defaultConfig();
  const raw = await fs.readFile(CONFIG_FILE, "utf8").catch(() => "");
  if (raw === "") return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    const mentions = { ...defaults.mentions, ...(parsed.mentions ?? {}) };
    return {
      ...defaults,
      ...parsed,
      dispatch: { ...defaults.dispatch, ...(parsed.dispatch ?? {}) },
      mentions,
      processes: normalizeProcesses(parsed.processes, mentions),
      calendar: { ...defaults.calendar, ...(parsed.calendar ?? {}) },
      remotes: normalizeRemotes(parsed.remotes),
    };
  } catch {
    return defaults;
  }
}

export async function saveAppConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
  const cur = await loadAppConfig();
  const nextMentions = { ...cur.mentions, ...(patch.mentions ?? {}) };
  const mergedProcessesRaw: Partial<ProcessesConfig> = patch.processes
    ? {
        hosts: { ...cur.processes.hosts, ...(patch.processes.hosts ?? {}) },
        schedules: {
          slack: { ...cur.processes.schedules.slack, ...(patch.processes.schedules?.slack ?? {}) },
          prs: { ...cur.processes.schedules.prs, ...(patch.processes.schedules?.prs ?? {}) },
          mirror: { ...cur.processes.schedules.mirror, ...(patch.processes.schedules?.mirror ?? {}) },
          mail: { ...cur.processes.schedules.mail, ...(patch.processes.schedules?.mail ?? {}) },
          notes: { ...cur.processes.schedules.notes, ...(patch.processes.schedules?.notes ?? {}) },
        },
      }
    : cur.processes;
  const next: AppConfig = {
    ...cur,
    ...patch,
    dispatch: patch.dispatch ? { ...cur.dispatch, ...patch.dispatch } : cur.dispatch,
    mentions: nextMentions,
    processes: normalizeProcesses(mergedProcessesRaw, nextMentions),
    calendar: patch.calendar ? { ...cur.calendar, ...patch.calendar } : cur.calendar,
    remotes: patch.remotes !== undefined ? normalizeRemotes(patch.remotes) : cur.remotes,
  };
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

export function generateMobileToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export async function resolveMobileToken(): Promise<string> {
  const fromEnv = process.env.AGENT_BOARD_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const cfg = await loadAppConfig();
  if (cfg.dispatch.mobileToken.trim() !== "") return cfg.dispatch.mobileToken.trim();
  const token = generateMobileToken();
  await saveAppConfig({ dispatch: { ...cfg.dispatch, mobileToken: token } });
  return token;
}

export async function rotateMobileToken(): Promise<string> {
  const cfg = await loadAppConfig();
  const token = generateMobileToken();
  await saveAppConfig({ dispatch: { ...cfg.dispatch, mobileToken: token } });
  return token;
}
