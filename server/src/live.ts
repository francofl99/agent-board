import { promises as fs } from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";
import type { Client } from "./types.js";

export interface LiveProcess {
  pid: number;
  sessionId: string;
  cwd: string;
  name: string;
  nameSource: string;
  version: string;
  client: Client;
  startedAt: number;
  status: string;
  waitingFor: string;
  tmux: string;
}

// The registry file outlives the process it describes (no cleanup on SIGKILL), so a
// row only counts as live if the pid still answers.
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function scanAllLiveClaude(cfg: AppConfig): Promise<LiveProcess[]> {
  const out: LiveProcess[] = [];
  const files = await fs.readdir(cfg.claudeSessionsDir).catch(() => [] as string[]);
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const raw = await fs.readFile(path.join(cfg.claudeSessionsDir, f), "utf8").catch(() => "");
    if (raw === "") continue;
    let o: any;
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof o.pid !== "number" || typeof o.sessionId !== "string") continue;
    if (!alive(o.pid)) continue;
    out.push({
      pid: o.pid,
      sessionId: o.sessionId,
      cwd: o.cwd ?? "",
      name: o.name ?? "",
      nameSource: o.nameSource ?? "",
      version: o.version ?? "",
      client: String(o.entrypoint ?? "").includes("desktop") ? "desktop" : "cli",
      startedAt: o.startedAt ?? 0,
      status: typeof o.status === "string" ? o.status : "",
      waitingFor: typeof o.waitingFor === "string" ? o.waitingFor : "",
      tmux: typeof o.tmux === "string" ? o.tmux : "",
    });
  }
  return out;
}

export async function scanLiveClaude(cfg: AppConfig): Promise<Map<string, LiveProcess>> {
  const out = new Map<string, LiveProcess>();
  for (const proc of await scanAllLiveClaude(cfg)) {
    out.set(proc.sessionId, proc);
  }
  return out;
}

/** Returns all live tmux session names registered by Claude processes for a given sessionId. */
export async function findLiveClaudeTmuxSessions(cfg: AppConfig, sessionId: string): Promise<string[]> {
  const names = new Set<string>();
  for (const proc of await scanAllLiveClaude(cfg)) {
    if (proc.sessionId !== sessionId || !proc.tmux) continue;
    const sessName = proc.tmux.split(":")[0]?.trim();
    if (sessName) names.add(sessName);
  }
  return [...names];
}

/** Returns a live Claude process attached to the given tmux session (e.g. "ab-claude-..."). */
export async function findLiveClaudeByTmux(cfg: AppConfig, tmuxSession: string): Promise<LiveProcess | null> {
  const base = tmuxSession.split(":")[0]?.trim();
  if (!base) return null;
  for (const proc of await scanAllLiveClaude(cfg)) {
    if (!proc.tmux) continue;
    if (proc.tmux === tmuxSession || proc.tmux.split(":")[0]?.trim() === base) {
      return proc;
    }
  }
  return null;
}

export interface CodexIndexEntry {
  id: string;
  threadName: string;
  updatedAt: string;
}

// Codex has no live-process registry; its index only gives human thread names.
export async function readCodexIndex(cfg: AppConfig): Promise<Map<string, CodexIndexEntry>> {
  const out = new Map<string, CodexIndexEntry>();
  const raw = await fs.readFile(cfg.codexIndexFile, "utf8").catch(() => "");
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const o = JSON.parse(line);
      if (typeof o.id === "string") {
        out.set(o.id, { id: o.id, threadName: o.thread_name ?? "", updatedAt: o.updated_at ?? "" });
      }
    } catch {
      continue;
    }
  }
  return out;
}
