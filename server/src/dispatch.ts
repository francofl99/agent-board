import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CONFIG_DIR, type AppConfig } from "./config.js";
import { openTerminalTab } from "./open.js";

const run = promisify(execFile);

export type DispatchProvider = "antigravity" | "claude" | "codex";

export interface DispatchEnvironment {
  id: string;
  provider: DispatchProvider;
  name: string;
  cwd: string;
  additionalDirs: string[];
  meta?: {
    model?: string;
    effort?: string;
    branch?: string;
    projectId?: string;
    lastUsedAt?: number;
    cliTrusted?: boolean;
  };
}

export interface DispatchProviderInfo {
  id: DispatchProvider;
  label: string;
  available: boolean;
  binary: string;
  environments: DispatchEnvironment[];
}

export type TmuxDispatchState = "running" | "needs_trust" | "finished" | "ended";

export interface DispatchRecord {
  id: string;
  at: string;
  provider: DispatchProvider;
  environmentId: string;
  environmentName: string;
  name?: string;
  cwd: string;
  tmuxSession: string;
  promptPreview: string;
  url: string;
  links?: string[];
  attachments?: string[];
  alive?: boolean;
  tmuxState?: TmuxDispatchState;
  paneSnippet?: string;
}

export interface DispatchOptionsResponse {
  providers: DispatchProviderInfo[];
  tmuxAvailable: boolean;
  recent: DispatchRecord[];
}

export interface DispatchAttachmentInput {
  name: string;
  mimeType?: string;
  dataBase64: string;
}

export interface LaunchDispatchInput {
  provider: DispatchProvider;
  environmentId: string;
  name?: string;
  prompt: string;
  url?: string;
  links?: string[];
  attachments?: DispatchAttachmentInput[];
}

export interface TailscaleSetupInfo {
  dnsName: string;
  tailscalePort: number;
  serveActive: boolean;
  shareUrl: string;
  serveCommand: string;
}

const DISPATCH_DIR = path.join(CONFIG_DIR, "dispatches");
const HISTORY_FILE = path.join(DISPATCH_DIR, "history.jsonl");

async function isExecutable(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  if (!dirPath) return false;
  try {
    const st = await fs.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function resolveBinary(preferred: string, fallbacks: string[]): Promise<string | null> {
  for (const candidate of [preferred, ...fallbacks]) {
    if (candidate && (await isExecutable(candidate))) return candidate;
  }
  return null;
}

function uriToPath(uri: string): string {
  if (!uri) return "";
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri.slice("file://".length);
    }
  }
  return uri;
}

async function readClaudeTrustedDirs(): Promise<Set<string>> {
  const file = path.join(os.homedir(), ".claude.json");
  const raw = await fs.readFile(file, "utf8").catch(() => "");
  if (raw === "") return new Set();
  try {
    const data = JSON.parse(raw) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    const out = new Set<string>();
    for (const [dir, meta] of Object.entries(data.projects ?? {})) {
      if (meta?.hasTrustDialogAccepted === true) out.add(dir);
    }
    return out;
  } catch {
    return new Set();
  }
}

async function readCodexTrustedDirs(): Promise<Set<string>> {
  const file = path.join(os.homedir(), ".codex", "config.toml");
  const raw = await fs.readFile(file, "utf8").catch(() => "");
  if (raw === "") return new Set();
  const out = new Set<string>();
  let currentProject: string | null = null;
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      const m = line.match(/^\[projects\."(.+)"\]$/);
      currentProject = m ? m[1] : null;
      continue;
    }
    if (currentProject !== null && /^trust_level\s*=\s*"trusted"/.test(line)) {
      out.add(currentProject);
    }
  }
  return out;
}

