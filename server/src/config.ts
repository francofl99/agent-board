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
  mentions: MentionsConfig;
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
  allowedTools: string[];
  disallowedTools: string[];
  extraInstructions: string;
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

export const CONFIG_DIR = path.join(os.homedir(), ".agent-board");
const CONFIG_FILE = path.join(CONFIG_DIR, "app.json");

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
    mentions: defaultMentionsConfig(),
  };
}

export async function loadAppConfig(): Promise<AppConfig> {
  const raw = await fs.readFile(CONFIG_FILE, "utf8").catch(() => "");
  if (raw === "") return defaultConfig();
  try {
    const parsed = JSON.parse(raw) as Partial<AppConfig>;
    const defaults = defaultConfig();
    return { ...defaults, ...parsed, mentions: { ...defaults.mentions, ...(parsed.mentions ?? {}) } };
  } catch {
    return defaultConfig();
  }
}

export async function saveAppConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
  const cur = await loadAppConfig();
  const next = { ...cur, ...patch, mentions: { ...cur.mentions, ...(patch.mentions ?? {}) } };
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n");
  return next;
}
