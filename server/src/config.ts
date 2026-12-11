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
  };
}

export async function loadAppConfig(): Promise<AppConfig> {
  const raw = await fs.readFile(CONFIG_FILE, "utf8").catch(() => "");
  if (raw === "") return defaultConfig();
  try {
    return { ...defaultConfig(), ...(JSON.parse(raw) as Partial<AppConfig>) };
  } catch {
    return defaultConfig();
  }
}

export async function saveAppConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
  const next = { ...(await loadAppConfig()), ...patch };
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n");
  return next;
}
