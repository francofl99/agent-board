import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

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
  calendar: CalendarConfig;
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
  maxDailyUsd: number; // no new session starts once today's analyses cost this much
  sessionTimeoutMin: number;
  allowedTools: string[];
  disallowedTools: string[];
  extraInstructions: string;
  // PRs that someone sends you by DM: reviewed by a session, approvable with one click.
  prReviewEnabled: boolean;
  prRepoOwner: string;
  prApproveAuthors: string[]; // GitHub logins whose PRs can get the Approve button
  prReviewSkill: string;
  prReviewAddDirs: string[];
  prMaxLinksPerMessage: number; // more PR links than this in one DM reads as a digest, not a request
  // Mirror sprint tasks analysed as autopilot candidates; posting one is your click.
  issueReviewEnabled: boolean;
  issueIntervalMin: number;
  issueQuery: string; // LQL for your not-started tasks of the active sprint
  issueAddDirs: string[];
  mirrorBin: string;
  autopilotStateFiles: string[]; // the autopilot's state.json files: .processed[KEY] marks a launched task
  autopilotRunsDirs: string[]; // its runs/<YYYYMMDD-HHMM>/triage.json: what the last run discarded and why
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
  return {
    mobileToken: "",
    tailscalePort: 8443,
    tmuxBin: "/opt/homebrew/bin/tmux",
    claudeBin: path.join(home, ".local", "bin", "claude"),
    codexBin: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    antigravityBin: "/Applications/Gemini.app/Contents/Helpers/agy",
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
    prRepoOwner: "picallex",
    prApproveAuthors: ["irastorzatobias", "ValenCardozo", "matiasg99", "federf"],
    prReviewSkill: path.join(home, "Projects", "franco-harness", ".agents", "skills", "pr-review", "SKILL.md"),
    prReviewAddDirs: [path.join(home, "Projects", "franco-harness")],
    prMaxLinksPerMessage: 3,
    issueReviewEnabled: true,
    issueIntervalMin: 30,
    issueQuery:
      "assignee = me AND sprint = currentSprint() AND statusCategory = todo AND type not in (Subtask, Epic) ORDER BY priority DESC",
    issueAddDirs: [path.join(home, "Projects")],
    mirrorBin: path.join(home, ".local", "bin", "mirror"),
    autopilotStateFiles: [
      path.join(home, ".claude", "jira-autopilot", "state.json"),
      path.join(home, ".claude", "scheduled-tasks", "jira-autopilot", "state.json"),
    ],
    autopilotRunsDirs: [
      path.join(home, ".claude", "jira-autopilot", "runs"),
      path.join(home, ".claude", "scheduled-tasks", "jira-autopilot", "runs"),
    ],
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

export function defaultConfig(): AppConfig {
  const home = os.homedir();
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
    mentions: defaultMentionsConfig(),
    calendar: defaultCalendarConfig(),
  };
}

export async function loadAppConfig(): Promise<AppConfig> {
  const defaults = defaultConfig();
  const raw = await fs.readFile(CONFIG_FILE, "utf8").catch(() => "");
  if (raw === "") return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    return {
      ...defaults,
      ...parsed,
      dispatch: { ...defaults.dispatch, ...(parsed.dispatch ?? {}) },
      mentions: { ...defaults.mentions, ...(parsed.mentions ?? {}) },
      calendar: { ...defaults.calendar, ...(parsed.calendar ?? {}) },
    };
  } catch {
    return defaults;
  }
}

export async function saveAppConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
  const cur = await loadAppConfig();
  const next: AppConfig = {
    ...cur,
    ...patch,
    dispatch: patch.dispatch ? { ...cur.dispatch, ...patch.dispatch } : cur.dispatch,
    mentions: { ...cur.mentions, ...(patch.mentions ?? {}) },
    calendar: patch.calendar ? { ...cur.calendar, ...patch.calendar } : cur.calendar,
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