async function loadClaudeEnvironments(presetsFile: string): Promise<DispatchEnvironment[]> {
  const [raw, trusted] = await Promise.all([
    fs.readFile(presetsFile, "utf8").catch(() => ""),
    readClaudeTrustedDirs(),
  ]);
  if (raw === "") return [];
  try {
    const data = JSON.parse(raw) as {
      byAccount?: Record<
        string,
        {
          presets?: {
            id?: string;
            name?: string;
            createdAt?: number;
            lastUsedAt?: number;
            target?: { kind?: string; cwd?: string; additionalFolders?: string[] };
            settings?: { modelId?: string; effort?: string; branch?: string };
          }[];
        }
      >;
    };
    const seen = new Set<string>();
    const items: DispatchEnvironment[] = [];
    for (const acc of Object.values(data.byAccount ?? {})) {
      for (const p of acc.presets ?? []) {
        if (!p.id || !p.name || p.target?.kind !== "local" || !p.target.cwd) continue;
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        const additional = Array.isArray(p.target.additionalFolders)
          ? p.target.additionalFolders.filter((d): d is string => typeof d === "string" && d.length > 0)
          : [];
        items.push({
          id: p.id,
          provider: "claude",
          name: p.name,
          cwd: p.target.cwd,
          additionalDirs: additional,
          meta: {
            ...(p.settings?.modelId ? { model: p.settings.modelId } : {}),
            ...(p.settings?.effort ? { effort: p.settings.effort } : {}),
            ...(p.settings?.branch ? { branch: p.settings.branch } : {}),
            lastUsedAt: p.lastUsedAt ?? p.createdAt ?? 0,
            cliTrusted: [p.target.cwd, ...additional].every((dir) => trusted.has(dir)),
          },
        });
      }
    }

    const checked = await Promise.all(
      items.map(async (env) => {
        if (!(await dirExists(env.cwd))) return null;
        const validExtra = (
          await Promise.all(env.additionalDirs.map(async (d) => ((await dirExists(d)) ? d : null)))
        ).filter((d): d is string => d !== null);
        return { ...env, additionalDirs: validExtra };
      })
    );

    return checked
      .filter((e): e is DispatchEnvironment => e !== null)
      .sort((a, b) => (b.meta?.lastUsedAt ?? 0) - (a.meta?.lastUsedAt ?? 0));
  } catch {
    return [];
  }
}

async function loadAntigravityEnvironments(projectsDir: string): Promise<DispatchEnvironment[]> {
  const entries = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const items = await Promise.all(
    entries
      .filter((e) => e.isFile() && e.name.endsWith(".json"))
      .map(async (e): Promise<DispatchEnvironment | null> => {
        const full = path.join(projectsDir, e.name);
        const [raw, st] = await Promise.all([
          fs.readFile(full, "utf8").catch(() => ""),
          fs.stat(full).catch(() => null),
        ]);
        if (raw === "") return null;
        try {
          const data = JSON.parse(raw) as {
            id?: string;
            name?: string;
            projectResources?: {
              resources?: {
                gitFolder?: { folderUri?: string; defaultBranch?: string };
                folder?: { folderUri?: string };
                folderUri?: string;
              }[];
            };
          };
          const id = data.id || path.basename(e.name, ".json");
          const resources = data.projectResources?.resources ?? [];
          const rawDirs: string[] = [];
          let branch: string | undefined;
          for (const r of resources) {
            const uri = r.gitFolder?.folderUri ?? r.folder?.folderUri ?? r.folderUri ?? "";
            if (!branch && r.gitFolder?.defaultBranch) branch = r.gitFolder.defaultBranch;
            const p = uriToPath(uri);
            if (p && !rawDirs.includes(p)) rawDirs.push(p);
          }
          const validDirs = (
            await Promise.all(rawDirs.map(async (d) => ((await dirExists(d)) ? d : null)))
          ).filter((d): d is string => d !== null);
          const cwd = validDirs[0] ?? os.homedir();
          const name = data.name?.trim() || path.basename(cwd) || id;
          return {
            id,
            provider: "antigravity",
            name,
            cwd,
            additionalDirs: validDirs.slice(1),
            meta: {
              projectId: id,
              ...(branch ? { branch } : {}),
              lastUsedAt: st?.mtimeMs ?? 0,
            },
          };
        } catch {
          return null;
        }
      })
  );

  return items
    .filter((e): e is DispatchEnvironment => e !== null)
    .sort((a, b) => (b.meta?.lastUsedAt ?? 0) - (a.meta?.lastUsedAt ?? 0));
}

async function loadCodexEnvironments(globalStateFile: string): Promise<DispatchEnvironment[]> {
  const [raw, trusted] = await Promise.all([
    fs.readFile(globalStateFile, "utf8").catch(() => ""),
    readCodexTrustedDirs(),
  ]);
  if (raw === "") return [];
  try {
    const data = JSON.parse(raw) as {
      "local-projects"?: Record<
        string,
        {
          id?: string;
          name?: string;
          rootPaths?: string[];
          createdAt?: number;
          updatedAt?: number;
        }
      >;
      "project-order"?: string[];
    };
    const order = new Map<string, number>();
    (data["project-order"] ?? []).forEach((id, idx) => order.set(id, idx));

    const entries = Object.entries(data["local-projects"] ?? {});
    const checked = await Promise.all(
      entries.map(async ([key, p]): Promise<DispatchEnvironment | null> => {
        const id = p.id || key;
        const roots = Array.isArray(p.rootPaths)
          ? p.rootPaths.filter((d): d is string => typeof d === "string" && d.length > 0)
          : [];
        const validDirs = (
          await Promise.all(roots.map(async (d) => ((await dirExists(d)) ? d : null)))
        ).filter((d): d is string => d !== null);
        if (validDirs.length === 0) return null;
        return {
          id,
          provider: "codex",
          name: p.name?.trim() || path.basename(validDirs[0]),
          cwd: validDirs[0],
          additionalDirs: validDirs.slice(1),
          meta: {
            lastUsedAt: p.updatedAt ?? p.createdAt ?? 0,
            cliTrusted: trusted.has(validDirs[0]),
          },
        };
      })
    );

    return checked
      .filter((e): e is DispatchEnvironment => e !== null)
      .sort((a, b) => {
        const oa = order.get(a.id);
        const ob = order.get(b.id);
        if (oa !== undefined && ob !== undefined) return oa - ob;
        if (oa !== undefined) return -1;
        if (ob !== undefined) return 1;
        return (b.meta?.lastUsedAt ?? 0) - (a.meta?.lastUsedAt ?? 0);
      });
  } catch {
    return [];
  }
}

async function activeTmuxSessions(tmuxBin: string | null): Promise<Set<string>> {
  if (!tmuxBin) return new Set();
  const { stdout } = await run(tmuxBin, ["list-sessions", "-F", "#{session_name}"]).catch(() => ({
    stdout: "",
  }));
  return new Set(
    stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

const TRUST_PROMPT_RE =
  /Quick safety check|Yes, I trust this folder|Yes, add it|No, start without it|Do you trust the contents of this directory|trust this directory/i;
const FINISHED_RE = /\[agent-board\] Sesión finalizada/;
const SAFE_TMUX_NAME_RE = /^ab-[a-z0-9-]+$/;

async function inspectTmuxPane(
  tmuxBin: string,
  sessionName: string
): Promise<{ state: TmuxDispatchState; snippet: string }> {
  const { stdout } = await run(tmuxBin, ["capture-pane", "-t", sessionName, "-p", "-S", "-40"]).catch(
    () => ({ stdout: "" })
  );
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^[─━═\-]+$/.test(l));
  const snippet = lines.slice(-2).join(" · ").slice(0, 140);
  if (FINISHED_RE.test(stdout)) return { state: "finished", snippet };
  if (TRUST_PROMPT_RE.test(stdout)) {
    const folderMatch = stdout.match(/Accessing workspace:\s*\n+\s*(\/[^\n]+)/i) ??
      stdout.match(/(?:directory|folder):\s*(\/[^\n]+)/i);
    const folder = folderMatch ? folderMatch[1].trim() : "";
    return {
      state: "needs_trust",
      snippet: folder ? `Confirmar confianza para ${folder}` : "Confirmar confianza de carpeta en CLI",
    };
  }
  return { state: "running", snippet };
}

export async function readRecentDispatches(tmuxBin: string | null, limit = 12): Promise<DispatchRecord[]> {
  const [raw, aliveSet] = await Promise.all([
    fs.readFile(HISTORY_FILE, "utf8").catch(() => ""),
    activeTmuxSessions(tmuxBin),
  ]);
  if (raw === "") return [];
  const records: DispatchRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as DispatchRecord;
      records.push(rec);
    } catch {
      /* ignore corrupt line */
    }
  }
  const latest = records.slice(-limit).reverse();
  return Promise.all(
    latest.map(async (rec) => {
      const alive = aliveSet.has(rec.tmuxSession);
      if (!alive || !tmuxBin) {
        return { ...rec, alive: false, tmuxState: "ended" as const };
      }
      const info = await inspectTmuxPane(tmuxBin, rec.tmuxSession);
      return { ...rec, alive: true, tmuxState: info.state, paneSnippet: info.snippet };
    })
  );
}

export async function listLiveDispatches(cfg: AppConfig): Promise<DispatchRecord[]> {
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) return [];
  const recent = await readRecentDispatches(tmuxBin, 30);
  return recent.filter((r) => r.alive);
}

export async function attachTmuxDispatch(
  cfg: AppConfig,
  tmuxSession: string
): Promise<{ app: "iTerm" | "Terminal"; tmuxSession: string }> {
  if (!SAFE_TMUX_NAME_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");
  const alive = await activeTmuxSessions(tmuxBin);
  if (!alive.has(tmuxSession)) throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  const app = await openTerminalTab(os.homedir(), `${shQuote(tmuxBin)} attach -t ${shQuote(tmuxSession)}`);
  return { app, tmuxSession };
}

export async function killTmuxDispatch(cfg: AppConfig, tmuxSession: string): Promise<void> {
  if (!SAFE_TMUX_NAME_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");
  await run(tmuxBin, ["kill-session", "-t", tmuxSession]);
}

async function tmuxDescendantPids(tmuxBin: string): Promise<Map<string, Set<number>>> {
  const [panesOut, psOut] = await Promise.all([
    run(tmuxBin, ["list-panes", "-a", "-F", "#{session_name}|#{pane_pid}"]).then(
      (r) => r.stdout,
      () => ""
    ),
    run("ps", ["-eo", "pid=,ppid="]).then(
      (r) => r.stdout,
      () => ""
    ),
  ]);

  const roots = new Map<string, number[]>();
  for (const line of panesOut.split("\n")) {
    const [sess, pidStr] = line.trim().split("|");
    if (!sess || !SAFE_TMUX_NAME_RE.test(sess)) continue;
    const pid = Number(pidStr);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const list = roots.get(sess) ?? [];
    list.push(pid);
    roots.set(sess, list);
  }
  if (roots.size === 0) return new Map();

  const children = new Map<number, number[]>();
  for (const line of psOut.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }

  const out = new Map<string, Set<number>>();
  for (const [sess, rootPids] of roots.entries()) {
    const set = new Set<number>();
    const queue = [...rootPids];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (set.has(cur)) continue;
      set.add(cur);
      for (const ch of children.get(cur) ?? []) queue.push(ch);
    }
    out.set(sess, set);
  }
  return out;
}

export async function matchSessionsToTmux(
  cfg: AppConfig,
  sessions: { id: string; provider: string; pid: number | null; projectPath: string | null; startedAt: string; liveStatus: string }[],
  liveDispatches: DispatchRecord[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const runningDispatches = liveDispatches.filter((d) => d.alive && d.tmuxState === "running");
  if (runningDispatches.length === 0) return result;

  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) return result;

  const pidsByTmux = await tmuxDescendantPids(tmuxBin);
  const runningByTmux = new Map(runningDispatches.map((d) => [d.tmuxSession, d]));
  const claimedTmux = new Set<string>();

  // Pass 1: exact PID match (Claude CLI registers its live PID).
  for (const s of sessions) {
    if (s.pid === null) continue;
    for (const [tmuxSession, pids] of pidsByTmux.entries()) {
      if (!runningByTmux.has(tmuxSession)) continue;
      if (pids.has(s.pid)) {
        result.set(s.id, tmuxSession);
        claimedTmux.add(tmuxSession);
        break;
      }
    }
  }

  // Pass 2: fallback for providers without PID registry (Codex, Antigravity)
  // matching provider + cwd (or subpath) + launch window.
  for (const s of sessions) {
    if (result.has(s.id)) continue;
    if (s.liveStatus !== "working" && s.liveStatus !== "waiting_input") continue;
    const sStart = Date.parse(s.startedAt);
    if (!Number.isFinite(sStart)) continue;

    let best: { tmux: string; delta: number } | null = null;
    for (const d of runningDispatches) {
      if (claimedTmux.has(d.tmuxSession)) continue;
      if (d.provider !== s.provider) continue;
      const pathMatches =
        s.projectPath !== null &&
        (s.projectPath === d.cwd || s.projectPath.startsWith(d.cwd + "/"));
      if (!pathMatches) continue;
      const dStart = Date.parse(d.at);
      if (!Number.isFinite(dStart)) continue;
      const diff = sStart - dStart;
      // Session should start near dispatch time (up to 30m later if trust dialog delayed it).
      if (diff < -60_000 || diff > 30 * 60_000) continue;
      const delta = Math.abs(diff);
      if (best === null || delta < best.delta) best = { tmux: d.tmuxSession, delta };
    }
    if (best !== null) {
      result.set(s.id, best.tmux);
      claimedTmux.add(best.tmux);
    }
  }

  return result;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function replyToTmuxDispatch(
  cfg: AppConfig,
  tmuxSession: string,
  text: string
): Promise<{ tmuxSession: string; sentAt: string }> {
  if (!SAFE_TMUX_NAME_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const cleanText = text.trim();
  if (!cleanText) throw new Error("Escribí un mensaje para enviar");
  if (cleanText.length > 16_000) throw new Error("El mensaje es demasiado largo");

  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");

  const alive = await activeTmuxSessions(tmuxBin);
  if (!alive.has(tmuxSession)) {
    throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  }

  const pane = await inspectTmuxPane(tmuxBin, tmuxSession);
  if (pane.state === "needs_trust") {
    throw new Error("Primero aprobá la confianza de la carpeta en la Mac");
  }
  if (pane.state === "finished") {
    throw new Error("La sesión CLI ya finalizó");
  }

  await fs.mkdir(DISPATCH_DIR, { recursive: true, mode: 0o700 });
  const tag = crypto.randomBytes(4).toString("hex");
  const bufName = `ab-reply-${tag}`;
  const tmpFile = path.join(DISPATCH_DIR, `.reply-${tag}.txt`);

  // Collapse embedded newlines only if single-line; otherwise paste-buffer delivers verbatim.
  await fs.writeFile(tmpFile, cleanText, { mode: 0o600 });
  try {
    await run(tmuxBin, ["load-buffer", "-b", bufName, tmpFile]);
    await run(tmuxBin, ["paste-buffer", "-d", "-b", bufName, "-t", tmuxSession]);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }

  // Brief pause so modern TUIs (Claude/Codex/agy) finish ingesting pasted text before Enter submits.
  await delay(180);
  await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);

  return { tmuxSession, sentAt: new Date().toISOString() };
}

export async function respondToTmuxTrust(
  cfg: AppConfig,
  tmuxSession: string,
  allow: boolean
): Promise<{ tmuxSession: string; action: "trusted" | "cancelled"; tmuxState: TmuxDispatchState }> {
  if (!SAFE_TMUX_NAME_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");

  const alive = await activeTmuxSessions(tmuxBin);
  if (!alive.has(tmuxSession)) {
    throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  }

  const { stdout } = await run(tmuxBin, ["capture-pane", "-t", tmuxSession, "-p", "-S", "-50"]).catch(
    () => ({ stdout: "" })
  );
  if (!TRUST_PROMPT_RE.test(stdout)) {
    const cur = await inspectTmuxPane(tmuxBin, tmuxSession);
    throw new Error(
      cur.state === "running"
        ? "La sesión ya no está esperando confirmación de carpeta"
        : "No se detectó el diálogo de confianza en la terminal"
    );
  }

  if (!allow) {
    await run(tmuxBin, ["kill-session", "-t", tmuxSession]);
    return { tmuxSession, action: "cancelled", tmuxState: "ended" };
  }

  // Determine where the interactive cursor (❯ / ›) sits relative to the "Yes" option.
  const lines = stdout.split("\n");
  const cursorIdx = lines.findIndex((l) => /^\s*[❯›>]/.test(l));
  const yesIdx = lines.findIndex((l) => /Yes,\s*(I trust|proceed|continue|add it)/i.test(l));

  if (cursorIdx !== -1 && yesIdx !== -1 && cursorIdx !== yesIdx) {
    const key = yesIdx > cursorIdx ? "Down" : "Up";
    const steps = Math.min(Math.abs(yesIdx - cursorIdx), 3);
    for (let i = 0; i < steps; i++) {
      await run(tmuxBin, ["send-keys", "-t", tmuxSession, key]);
      await delay(90);
    }
  }
  await delay(100);
  await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);

  await delay(350);
  const after = await inspectTmuxPane(tmuxBin, tmuxSession);
  return { tmuxSession, action: "trusted", tmuxState: after.state };
}

export async function listDispatchOptions(cfg: AppConfig): Promise<DispatchOptionsResponse> {
  const d = cfg.dispatch;
  const [tmuxBin, agyBin, claudeBin, codexBin, agyEnvs, claudeEnvs, codexEnvs] = await Promise.all([
    resolveBinary(d.tmuxBin, ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]),
    resolveBinary(d.antigravityBin, [
      "/Applications/Gemini.app/Contents/Helpers/agy",
      "/Applications/Antigravity.app/Contents/Helpers/agy",
      "/usr/local/bin/agy",
    ]),
    resolveBinary(d.claudeBin, [
      path.join(os.homedir(), ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]),
    resolveBinary(d.codexBin, [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
      "/opt/homebrew/bin/codex",
    ]),
    loadAntigravityEnvironments(d.antigravityProjectsDir),
    loadClaudeEnvironments(d.claudePresetsFile),
    loadCodexEnvironments(d.codexGlobalStateFile),
  ]);

  const recent = await readRecentDispatches(tmuxBin, 10);

  return {
    tmuxAvailable: tmuxBin !== null,
    recent,
    providers: [
      {
        id: "antigravity",
        label: "Antigravity",
        available: agyBin !== null,
        binary: agyBin ?? d.antigravityBin,
        environments: agyEnvs,
      },
      {
        id: "claude",
        label: "Claude Code",
        available: claudeBin !== null,
        binary: claudeBin ?? d.claudeBin,
        environments: claudeEnvs,
      },
      {
        id: "codex",
        label: "Codex",
        available: codexBin !== null,
        binary: codexBin ?? d.codexBin,
        environments: codexEnvs,
      },
    ],
  };
}

function shQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 22) || "env"
  );
}

function timeStampTag(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function sanitizeFilename(raw: string, index: number): string {
  const base = path.basename(raw || "").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return base || `adjunto-${index + 1}`;
}

function isImageAttachment(filePath: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(filePath);
}

const MAX_ATTACHMENTS = 6;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function composePrompt(
  prompt: string,
  links: string[],
  attachmentPaths: string[]
): string {
  const parts: string[] = [];
  const p = prompt.trim();
  if (p) parts.push(p);

  const extraLinks = links.filter((u) => !p.includes(u));
  if (extraLinks.length === 1) {
    parts.push(`Link:\n${extraLinks[0]}`);
  } else if (extraLinks.length > 1) {
    parts.push(`Links:\n${extraLinks.map((u) => `- ${u}`).join("\n")}`);
  }

  if (attachmentPaths.length > 0) {
    parts.push(
      `Archivos adjuntos (disponibles en disco para inspeccionar):\n${attachmentPaths
        .map((fp) => `- ${fp}`)
        .join("\n")}`
    );
  }

  return parts.join("\n\n").trim();
}

export async function launchDispatch(cfg: AppConfig, input: LaunchDispatchInput): Promise<DispatchRecord> {
  const options = await listDispatchOptions(cfg);
  if (!options.tmuxAvailable) {
    throw new Error("tmux no está disponible en la Mac");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("No se encontró el binario de tmux");

  const providerInfo = options.providers.find((p) => p.id === input.provider);
  if (!providerInfo) throw new Error(`Proveedor desconocido: ${input.provider}`);
  if (!providerInfo.available) {
    throw new Error(`No se encontró el binario de ${providerInfo.label} (${providerInfo.binary})`);
  }

  const env = providerInfo.environments.find((e) => e.id === input.environmentId);
  if (!env) throw new Error(`Environment no encontrado para ${providerInfo.label}`);
  if (!(await dirExists(env.cwd))) {
    throw new Error(`El directorio del environment no existe: ${env.cwd}`);
  }

  const sessionName = typeof input.name === "string" ? input.name.trim().slice(0, 120) : "";

  const linkSet = new Set<string>();
  const rawLinks = [
    ...(Array.isArray(input.links) ? input.links : []),
    ...(typeof input.url === "string" ? [input.url] : []),
  ];
  for (const raw of rawLinks) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim();
    if (clean) linkSet.add(clean);
  }
  const links = [...linkSet];

  const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
  if (rawAttachments.length > MAX_ATTACHMENTS) {
    throw new Error(`Máximo ${MAX_ATTACHMENTS} archivos adjuntos por sesión`);
  }

  const now = new Date();
  const dispatchId = `${now.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const tmuxSlug = slugify(sessionName || env.name);
  const tmuxSession = `ab-${input.provider === "antigravity" ? "agy" : input.provider}-${tmuxSlug}-${timeStampTag(now)}`;

  await fs.mkdir(DISPATCH_DIR, { recursive: true, mode: 0o700 });

  // Persist any uploaded attachments into a dedicated per-dispatch folder.
  let attachmentsDir = "";
  const savedAttachments: { path: string; name: string; isImage: boolean }[] = [];
  if (rawAttachments.length > 0) {
    attachmentsDir = path.join(DISPATCH_DIR, `${dispatchId}-files`);
    await fs.mkdir(attachmentsDir, { recursive: true, mode: 0o700 });
    let totalBytes = 0;
    const usedNames = new Set<string>();
    for (let i = 0; i < rawAttachments.length; i++) {
      const att = rawAttachments[i];
      if (!att || typeof att.dataBase64 !== "string" || att.dataBase64 === "") continue;
      const b64 = att.dataBase64.replace(/^data:[^;]+;base64,/, "");
      const buf = Buffer.from(b64, "base64");
      if (buf.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(`El archivo "${att.name}" supera el máximo de 10 MB`);
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new Error("Los adjuntos superan el máximo total de 25 MB");
      }
      let safeName = sanitizeFilename(att.name, i);
      if (usedNames.has(safeName)) safeName = `${i + 1}-${safeName}`;
      usedNames.add(safeName);
      const dest = path.join(attachmentsDir, safeName);
      await fs.writeFile(dest, buf, { mode: 0o600 });
      savedAttachments.push({
        path: dest,
        name: safeName,
        isImage: isImageAttachment(dest, att.mimeType),
      });
    }
  }

  const fullPrompt = composePrompt(
    input.prompt ?? "",
    links,
    savedAttachments.map((a) => a.path)
  );
  if (fullPrompt === "") {
    throw new Error("Escribí un body, agregá un link o adjuntá un archivo");
  }

  const promptFile = path.join(DISPATCH_DIR, `${dispatchId}.prompt.txt`);
  const scriptFile = path.join(DISPATCH_DIR, `${dispatchId}.sh`);

  await fs.writeFile(promptFile, fullPrompt, { mode: 0o600 });

  // Build the provider CLI command safely: the prompt is read from promptFile into "$PROMPT"
  // so arbitrary quotes, newlines, backticks, or $ signs are never evaluated by the shell.
  const argv: string[] = [shQuote(providerInfo.binary)];
  if (input.provider === "antigravity") {
    argv.push("--project", shQuote(env.meta?.projectId ?? env.id));
    if (attachmentsDir) argv.push("--add-dir", shQuote(attachmentsDir));
    argv.push("--mode", "auto");
    argv.push("-i", '"$PROMPT"');
  } else if (input.provider === "claude") {
    for (const dir of env.additionalDirs) {
      argv.push("--add-dir", shQuote(dir));
    }
    if (attachmentsDir) argv.push("--add-dir", shQuote(attachmentsDir));
    if (sessionName) argv.push("--name", shQuote(sessionName));
    if (env.meta?.model) argv.push("--model", shQuote(env.meta.model));
    if (env.meta?.effort) argv.push("--effort", shQuote(env.meta.effort));
    argv.push("--permission-mode", "auto");
    argv.push("--", '"$PROMPT"');
  } else if (input.provider === "codex") {
    argv.push("-C", shQuote(env.cwd));
    for (const dir of env.additionalDirs) {
      argv.push("--add-dir", shQuote(dir));
    }
    if (attachmentsDir) argv.push("--add-dir", shQuote(attachmentsDir));
    for (const att of savedAttachments) {
      if (att.isImage) argv.push("-i", shQuote(att.path));
    }
    argv.push("-s", "workspace-write", "-a", "never");
    argv.push("--", '"$PROMPT"');
  }

  const nodeBinDir = path.dirname(process.execPath);
  const scriptLines = [
    "#!/bin/zsh",
    `export PATH=${shQuote(nodeBinDir)}:"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
    '[ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile" 2>/dev/null || true',
    '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" 2>/dev/null || true',
    `cd ${shQuote(env.cwd)} || exit 1`,
    `PROMPT="$(cat ${shQuote(promptFile)})"`,
    argv.join(" "),
    'code=$?',
    'echo ""',
    'echo "[agent-board] Sesión finalizada (exit $code). Presioná Enter o cerrá tmux."',
    'exec /bin/zsh -l',
  ];

  await fs.writeFile(scriptFile, scriptLines.join("\n") + "\n", { mode: 0o700 });

  // Launch detached tmux session so it works even when the Mac screen is locked.
  await run(tmuxBin, ["new-session", "-d", "-s", tmuxSession, "-c", env.cwd, "/bin/zsh", scriptFile]);

  const record: DispatchRecord = {
    id: dispatchId,
    at: now.toISOString(),
    provider: input.provider,
    environmentId: env.id,
    environmentName: env.name,
    ...(sessionName ? { name: sessionName } : {}),
    cwd: env.cwd,
    tmuxSession,
    promptPreview: fullPrompt.replace(/\s+/g, " ").slice(0, 140),
    url: links[0] ?? "",
    ...(links.length > 0 ? { links } : {}),
    ...(savedAttachments.length > 0 ? { attachments: savedAttachments.map((a) => a.name) } : {}),
    alive: true,
  };

  await fs.appendFile(HISTORY_FILE, JSON.stringify(record) + "\n", { mode: 0o600 });
  return record;
}

export async function readTailscaleSetup(cfg: AppConfig): Promise<TailscaleSetupInfo> {
  const tsBin = await resolveBinary("/usr/local/bin/tailscale", [
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ]);
  const tsPort = cfg.dispatch.tailscalePort || 8443;
  const serveCommand = `tailscale serve --bg --https=${tsPort} http://127.0.0.1:${cfg.port}`;

  if (!tsBin) {
    return {
      dnsName: "",
      tailscalePort: tsPort,
      serveActive: false,
      shareUrl: "",
      serveCommand,
    };
  }

  const [statusOut, serveOut] = await Promise.all([
    run(tsBin, ["status", "--json"]).then(
      (r) => r.stdout,
      () => ""
    ),
    run(tsBin, ["serve", "status"]).then(
      (r) => r.stdout,
      () => ""
    ),
  ]);

  let dnsName = "";
  try {
    const st = JSON.parse(statusOut) as { Self?: { DNSName?: string } };
    dnsName = (st.Self?.DNSName ?? "").replace(/\.$/, "");
  } catch {
    /* ignore */
  }

  const portPattern = tsPort === 443 ? `${dnsName}` : `${dnsName}:${tsPort}`;
  const serveActive =
    dnsName !== "" &&
    serveOut.includes(portPattern) &&
    serveOut.includes(`127.0.0.1:${cfg.port}`);

  const origin =
    dnsName === "" ? "" : tsPort === 443 ? `https://${dnsName}` : `https://${dnsName}:${tsPort}`;

  return {
    dnsName,
    tailscalePort: tsPort,
    serveActive,
    shareUrl: origin ? `${origin}/share` : "",
    serveCommand,
  };
}
