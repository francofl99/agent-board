import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CONFIG_DIR, type AppConfig } from "./config.js";
import { findLiveClaudeByTmux, findLiveClaudeTmuxSessions } from "./live.js";
import { openTerminalTab } from "./open.js";
import type { FleetSession, PendingQuestion } from "./types.js";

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
    custom?: boolean;
  };
}

export interface CustomDispatchEnvironment {
  id: string;
  name: string;
  cwd: string;
  additionalDirs: string[];
  provider?: DispatchProvider | "all";
  createdAt: string;
}

export interface CreateCustomEnvironmentInput {
  name?: string;
  cwd: string;
  additionalDirs?: string[];
  provider?: DispatchProvider | "all";
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface DirectoryBrowseResponse {
  path: string;
  parent: string | null;
  home: string;
  isGitRepo: boolean;
  roots: { label: string; path: string }[];
  entries: DirectoryEntry[];
}

export interface DispatchProviderInfo {
  id: DispatchProvider;
  label: string;
  available: boolean;
  binary: string;
  environments: DispatchEnvironment[];
}

export type TmuxDispatchState = "running" | "needs_trust" | "finished" | "ended";

export interface TmuxInteractiveOption {
  num: number;
  label: string;
  description: string;
  focused: boolean;
  selected: boolean;
  hasCheckbox: boolean;
  isCustom: boolean;
  isSubmit: boolean;
}

export interface TmuxInteractivePrompt {
  header?: string;
  question: string;
  multiSelect: boolean;
  allowCustom: boolean;
  focusedNum: number;
  options: TmuxInteractiveOption[];
}

export interface AnswerTmuxPromptInput {
  optionIndex?: number;
  optionIndices?: number[];
  customText?: string;
  cancel?: boolean;
}

export interface DispatchRecord {
  id: string;
  at: string;
  provider: DispatchProvider;
  environmentId: string;
  environmentName: string;
  name?: string;
  sessionId?: string;
  cwd: string;
  tmuxSession: string;
  promptPreview: string;
  url: string;
  links?: string[];
  attachments?: string[];
  alive?: boolean;
  tmuxState?: TmuxDispatchState;
  paneSnippet?: string;
  interactivePrompt?: TmuxInteractivePrompt | null;
  hostId?: string;
  hostName?: string;
}

export interface DispatchHostOptions {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  error?: string;
  tmuxAvailable: boolean;
  providers: DispatchProviderInfo[];
  recent: DispatchRecord[];
}

export interface DispatchOptionsResponse {
  providers: DispatchProviderInfo[];
  tmuxAvailable: boolean;
  recent: DispatchRecord[];
  hosts?: DispatchHostOptions[];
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
const CUSTOM_ENVS_FILE = path.join(CONFIG_DIR, "dispatch-environments.json");
const MAX_CUSTOM_EXTRA_DIRS = 12;

export function expandHomeDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const home = os.homedir();
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(home, trimmed.slice(2))
        : trimmed;
  return path.resolve(expanded);
}

async function isGitDir(dirPath: string): Promise<boolean> {
  const st = await fs.stat(path.join(dirPath, ".git")).catch(() => null);
  return st !== null;
}

export async function loadCustomEnvironments(
  filePath = CUSTOM_ENVS_FILE
): Promise<CustomDispatchEnvironment[]> {
  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  if (raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw);
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.environments)
        ? parsed.environments
        : [];
    const checked = await Promise.all(
      list.map(async (item): Promise<CustomDispatchEnvironment | null> => {
        if (!item || typeof item !== "object") return null;
        const r = item as Record<string, unknown>;
        const id = typeof r.id === "string" ? r.id.trim() : "";
        const cwd = typeof r.cwd === "string" ? expandHomeDir(r.cwd) : "";
        if (!id || !cwd || !(await dirExists(cwd))) return null;
        const name =
          typeof r.name === "string" && r.name.trim() !== ""
            ? r.name.trim().slice(0, 80)
            : path.basename(cwd) || cwd;
        const rawExtras = Array.isArray(r.additionalDirs)
          ? r.additionalDirs.filter((d): d is string => typeof d === "string" && d.trim() !== "")
          : [];
        const extraSet = new Set<string>();
        const validExtras: string[] = [];
        for (const d of rawExtras) {
          const resolved = expandHomeDir(d);
          if (!resolved || resolved === cwd || extraSet.has(resolved)) continue;
          if (await dirExists(resolved)) {
            extraSet.add(resolved);
            validExtras.push(resolved);
          }
        }
        const providerRaw = r.provider;
        const provider: DispatchProvider | "all" =
          providerRaw === "claude" || providerRaw === "codex" || providerRaw === "antigravity"
            ? providerRaw
            : "all";
        const createdAt =
          typeof r.createdAt === "string" && r.createdAt.trim() !== ""
            ? r.createdAt
            : new Date(0).toISOString();
        return { id, name, cwd, additionalDirs: validExtras, provider, createdAt };
      })
    );
    return checked.filter((e): e is CustomDispatchEnvironment => e !== null);
  } catch {
    return [];
  }
}

async function saveCustomEnvironments(
  items: CustomDispatchEnvironment[],
  filePath = CUSTOM_ENVS_FILE
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ environments: items }, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

export async function createCustomEnvironment(
  input: CreateCustomEnvironmentInput,
  filePath = CUSTOM_ENVS_FILE
): Promise<CustomDispatchEnvironment> {
  const cwd = expandHomeDir(typeof input.cwd === "string" ? input.cwd : "");
  if (!cwd) throw new Error("Seleccioná al menos una carpeta principal");
  if (!(await dirExists(cwd))) {
    throw new Error(`La carpeta no existe o no es un directorio: ${cwd}`);
  }

  const rawExtras = Array.isArray(input.additionalDirs) ? input.additionalDirs : [];
  if (rawExtras.length > MAX_CUSTOM_EXTRA_DIRS) {
    throw new Error(`Máximo ${MAX_CUSTOM_EXTRA_DIRS} carpetas adicionales`);
  }
  const extraSet = new Set<string>();
  const additionalDirs: string[] = [];
  for (const raw of rawExtras) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = expandHomeDir(raw);
    if (!resolved || resolved === cwd || extraSet.has(resolved)) continue;
    if (!(await dirExists(resolved))) {
      throw new Error(`La carpeta adicional no existe: ${resolved}`);
    }
    extraSet.add(resolved);
    additionalDirs.push(resolved);
  }

  const name =
    typeof input.name === "string" && input.name.trim() !== ""
      ? input.name.trim().slice(0, 80)
      : path.basename(cwd) || cwd;
  const provider: DispatchProvider | "all" =
    input.provider === "claude" || input.provider === "codex" || input.provider === "antigravity"
      ? input.provider
      : "all";

  const id = `custom-${slugify(name)}-${crypto.randomBytes(3).toString("hex")}`;
  const created: CustomDispatchEnvironment = {
    id,
    name,
    cwd,
    additionalDirs,
    provider,
    createdAt: new Date().toISOString(),
  };

  const existing = await loadCustomEnvironments(filePath);
  await saveCustomEnvironments([created, ...existing], filePath);
  return created;
}

export async function deleteCustomEnvironment(
  id: string,
  filePath = CUSTOM_ENVS_FILE
): Promise<boolean> {
  const cleanId = id.trim();
  if (!cleanId) return false;
  const existing = await loadCustomEnvironments(filePath);
  const next = existing.filter((e) => e.id !== cleanId);
  if (next.length === existing.length) return false;
  await saveCustomEnvironments(next, filePath);
  return true;
}

export async function browseDirectories(
  rawDir?: string,
  opts?: { showHidden?: boolean }
): Promise<DirectoryBrowseResponse> {
  const home = os.homedir();
  const rootCandidates = [
    { label: "Projects", path: path.join(home, "Projects") },
    { label: "projects", path: path.join(home, "projects") },
    { label: "Home", path: home },
    { label: "Desktop", path: path.join(home, "Desktop") },
    { label: "Documents", path: path.join(home, "Documents") },
  ];
  const seenRoots = new Set<string>();
  const roots: { label: string; path: string }[] = [];
  for (const r of rootCandidates) {
    const resolved = path.resolve(r.path);
    if (seenRoots.has(resolved)) continue;
    if (await dirExists(resolved)) {
      seenRoots.add(resolved);
      roots.push({ label: r.label, path: resolved });
    }
  }

  let target = typeof rawDir === "string" && rawDir.trim() !== "" ? expandHomeDir(rawDir) : "";
  if (!target) {
    target = roots[0]?.path ?? home;
  }
  if (!(await dirExists(target))) {
    throw new Error(`La carpeta no existe: ${target}`);
  }

  const showHidden = opts?.showHidden === true;
  const rawEntries = await fs.readdir(target, { withFileTypes: true }).catch(() => {
    throw new Error(`Sin permisos para leer la carpeta: ${target}`);
  });

  const entries: DirectoryEntry[] = [];
  const candidates = rawEntries.filter((e) => {
    if (e.name === ".git" || e.name === "node_modules") return false;
    if (!showHidden && e.name.startsWith(".")) return false;
    return e.isDirectory() || e.isSymbolicLink();
  });

  const checked = await Promise.all(
    candidates.map(async (e): Promise<DirectoryEntry | null> => {
      const full = path.join(target, e.name);
      if (e.isSymbolicLink() && !(await dirExists(full))) return null;
      return {
        name: e.name,
        path: full,
        isGitRepo: await isGitDir(full),
      };
    })
  );
  for (const item of checked) {
    if (item) entries.push(item);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parentDir = path.dirname(target);
  return {
    path: target,
    parent: parentDir !== target ? parentDir : null,
    home,
    isGitRepo: await isGitDir(target),
    roots,
    entries,
  };
}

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

async function activeTmuxPanes(tmuxBin: string | null): Promise<Set<string>> {
  if (!tmuxBin) return new Set();
  const { stdout } = await run(tmuxBin, [
    "list-panes",
    "-a",
    "-F",
    "#{session_name}:#{window_index}.#{pane_index}",
  ]).catch(() => ({ stdout: "" }));
  return new Set(
    stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

async function tmuxTargetExists(tmuxBin: string | null, target: string): Promise<boolean> {
  if (!tmuxBin) return false;
  if (target.includes(":")) {
    return (await activeTmuxPanes(tmuxBin)).has(target);
  }
  return (await activeTmuxSessions(tmuxBin)).has(target);
}

const TRUST_PROMPT_RE =
  /Quick safety check|Yes, I trust this folder|Yes, add it|No, start without it|Do you trust the contents of this directory|trust this directory/i;
const FINISHED_RE = /\[agent-board\] Sesión finalizada/;
const SAFE_TMUX_NAME_RE = /^ab-[a-z0-9-]+$/;
// Accepts either a dispatch session name ("ab-...") or any tmux pane target ("3:0.0", "work:1.2").
export const SAFE_TMUX_TARGET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?::\d+\.\d+)?$/;
const DIVIDER_RE = /^\s*[─━═]{20,}\s*$/;
const NAV_FOOTER_RE =
  /(?:(?:↑\/↓|to)\s*navigate|enter\s+(?:to\s+)?(?:select|confirm|submit)|space\s+(?:to\s+)?toggle|tab\s+to\b|to\s+submit)/i;
const PROMPT_FOOTER_RE = new RegExp(
  `${NAV_FOOTER_RE.source}|^\\s*(?:press\\s+)?esc\\s+to\\s+cancel\\s*$`,
  "i"
);
const OPTION_LINE_RE =
  /^(\s*)([❯›>])?\s*(?:(?:\[([ xX✓✔])\]|([☐☑☒]))\s+)?(\d+)\.\s+(?:(?:\[([ xX✓✔])\]|([☐☑☒]))\s+)?(.+)$/;
const ASK_HEADER_RE = /^Ask\s*[·•:\-]\s*(.+)$/i;
const CUSTOM_OPTION_RE =
  /^(?:Type something else|Other|Chat about this|Tell Claude what to do differently|Write-?in\b|Write (?:something else|your own|a custom))/i;
const SUBMIT_OPTION_RE = /^(?:Submit(?: answers)?|Next|Confirm|Done)$/i;
const IDLE_STATUS_BAR_RE = /Model:\s*\S+.*Context:|auto mode on|\?\s*for shortcuts/i;
const BLOCKING_DIALOG_FOOTER_RE =
  /(?:^|[·•|]\s*)(?:press\s+)?esc\s+to\s+(?:go\s+back|close|exit)\b/i;

export function detectTmuxBlockingDialog(stdout: string): string | null {
  if (!stdout || FINISHED_RE.test(stdout) || TRUST_PROMPT_RE.test(stdout)) return null;
  const nonEmpty = stdout
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !DIVIDER_RE.test(l));
  if (nonEmpty.length === 0) return null;
  const tail = nonEmpty.slice(-6);
  if (tail.some((l) => IDLE_STATUS_BAR_RE.test(l))) return null;
  const footerCandidates = nonEmpty.slice(-3);
  const hit = footerCandidates.find((l) => BLOCKING_DIALOG_FOOTER_RE.test(l));
  return hit ?? null;
}

export function parseTmuxInteractivePrompt(stdout: string): TmuxInteractivePrompt | null {
  if (!stdout || FINISHED_RE.test(stdout) || TRUST_PROMPT_RE.test(stdout)) return null;

  const rawLines = stdout.replace(/\r\n/g, "\n").split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop();
  if (rawLines.length === 0) return null;

  let startIdx = 0;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (DIVIDER_RE.test(rawLines[i])) {
      startIdx = i + 1;
      break;
    }
  }
  let block = rawLines.slice(startIdx);
  const nonEmptyCount = block.filter((l) => l.trim() !== "").length;
  if (nonEmptyCount < 3) {
    block = rawLines.slice(-35);
  }

  // Normal idle Claude CLI prompt ends with the status bar (`Model: ... | Context: ...`).
  if (block.slice(-5).some((l) => IDLE_STATUS_BAR_RE.test(l))) return null;

  // Require an interactive navigation/selection footer near the bottom so normal
  // numbered lists in agent prose are never mistaken for an interactive menu.
  let footerIdx = -1;
  let checkedNonEmpty = 0;
  for (let i = block.length - 1; i >= 0 && checkedNonEmpty < 4; i--) {
    const trimmed = block[i].trim();
    if (trimmed === "") continue;
    checkedNonEmpty++;
    if (PROMPT_FOOTER_RE.test(trimmed)) {
      footerIdx = i;
      break;
    }
  }
  if (footerIdx === -1) return null;

  const footerText = block[footerIdx].trim();
  const hasNavFooter = NAV_FOOTER_RE.test(footerText);
  const body = block.slice(0, footerIdx);

  let header = "";
  const questionLines: string[] = [];
  const options: TmuxInteractiveOption[] = [];
  let prevWasBlank = false;

  for (const rawLine of body) {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      prevWasBlank = true;
      continue;
    }
    if (DIVIDER_RE.test(trimmed)) {
      prevWasBlank = false;
      continue;
    }

    const m = rawLine.match(OPTION_LINE_RE);
    if (m) {
      const num = Number(m[5]);
      if (num === options.length + 1) {
        const label = m[8].trim();
        const bracketBox = m[3] ?? m[6];
        const unicodeBox = m[4] ?? m[7];
        const hasCheckbox = bracketBox !== undefined || unicodeBox !== undefined;
        const selected =
          (bracketBox !== undefined && bracketBox.trim() !== "") ||
          unicodeBox === "☑" ||
          unicodeBox === "☒";
        // A bare column-0 "> 1. ..." can be a CLI user-input prompt, unless the pane
        // explicitly displays an interactive menu navigation/selection footer (e.g. agy).
        const focused = Boolean(m[2]) && (hasNavFooter || !(m[2] === ">" && m[1] === ""));
        options.push({
          num,
          label,
          description: "",
          focused,
          selected,
          hasCheckbox,
          isCustom: CUSTOM_OPTION_RE.test(label),
          isSubmit: SUBMIT_OPTION_RE.test(label),
        });
        prevWasBlank = false;
        continue;
      }
    }

    if (options.length === 0) {
      if (header === "") {
        const hm = trimmed.match(ASK_HEADER_RE);
        if (hm) {
          header = hm[1].trim();
          prevWasBlank = false;
          continue;
        }
      }
      // Skip multi-question tab navigation bars (e.g. "← □ Q1 □ Q2 ✓ Submit →").
      if (/^←.*→$/.test(trimmed)) {
        prevWasBlank = false;
        continue;
      }
      const cleaned = trimmed.replace(/^[│┃]\s*/, "").trim();
      if (cleaned !== "") questionLines.push(cleaned);
    } else if (/^\s{3,}/.test(rawLine) && !PROMPT_FOOTER_RE.test(trimmed)) {
      const cur = options[options.length - 1];
      cur.description = cur.description !== "" ? `${cur.description} ${trimmed}` : trimmed;
    } else if (!prevWasBlank && !PROMPT_FOOTER_RE.test(trimmed) && !/^[│┃]/.test(trimmed)) {
      const cur = options[options.length - 1];
      cur.label = `${cur.label} ${trimmed}`;
      cur.isCustom = CUSTOM_OPTION_RE.test(cur.label);
      cur.isSubmit = SUBMIT_OPTION_RE.test(cur.label);
    }
    prevWasBlank = false;
  }

  if (options.length < 2) return null;
  if (questionLines.length === 0 && header === "") return null;
  const focused = options.find((o) => o.focused);
  if (!focused) return null;

  return {
    ...(header !== "" ? { header } : {}),
    question: questionLines.join("\n").trim(),
    multiSelect: options.some((o) => o.hasCheckbox) || /space\s+(?:to\s+)?toggle/i.test(footerText),
    allowCustom: options.some((o) => o.isCustom),
    focusedNum: focused.num,
    options,
  };
}

function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

function panePromptToPendingQuestion(panePrompt: TmuxInteractivePrompt, at?: string): PendingQuestion {
  const options = panePrompt.options
    .filter((o) => !o.isCustom)
    .map((o) => ({
      label: o.label,
      ...(o.description !== "" ? { description: o.description } : {}),
    }));
  return {
    kind: "prompt",
    questions: [
      {
        ...(panePrompt.header ? { header: panePrompt.header } : {}),
        question: panePrompt.question || "Confirmación requerida en la terminal",
        multiSelect: panePrompt.multiSelect,
        options,
      },
    ],
    activeIndex: 0,
    allowCustom: panePrompt.allowCustom,
    ...(at ? { at } : {}),
  };
}

export function enrichSessionWithTmuxPrompt(
  session: FleetSession,
  panePrompt: TmuxInteractivePrompt | null
): FleetSession {
  if (!panePrompt) return session;

  // Guard against echoing the user's own numbered list message as an interactive agent prompt.
  const existing = session.pendingQuestion ?? null;
  if (!existing && session.lastMessageRole === "user" && session.lastMessage) {
    const userNorm = normalizeForMatch(session.lastMessage);
    const selectable = panePrompt.options.filter((o) => !o.isCustom && !o.isSubmit);
    if (
      selectable.length >= 2 &&
      selectable.every((o) => {
        const lbl = normalizeForMatch(o.label);
        return lbl !== "" && userNorm.includes(lbl);
      })
    ) {
      return session;
    }
  }

  let pendingQuestion: PendingQuestion;

  if (existing && existing.questions.length > 0) {
    const paneQ = normalizeForMatch(panePrompt.question);
    const paneHeader = normalizeForMatch(panePrompt.header ?? "");
    const paneFirstOpt = normalizeForMatch(panePrompt.options[0]?.label ?? "");

    const matchedIdx = existing.questions.findIndex((q) => {
      const nq = normalizeForMatch(q.question);
      if (paneQ !== "" && nq !== "" && (nq.includes(paneQ) || paneQ.includes(nq))) return true;
      const nh = normalizeForMatch(q.header ?? "");
      if (paneHeader !== "" && nh !== "" && paneHeader === nh) return true;
      const nFirst = normalizeForMatch(q.options[0]?.label ?? "");
      if (
        paneFirstOpt !== "" &&
        nFirst !== "" &&
        (paneFirstOpt === nFirst ||
          (paneFirstOpt.length >= 12 &&
            (nFirst.startsWith(paneFirstOpt) || paneFirstOpt.startsWith(nFirst))))
      ) {
        return true;
      }
      return false;
    });

    if (matchedIdx !== -1) {
      pendingQuestion = {
        ...existing,
        activeIndex: matchedIdx,
        allowCustom: panePrompt.allowCustom || existing.allowCustom,
      };
    } else {
      // E.g. multi-question review/submit screen or a separate permission prompt.
      pendingQuestion = panePromptToPendingQuestion(panePrompt, existing.at ?? session.lastActivity);
    }
  } else {
    pendingQuestion = panePromptToPendingQuestion(panePrompt, session.lastActivity);
  }

  return {
    ...session,
    status: "waiting_user",
    liveStatus: "waiting_input",
    pendingQuestion,
  };
}

async function inspectTmuxPane(
  tmuxBin: string,
  sessionName: string
): Promise<{
  state: TmuxDispatchState;
  snippet: string;
  interactivePrompt: TmuxInteractivePrompt | null;
  blockingDialog: string | null;
}> {
  const { stdout } = await run(tmuxBin, ["capture-pane", "-t", sessionName, "-p", "-S", "-45"]).catch(
    () => ({ stdout: "" })
  );
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^[─━═\-]+$/.test(l));
  const snippet = lines.slice(-2).join(" · ").slice(0, 140);
  if (FINISHED_RE.test(stdout)) {
    return { state: "finished", snippet, interactivePrompt: null, blockingDialog: null };
  }
  if (TRUST_PROMPT_RE.test(stdout)) {
    const folderMatch = stdout.match(/Accessing workspace:\s*\n+\s*(\/[^\n]+)/i) ??
      stdout.match(/(?:directory|folder):\s*(\/[^\n]+)/i);
    const folder = folderMatch ? folderMatch[1].trim() : "";
    return {
      state: "needs_trust",
      snippet: folder ? `Confirmar confianza para ${folder}` : "Confirmar confianza de carpeta en CLI",
      interactivePrompt: null,
      blockingDialog: null,
    };
  }
  const interactivePrompt = parseTmuxInteractivePrompt(stdout);
  const blockingDialog = detectTmuxBlockingDialog(stdout);
  return { state: "running", snippet, interactivePrompt, blockingDialog };
}

const dispatchHistoryCache = new Map<string, { mtimeMs: number; size: number; records: DispatchRecord[] }>();

export async function readAllDispatchHistory(historyFile = HISTORY_FILE): Promise<DispatchRecord[]> {
  const st = await fs.stat(historyFile).catch(() => null);
  if (st === null || !st.isFile()) return [];
  const hit = dispatchHistoryCache.get(historyFile);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.records;

  const raw = await fs.readFile(historyFile, "utf8").catch(() => "");
  if (raw === "") return [];
  const records: DispatchRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as DispatchRecord);
    } catch {
      /* ignore corrupt line */
    }
  }
  dispatchHistoryCache.set(historyFile, { mtimeMs: st.mtimeMs, size: st.size, records });
  return records;
}

/**
 * Resolves custom user-given dispatch names for both live and historical sessions so
 * session names survive tmux exits and server restarts.
 * Original launch dispatches (no `sessionId`) take precedence over later resume records
 * (which may have captured an auto-generated title after a restart).
 */
export interface ResolvedDispatchMeta {
  name?: string;
  environmentId?: string;
  environmentName?: string;
}

export function resolveDispatchMetadata(
  sessions: {
    id: string;
    provider: string;
    projectPath: string | null;
    startedAt: string;
  }[],
  dispatches: DispatchRecord[]
): Map<string, ResolvedDispatchMeta> {
  const out = new Map<string, ResolvedDispatchMeta>();
  if (sessions.length === 0 || dispatches.length === 0) return out;

  const launchDispatches = dispatches.filter((d) => !d.sessionId);
  const resumeDispatches = dispatches.filter((d) => Boolean(d.sessionId));
  const claimedLaunch = new Set<string>();

  // Pass 1: match original launch dispatches by provider + cwd + start timestamp window.
  // Process earliest sessions first for deterministic 1-to-1 matching.
  const ordered = [...sessions].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  for (const s of ordered) {
    const sStart = Date.parse(s.startedAt);
    if (!Number.isFinite(sStart)) continue;

    let best: { d: DispatchRecord; delta: number } | null = null;
    for (const d of launchDispatches) {
      if (claimedLaunch.has(d.id)) continue;
      if (d.provider !== s.provider) continue;
      const dStart = Date.parse(d.at);
      if (!Number.isFinite(dStart)) continue;
      const diff = sStart - dStart;
      if (diff < -60_000 || diff > 30 * 60_000) continue;

      const pathMatches =
        s.projectPath !== null
          ? s.projectPath === d.cwd || s.projectPath.startsWith(d.cwd + "/")
          : Math.abs(diff) <= 30_000;
      if (!pathMatches) continue;

      const delta = Math.abs(diff);
      if (best === null || delta < best.delta) best = { d, delta };
    }

    if (best !== null) {
      claimedLaunch.add(best.d.id);
      const name = best.d.name?.trim() || "";
      const envId = best.d.environmentId?.trim() || "";
      const envName = best.d.environmentName?.trim() || "";
      if (name || envId || envName) {
        out.set(s.id, {
          ...(name ? { name } : {}),
          ...(envId ? { environmentId: envId } : {}),
          ...(envName ? { environmentName: envName } : {}),
        });
      }
    }
  }

  // Pass 2: fallback to explicit sessionId on resume records when no original launch matched.
  for (const d of resumeDispatches) {
    const sid = d.sessionId;
    if (!sid || !sessions.some((s) => s.id === sid)) continue;
    const prev = out.get(sid);
    const nm = d.name?.trim() || "";
    const envId = d.environmentId?.trim() || "";
    const envName = d.environmentName?.trim() || "";
    const next: ResolvedDispatchMeta = {
      ...(prev ?? {}),
      ...(!prev?.name && nm ? { name: nm } : {}),
      ...(!prev?.environmentId && envId.startsWith("custom-") ? { environmentId: envId } : {}),
      ...(!prev?.environmentName && envId.startsWith("custom-") && envName ? { environmentName: envName } : {}),
    };
    if (next.name || next.environmentId || next.environmentName) {
      out.set(sid, next);
    }
  }

  return out;
}

export function resolveDispatchNames(
  sessions: {
    id: string;
    provider: string;
    projectPath: string | null;
    startedAt: string;
  }[],
  dispatches: DispatchRecord[]
): Map<string, string> {
  const meta = resolveDispatchMetadata(sessions, dispatches);
  const out = new Map<string, string>();
  for (const [id, m] of meta) {
    if (m.name) out.set(id, m.name);
  }
  return out;
}

export async function readRecentDispatches(tmuxBin: string | null, limit = 12): Promise<DispatchRecord[]> {
  const [records, aliveSet] = await Promise.all([
    readAllDispatchHistory(),
    activeTmuxSessions(tmuxBin),
  ]);
  if (records.length === 0) return [];
  const latest = records.slice(-limit).reverse();
  return Promise.all(
    latest.map(async (rec) => {
      const alive = aliveSet.has(rec.tmuxSession);
      if (!alive || !tmuxBin) {
        return { ...rec, alive: false, tmuxState: "ended" as const, interactivePrompt: null };
      }
      const info = await inspectTmuxPane(tmuxBin, rec.tmuxSession);
      return {
        ...rec,
        alive: true,
        tmuxState: info.state,
        paneSnippet: info.snippet,
        interactivePrompt: info.interactivePrompt,
      };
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

export function buildTmuxAttachCommand(tmuxBin: string, target: string): string {
  const colon = target.indexOf(":");
  if (colon === -1) {
    return `${shQuote(tmuxBin)} attach -t ${shQuote(target)}`;
  }
  const sess = target.slice(0, colon);
  const dot = target.indexOf(".", colon);
  const win = dot === -1 ? target : target.slice(0, dot);
  return `${shQuote(tmuxBin)} select-window -t ${shQuote(win)} \\; select-pane -t ${shQuote(target)} \\; attach -t ${shQuote(sess)}`;
}

export async function attachTmuxDispatch(
  cfg: AppConfig,
  tmuxSession: string
): Promise<{ app: "iTerm" | "Terminal"; tmuxSession: string }> {
  if (!SAFE_TMUX_TARGET_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");
  if (!(await tmuxTargetExists(tmuxBin, tmuxSession))) {
    throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  }
  const app = await openTerminalTab(os.homedir(), buildTmuxAttachCommand(tmuxBin, tmuxSession));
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

interface DiscoveredTmuxPane {
  target: string; // "session:window.pane"
  session: string;
  provider: DispatchProvider;
  cwd: string;
  pids: Set<number>;
}

const AGY_CMD_RE = /(?:^|\/)agy(?:\s|$)/;
const AGY_BG_RE = /(?:^|\/)agy\s+(?:server|mic-serve|--hub)\b/;
const CLAUDE_CMD_RE = /(?:^|\/)claude(?:\s|$)/;
const CODEX_CMD_RE = /(?:^|\/)codex(?:\s|$)/;

function detectProviderFromCmd(cmd: string): DispatchProvider | null {
  const clean = cmd.trim();
  if (!clean) return null;
  if (AGY_CMD_RE.test(clean) && !AGY_BG_RE.test(clean)) return "antigravity";
  if (CLAUDE_CMD_RE.test(clean)) return "claude";
  if (CODEX_CMD_RE.test(clean)) return "codex";
  return null;
}

async function scanTmuxPanesAndProcesses(tmuxBin: string): Promise<{
  dispatchPids: Map<string, Set<number>>;
  agentPanes: DiscoveredTmuxPane[];
}> {
  const [panesOut, psOut] = await Promise.all([
    run(tmuxBin, [
      "list-panes",
      "-a",
      "-F",
      "#{session_name}|#{window_index}|#{pane_index}|#{pane_pid}|#{pane_current_path}|#{pane_current_command}",
    ]).then(
      (r) => r.stdout,
      () => ""
    ),
    run("ps", ["-eo", "pid=,ppid=,args="]).then(
      (r) => r.stdout,
      () => ""
    ),
  ]);

  interface RawPane {
    session: string;
    target: string;
    panePid: number;
    cwd: string;
    currentCmd: string;
  }

  const rawPanes: RawPane[] = [];
  for (const line of panesOut.split("\n")) {
    const parts = line.trim().split("|");
    if (parts.length < 6) continue;
    const [session, win, pane, pidStr, cwd, ...cmdParts] = parts;
    const panePid = Number(pidStr);
    if (!session || !Number.isInteger(panePid) || panePid <= 0) continue;
    const target = `${session}:${win}.${pane}`;
    rawPanes.push({
      session,
      target,
      panePid,
      cwd: cwd.replace(/\/+$/, "") || "/",
      currentCmd: cmdParts.join("|").trim(),
    });
  }
  if (rawPanes.length === 0) return { dispatchPids: new Map(), agentPanes: [] };

  const children = new Map<number, number[]>();
  const argsByPid = new Map<number, string>();
  for (const line of psOut.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    argsByPid.set(pid, m[3].trim());
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }

  const collectTree = (rootPid: number): Set<number> => {
    const set = new Set<number>();
    const queue = [rootPid];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (set.has(cur)) continue;
      set.add(cur);
      for (const ch of children.get(cur) ?? []) queue.push(ch);
    }
    return set;
  };

  const dispatchPids = new Map<string, Set<number>>();
  const agentPanes: DiscoveredTmuxPane[] = [];

  for (const p of rawPanes) {
    const tree = collectTree(p.panePid);
    if (SAFE_TMUX_NAME_RE.test(p.session)) {
      const existing = dispatchPids.get(p.session) ?? new Set<number>();
      for (const pid of tree) existing.add(pid);
      dispatchPids.set(p.session, existing);
      continue;
    }
    if (!SAFE_TMUX_TARGET_RE.test(p.target)) continue;

    let provider = detectProviderFromCmd(p.currentCmd);
    if (!provider) {
      for (const pid of tree) {
        const detected = detectProviderFromCmd(argsByPid.get(pid) ?? "");
        if (detected) {
          provider = detected;
          break;
        }
      }
    }
    if (!provider) continue;
    agentPanes.push({
      target: p.target,
      session: p.session,
      provider,
      cwd: p.cwd,
      pids: tree,
    });
  }

  return { dispatchPids, agentPanes };
}

export interface MatchedTmuxInfo {
  tmuxSession: string;
  interactivePrompt: TmuxInteractivePrompt | null;
}

export async function matchSessionsToTmux(
  cfg: AppConfig,
  sessions: {
    id: string;
    provider: string;
    pid: number | null;
    projectPath: string | null;
    startedAt: string;
    lastActivity?: string;
    liveStatus: string;
  }[],
  liveDispatches: DispatchRecord[]
): Promise<Map<string, MatchedTmuxInfo>> {
  const result = new Map<string, MatchedTmuxInfo>();
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) return result;

  const runningDispatches = liveDispatches.filter((d) => d.alive && d.tmuxState === "running");
  const { dispatchPids, agentPanes } = await scanTmuxPanesAndProcesses(tmuxBin);
  const runningByTmux = new Map(runningDispatches.map((d) => [d.tmuxSession, d]));
  const claimedTmux = new Set<string>();

  // --- Dispatches launched by Agent Board (ab-*) ---
  if (runningDispatches.length > 0) {
    // Pass 0: exact sessionId match (for resumed sessions linked explicitly).
    for (const s of sessions) {
      const direct = runningDispatches.find(
        (d) => !claimedTmux.has(d.tmuxSession) && d.sessionId === s.id
      );
      if (direct) {
        result.set(s.id, {
          tmuxSession: direct.tmuxSession,
          interactivePrompt: direct.interactivePrompt ?? null,
        });
        claimedTmux.add(direct.tmuxSession);
      }
    }

    // Pass 1: exact PID match (Claude CLI registers its live PID).
    for (const s of sessions) {
      if (result.has(s.id) || s.pid === null) continue;
      for (const [tmuxSession, pids] of dispatchPids.entries()) {
        const d = runningByTmux.get(tmuxSession);
        if (!d) continue;
        if (pids.has(s.pid)) {
          result.set(s.id, { tmuxSession, interactivePrompt: d.interactivePrompt ?? null });
          claimedTmux.add(tmuxSession);
          break;
        }
      }
    }

    // Pass 2: fallback for providers without PID registry (Codex, Antigravity)
    // matching provider + cwd (or subpath) + launch window. Live sessions win first,
    // followed by idle/dismissed sessions so old dispatches stay linked and never appear as "booting".
    for (const onlyLive of [true, false]) {
      for (const s of sessions) {
        if (result.has(s.id)) continue;
        const live = s.liveStatus === "working" || s.liveStatus === "waiting_input";
        if (onlyLive !== live) continue;
        const sStart = Date.parse(s.startedAt);
        if (!Number.isFinite(sStart)) continue;

        let best: { d: DispatchRecord; delta: number } | null = null;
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
          if (diff < -60_000 || diff > 30 * 60_000) continue;
          const delta = Math.abs(diff);
          if (best === null || delta < best.delta) best = { d, delta };
        }
        if (best !== null) {
          result.set(s.id, {
            tmuxSession: best.d.tmuxSession,
            interactivePrompt: best.d.interactivePrompt ?? null,
          });
          claimedTmux.add(best.d.tmuxSession);
        }
      }
    }
  }

  // --- Manually started agent CLIs inside any user tmux pane (e.g. "3:0.0") ---
  if (agentPanes.length > 0) {
    const claimedPanes = new Set<string>();
    const pendingInspect: { sessionId: string; target: string }[] = [];

    // Pass 1: exact PID match for providers with live PID registry (Claude).
    for (const s of sessions) {
      if (result.has(s.id) || s.pid === null) continue;
      for (const pane of agentPanes) {
        if (claimedPanes.has(pane.target)) continue;
        if (pane.pids.has(s.pid)) {
          claimedPanes.add(pane.target);
          pendingInspect.push({ sessionId: s.id, target: pane.target });
          break;
        }
      }
    }

    // Pass 2: provider + cwd match for live sessions (working first, then most recent).
    const liveCandidates = sessions
      .filter((s) => !result.has(s.id) && (s.liveStatus === "working" || s.liveStatus === "waiting_input"))
      .sort((a, b) => {
        const wa = a.liveStatus === "working" ? 0 : 1;
        const wb = b.liveStatus === "working" ? 0 : 1;
        if (wa !== wb) return wa - wb;
        return (b.lastActivity ?? b.startedAt).localeCompare(a.lastActivity ?? a.startedAt);
      });

    for (const s of liveCandidates) {
      if (s.projectPath === null) continue;
      const sPath = s.projectPath.replace(/\/+$/, "") || "/";
      const exact = agentPanes.find(
        (p) => !claimedPanes.has(p.target) && p.provider === s.provider && p.cwd === sPath
      );
      const nested =
        exact ??
        agentPanes.find(
          (p) =>
            !claimedPanes.has(p.target) &&
            p.provider === s.provider &&
            (sPath.startsWith(p.cwd + "/") || p.cwd.startsWith(sPath + "/"))
        );
      if (nested) {
        claimedPanes.add(nested.target);
        pendingInspect.push({ sessionId: s.id, target: nested.target });
      }
    }

    if (pendingInspect.length > 0) {
      const inspected = await Promise.all(
        pendingInspect.map(async (item) => ({
          ...item,
          info: await inspectTmuxPane(tmuxBin, item.target),
        }))
      );
      for (const item of inspected) {
        result.set(item.sessionId, {
          tmuxSession: item.target,
          interactivePrompt: item.info.interactivePrompt,
        });
      }
    }
  }

  return result;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SavedDispatchAttachment {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  isImage: boolean;
}

export interface ReplyTmuxDispatchResult {
  tmuxSession: string;
  sentAt: string;
  sentText?: string;
  attachments?: { name: string; mimeType?: string; size: number; path: string }[];
}

export async function replyToTmuxDispatch(
  cfg: AppConfig,
  tmuxSession: string,
  text: string,
  rawAttachments?: DispatchAttachmentInput[]
): Promise<ReplyTmuxDispatchResult> {
  if (!SAFE_TMUX_TARGET_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const cleanText = text.trim();
  const incomingAttachments = Array.isArray(rawAttachments)
    ? rawAttachments.filter((a) => a && typeof a.dataBase64 === "string" && a.dataBase64 !== "")
    : [];
  if (!cleanText && incomingAttachments.length === 0) {
    throw new Error("Escribí un mensaje o adjuntá un archivo");
  }
  if (cleanText.length > 16_000) throw new Error("El mensaje es demasiado largo");
  if (incomingAttachments.length > MAX_ATTACHMENTS) {
    throw new Error(`Máximo ${MAX_ATTACHMENTS} archivos adjuntos por mensaje`);
  }

  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");

  if (!(await tmuxTargetExists(tmuxBin, tmuxSession))) {
    throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  }

  const pane = await inspectTmuxPane(tmuxBin, tmuxSession);
  if (pane.state === "needs_trust") {
    throw new Error("Primero aprobá la confianza de la carpeta en la Mac");
  }
  if (pane.state === "finished") {
    throw new Error("La sesión CLI ya finalizó");
  }
  const liveClaude =
    !pane.blockingDialog && cfg.claudeSessionsDir
      ? await findLiveClaudeByTmux(cfg, tmuxSession).catch(() => null)
      : null;
  const claudeDialogOpen =
    liveClaude !== null &&
    liveClaude.status === "waiting" &&
    /dialog/i.test(liveClaude.waitingFor);
  if (pane.blockingDialog || claudeDialogOpen) {
    throw new Error(
      "La sesión tiene un diálogo abierto en la terminal (por ej. /mcp) y no puede recibir mensajes. Cerralo en tmux o usá «Reactivar forzado»."
    );
  }

  await fs.mkdir(DISPATCH_DIR, { recursive: true, mode: 0o700 });
  const tag = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  let attachmentsDir = "";
  let savedAttachments: SavedDispatchAttachment[] = [];
  if (incomingAttachments.length > 0) {
    attachmentsDir = path.join(DISPATCH_DIR, `reply-${tag}-files`);
    savedAttachments = await saveUploadedAttachments(incomingAttachments, attachmentsDir);
    pruneOldReplyAttachmentDirs().catch(() => {});
  }

  const finalText = composePrompt(
    cleanText,
    [],
    savedAttachments.map((a) => a.path)
  );
  if (!finalText) {
    if (attachmentsDir) await fs.rm(attachmentsDir, { recursive: true, force: true }).catch(() => {});
    throw new Error("Escribí un mensaje o adjuntá un archivo");
  }

  const bufName = `ab-reply-${tag}`;
  const tmpFile = path.join(DISPATCH_DIR, `.reply-${tag}.txt`);

  // Use bracketed paste (-p) so multi-line prompts and attachment blocks are inserted intact
  // without embedded newlines prematurely triggering Enter in modern CLI TUIs (Claude/Codex/agy).
  await fs.writeFile(tmpFile, finalText, { mode: 0o600 });
  try {
    await run(tmuxBin, ["load-buffer", "-b", bufName, tmpFile]);
    await run(tmuxBin, ["paste-buffer", "-p", "-d", "-b", bufName, "-t", tmuxSession]);
    // Brief pause so modern TUIs (Claude/Codex/agy) finish ingesting pasted text before Enter submits.
    await delay(220);
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);
  } catch (e) {
    if (attachmentsDir) await fs.rm(attachmentsDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }

  return {
    tmuxSession,
    sentAt: new Date().toISOString(),
    ...(savedAttachments.length > 0
      ? {
          sentText: finalText,
          attachments: savedAttachments.map(({ name, mimeType, size, path: filePath }) => ({
            name,
            ...(mimeType ? { mimeType } : {}),
            size,
            path: filePath,
          })),
        }
      : {}),
  };
}

export async function respondToTmuxTrust(
  cfg: AppConfig,
  tmuxSession: string,
  allow: boolean
): Promise<{ tmuxSession: string; action: "trusted" | "cancelled"; tmuxState: TmuxDispatchState }> {
  if (!SAFE_TMUX_TARGET_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");

  if (!(await tmuxTargetExists(tmuxBin, tmuxSession))) {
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

async function pasteIntoTmux(tmuxBin: string, tmuxSession: string, text: string): Promise<void> {
  await fs.mkdir(DISPATCH_DIR, { recursive: true, mode: 0o700 });
  const tag = crypto.randomBytes(4).toString("hex");
  const bufName = `ab-ans-${tag}`;
  const tmpFile = path.join(DISPATCH_DIR, `.ans-${tag}.txt`);
  await fs.writeFile(tmpFile, text, { mode: 0o600 });
  try {
    await run(tmuxBin, ["load-buffer", "-b", bufName, tmpFile]);
    await run(tmuxBin, ["paste-buffer", "-d", "-b", bufName, "-t", tmuxSession]);
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}

async function moveTmuxCursor(
  tmuxBin: string,
  tmuxSession: string,
  fromNum: number,
  toNum: number
): Promise<number> {
  if (fromNum === toNum) return toNum;
  const key = toNum > fromNum ? "Down" : "Up";
  const steps = Math.min(Math.abs(toNum - fromNum), 20);
  for (let i = 0; i < steps; i++) {
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, key]);
    await delay(80);
  }
  return toNum;
}

export async function answerTmuxPrompt(
  cfg: AppConfig,
  tmuxSession: string,
  input: AnswerTmuxPromptInput
): Promise<{ tmuxSession: string; answeredAt: string; nextPrompt: TmuxInteractivePrompt | null }> {
  if (!SAFE_TMUX_TARGET_RE.test(tmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) throw new Error("tmux no disponible");

  if (!(await tmuxTargetExists(tmuxBin, tmuxSession))) {
    throw new Error(`La sesión ${tmuxSession} ya no está activa`);
  }

  const pane = await inspectTmuxPane(tmuxBin, tmuxSession);
  if (pane.state === "needs_trust") {
    throw new Error("Primero aprobá la confianza de la carpeta");
  }
  if (pane.state === "finished") {
    throw new Error("La sesión CLI ya finalizó");
  }
  const prompt = pane.interactivePrompt;
  if (!prompt) {
    throw new Error("No se detectó una pregunta interactiva activa en la terminal");
  }

  if (input.cancel === true) {
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Escape"]);
    await delay(300);
    const after = await inspectTmuxPane(tmuxBin, tmuxSession);
    return { tmuxSession, answeredAt: new Date().toISOString(), nextPrompt: after.interactivePrompt };
  }

  const cleanCustom = typeof input.customText === "string" ? input.customText.replace(/\s+/g, " ").trim() : "";
  if (cleanCustom.length > 4000) {
    throw new Error("La respuesta es demasiado larga");
  }

  const customOpt = prompt.options.find((o) => o.isCustom) ?? null;
  const submitOpt = prompt.options.find((o) => o.isSubmit) ?? null;
  const selectable = prompt.options.filter((o) => !o.isCustom && !o.isSubmit);

  const enterCustomText = async (text: string, placeholderLabel: string) => {
    await pasteIntoTmux(tmuxBin, tmuxSession, text);
    await delay(180);
    // Some TUIs accept typing inline once the custom row is focused, while others
    // require pressing Enter first to open the text input. Verify with capture-pane.
    const { stdout: checkOut } = await run(tmuxBin, ["capture-pane", "-t", tmuxSession, "-p", "-S", "-30"]).catch(
      () => ({ stdout: "" })
    );
    const probe = text.slice(0, Math.min(text.length, 14));
    const landed = probe !== "" && checkOut.includes(probe);
    if (!landed && checkOut.includes(placeholderLabel)) {
      await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);
      await delay(150);
      await pasteIntoTmux(tmuxBin, tmuxSession, text);
      await delay(180);
    }
  };

  if (prompt.multiSelect) {
    const rawIndices = Array.isArray(input.optionIndices)
      ? input.optionIndices
      : typeof input.optionIndex === "number"
        ? [input.optionIndex]
        : [];
    const desired = new Set(
      rawIndices.filter((n) => Number.isInteger(n) && n >= 0 && n < selectable.length)
    );
    if (desired.size === 0 && cleanCustom === "") {
      throw new Error("Seleccioná al menos una opción o escribí una respuesta");
    }

    let cur = prompt.focusedNum;
    for (let i = 0; i < selectable.length; i++) {
      const opt = selectable[i];
      const want = desired.has(i);
      if (opt.selected !== want) {
        cur = await moveTmuxCursor(tmuxBin, tmuxSession, cur, opt.num);
        await delay(60);
        await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Space"]);
        await delay(90);
      }
    }
    if (cleanCustom !== "") {
      if (!customOpt) throw new Error("Esta pregunta no admite texto libre");
      cur = await moveTmuxCursor(tmuxBin, tmuxSession, cur, customOpt.num);
      await delay(100);
      await enterCustomText(cleanCustom, customOpt.label);
    }
    if (submitOpt) {
      cur = await moveTmuxCursor(tmuxBin, tmuxSession, cur, submitOpt.num);
      await delay(80);
    }
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);
  } else if (cleanCustom !== "") {
    if (!customOpt) throw new Error("Esta pregunta no admite texto libre");
    await moveTmuxCursor(tmuxBin, tmuxSession, prompt.focusedNum, customOpt.num);
    await delay(120);
    await enterCustomText(cleanCustom, customOpt.label);
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);
  } else if (typeof input.optionIndex === "number" && Number.isInteger(input.optionIndex)) {
    const nonCustom = prompt.options.filter((o) => !o.isCustom);
    const target = nonCustom[input.optionIndex];
    if (!target) {
      throw new Error(`Opción #${input.optionIndex + 1} fuera de rango`);
    }
    await moveTmuxCursor(tmuxBin, tmuxSession, prompt.focusedNum, target.num);
    await delay(100);
    await run(tmuxBin, ["send-keys", "-t", tmuxSession, "Enter"]);
  } else {
    throw new Error("Indicá una opción o escribí una respuesta");
  }

  await delay(350);
  const after = await inspectTmuxPane(tmuxBin, tmuxSession);
  return {
    tmuxSession,
    answeredAt: new Date().toISOString(),
    nextPrompt: after.interactivePrompt,
  };
}

const WORKSPACE_SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "vendor",
  "venv",
  "__pycache__",
]);

export async function discoverProjectWorkspaces(
  extraDirs?: Iterable<string>,
  rootsOverride?: string[]
): Promise<{ dir: string; name: string; mtimeMs: number }[]> {
  const roots = rootsOverride ?? [path.join(os.homedir(), "Projects"), path.join(os.homedir(), "projects")];
  const found = new Map<string, { dir: string; name: string; mtimeMs: number }>();

  async function inspect(dir: string, depth: number): Promise<void> {
    if (depth > 3) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || WORKSPACE_SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const gitStat = await fs.stat(path.join(full, ".git")).catch(() => null);
      if (gitStat) {
        const st = await fs.stat(full).catch(() => null);
        if (!found.has(full)) {
          found.set(full, { dir: full, name: e.name, mtimeMs: st?.mtimeMs ?? 0 });
        }
        // Workspace containers (e.g. ~/Projects/Picallex) can be git repos themselves while
        // housing nested cloned repos (coherence, interno-corestudio, etc.) as direct children.
        if (depth === 1) await inspect(full, depth + 1);
        continue;
      }
      if (depth < 3) await inspect(full, depth + 1);
    }
  }

  for (const r of roots) {
    if (await dirExists(r)) await inspect(r, 1);
  }

  // Also include git repos the user already opened/trusted in CLI tools outside ~/Projects.
  if (extraDirs) {
    const home = os.homedir();
    await Promise.all(
      [...extraDirs].map(async (rawDir) => {
        const full = path.resolve(rawDir);
        if (!full || full === "/" || full === home || found.has(full)) return;
        if (!(await dirExists(full)) || !(await isGitDir(full))) return;
        const st = await fs.stat(full).catch(() => null);
        found.set(full, { dir: full, name: path.basename(full) || full, mtimeMs: st?.mtimeMs ?? 0 });
      })
    );
  }

  return [...found.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function mergeWorkspaceEnvs(
  provider: DispatchProvider,
  existing: DispatchEnvironment[],
  customEnvs: CustomDispatchEnvironment[],
  workspaces: { dir: string; name: string; mtimeMs: number }[],
  trusted?: Set<string>
): DispatchEnvironment[] {
  const out = [...existing];
  const seenIds = new Set(out.map((e) => e.id));
  const coveredCwds = new Set(out.map((e) => e.cwd));

  for (const c of customEnvs) {
    if (c.provider && c.provider !== "all" && c.provider !== provider) continue;
    if (seenIds.has(c.id)) continue;
    seenIds.add(c.id);
    coveredCwds.add(c.cwd);
    const allDirs = [c.cwd, ...c.additionalDirs];
    out.push({
      id: c.id,
      provider,
      name: c.name,
      cwd: c.cwd,
      additionalDirs: c.additionalDirs,
      meta: {
        custom: true,
        lastUsedAt: Date.parse(c.createdAt) || 0,
        ...(trusted ? { cliTrusted: allDirs.every((dir) => trusted.has(dir)) } : {}),
      },
    });
  }

  for (const ws of workspaces) {
    if (coveredCwds.has(ws.dir)) continue;
    coveredCwds.add(ws.dir);
    out.push({
      id: `dir:${ws.dir}`,
      provider,
      name: ws.name,
      cwd: ws.dir,
      additionalDirs: [],
      meta: {
        lastUsedAt: ws.mtimeMs,
        ...(trusted ? { cliTrusted: trusted.has(ws.dir) } : {}),
      },
    });
  }
  return out;
}

export async function listDispatchOptions(cfg: AppConfig): Promise<DispatchOptionsResponse> {
  const d = cfg.dispatch;
  const home = os.homedir();
  const [
    tmuxBin,
    agyBin,
    claudeBin,
    codexBin,
    agyEnvsRaw,
    claudeEnvsRaw,
    codexEnvsRaw,
    customEnvs,
    claudeTrusted,
    codexTrusted,
  ] = await Promise.all([
    resolveBinary(d.tmuxBin, ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]),
    resolveBinary(d.antigravityBin, [
      path.join(home, ".local", "bin", "agy"),
      "/Applications/Gemini.app/Contents/Helpers/agy",
      "/Applications/Antigravity.app/Contents/Helpers/agy",
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    ]),
    resolveBinary(d.claudeBin, [
      path.join(home, ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      "/usr/bin/claude",
    ]),
    resolveBinary(d.codexBin, [
      path.join(home, ".local", "bin", "codex"),
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/usr/bin/codex",
    ]),
    loadAntigravityEnvironments(d.antigravityProjectsDir),
    loadClaudeEnvironments(d.claudePresetsFile),
    loadCodexEnvironments(d.codexGlobalStateFile),
    loadCustomEnvironments(),
    readClaudeTrustedDirs(),
    readCodexTrustedDirs(),
  ]);

  const workspaces = await discoverProjectWorkspaces([...claudeTrusted, ...codexTrusted]);

  // Merge native desktop presets + user-created custom environments + auto-discovered git repos
  // across all providers so newly cloned repos and multi-folder custom environments are always available.
  const agyEnvs = mergeWorkspaceEnvs("antigravity", agyEnvsRaw, customEnvs, workspaces);
  const claudeEnvs = mergeWorkspaceEnvs("claude", claudeEnvsRaw, customEnvs, workspaces, claudeTrusted);
  const codexEnvs = mergeWorkspaceEnvs("codex", codexEnvsRaw, customEnvs, workspaces, codexTrusted);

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
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const REPLY_ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let lastReplyAttachmentPruneMs = 0;
async function pruneOldReplyAttachmentDirs(): Promise<void> {
  const now = Date.now();
  if (now - lastReplyAttachmentPruneMs < 60 * 60 * 1000) return;
  lastReplyAttachmentPruneMs = now;
  const entries = await fs.readdir(DISPATCH_DIR, { withFileTypes: true }).catch(() => []);
  const cutoff = now - REPLY_ATTACHMENT_TTL_MS;
  await Promise.all(
    entries
      .filter((e) => e.isDirectory() && e.name.startsWith("reply-") && e.name.endsWith("-files"))
      .map(async (e) => {
        const full = path.join(DISPATCH_DIR, e.name);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          await fs.rm(full, { recursive: true, force: true }).catch(() => {});
        }
      })
  );
}

export async function saveUploadedAttachments(
  rawAttachments: DispatchAttachmentInput[],
  attachmentsDir: string
): Promise<SavedDispatchAttachment[]> {
  if (rawAttachments.length > MAX_ATTACHMENTS) {
    throw new Error(`Máximo ${MAX_ATTACHMENTS} archivos adjuntos por mensaje`);
  }
  const saved: SavedDispatchAttachment[] = [];
  let totalBytes = 0;
  const usedNames = new Set<string>();
  let createdDir = false;
  try {
    for (let i = 0; i < rawAttachments.length; i++) {
      const att = rawAttachments[i];
      if (!att || typeof att.dataBase64 !== "string" || att.dataBase64 === "") continue;
      const b64 = att.dataBase64.replace(/^data:[^;]+;base64,/, "");
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0) continue;
      if (buf.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(`El archivo "${att.name}" supera el máximo de 25 MB`);
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new Error("Los adjuntos superan el máximo total de 50 MB");
      }
      if (!createdDir) {
        await fs.mkdir(attachmentsDir, { recursive: true, mode: 0o700 });
        createdDir = true;
      }
      let safeName = sanitizeFilename(att.name, i);
      if (usedNames.has(safeName.toLowerCase())) safeName = `${i + 1}-${safeName}`;
      usedNames.add(safeName.toLowerCase());
      const dest = path.join(attachmentsDir, safeName);
      await fs.writeFile(dest, buf, { mode: 0o600 });
      saved.push({
        path: dest,
        name: safeName,
        mimeType: typeof att.mimeType === "string" ? att.mimeType.trim().slice(0, 120) : "",
        size: buf.length,
        isImage: isImageAttachment(dest, att.mimeType),
      });
    }
    return saved;
  } catch (e) {
    if (createdDir) {
      await fs.rm(attachmentsDir, { recursive: true, force: true }).catch(() => {});
    }
    throw e;
  }
}

export function composePrompt(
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

async function launchDetachedTmux(tmuxBin: string, args: string[]): Promise<void> {
  // On Linux under systemd user services, starting tmux directly puts the tmux server inside
  // agent-board-node.service's cgroup, so restarting the service kills every running agent session.
  // Wrapping the launch in a transient user scope detaches tmux into its own cgroup.
  if (process.platform === "linux") {
    try {
      await run("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", tmuxBin, ...args]);
      return;
    } catch {
      // Fall back to direct tmux invocation (e.g. non-systemd environments / containers).
    }
  }
  await run(tmuxBin, args);
}

export async function launchDispatch(cfg: AppConfig, input: LaunchDispatchInput): Promise<DispatchRecord> {
  const options = await listDispatchOptions(cfg);
  if (!options.tmuxAvailable) {
    throw new Error(
      process.platform === "darwin"
        ? "tmux no está disponible en la Mac"
        : "tmux no está disponible en este equipo"
    );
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
  let savedAttachments: SavedDispatchAttachment[] = [];
  if (rawAttachments.length > 0) {
    attachmentsDir = path.join(DISPATCH_DIR, `${dispatchId}-files`);
    savedAttachments = await saveUploadedAttachments(rawAttachments, attachmentsDir);
    if (savedAttachments.length === 0) attachmentsDir = "";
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
    if (env.meta?.projectId) argv.push("--project", shQuote(env.meta.projectId));
    for (const dir of env.additionalDirs) {
      argv.push("--add-dir", shQuote(dir));
    }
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

  const shellBin =
    (await resolveBinary(process.env.SHELL ?? "", ["/bin/zsh", "/usr/bin/zsh", "/bin/bash", "/usr/bin/bash", "/bin/sh"])) ??
    "/bin/sh";
  const isZsh = path.basename(shellBin) === "zsh";
  const isBash = path.basename(shellBin) === "bash";
  const nodeBinDir = path.dirname(process.execPath);
  const rcLines = isZsh
    ? [
        '[ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile" 2>/dev/null || true',
        '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" 2>/dev/null || true',
      ]
    : isBash
      ? [
          '[ -f "$HOME/.profile" ] && source "$HOME/.profile" 2>/dev/null || true',
          '[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc" 2>/dev/null || true',
        ]
      : ['[ -f "$HOME/.profile" ] && . "$HOME/.profile" 2>/dev/null || true'];
  const scriptLines = [
    `#!${shellBin}`,
    `export PATH=${shQuote(nodeBinDir)}:"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
    ...rcLines,
    `cd ${shQuote(env.cwd)} || exit 1`,
    `PROMPT="$(cat ${shQuote(promptFile)})"`,
    argv.join(" "),
    'code=$?',
    'echo ""',
    'echo "[agent-board] Sesión finalizada (exit $code). Presioná Enter o cerrá tmux."',
    isZsh || isBash ? `exec ${shQuote(shellBin)} -l` : `exec ${shQuote(shellBin)}`,
  ];

  await fs.writeFile(scriptFile, scriptLines.join("\n") + "\n", { mode: 0o700 });

  // Launch detached tmux session so it works even when the screen is locked or headless.
  await launchDetachedTmux(tmuxBin, ["new-session", "-d", "-s", tmuxSession, "-c", env.cwd, shellBin, scriptFile]);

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

export interface ResumeSessionInput {
  id: string;
  provider: string;
  projectPath: string | null;
  title?: string;
  name?: string;
  tmuxSession?: string;
}

export interface ResumeSessionOptions {
  force?: boolean;
  /** Additional tmux session names known to belong to this session (e.g. matched via matchSessionsToTmux). */
  knownTmuxSessions?: string[];
  /** Internal/test override for dispatch history jsonl path. */
  historyFile?: string;
  /** Internal/test override for dispatch script directory. */
  dispatchDir?: string;
}

export interface ResumeSessionResult {
  dispatch: DispatchRecord;
  reused: boolean;
  forced: boolean;
  killedTmuxSessions: string[];
}

export function collectForceKillTmuxTargets(
  sessionId: string,
  history: Pick<DispatchRecord, "sessionId" | "tmuxSession">[],
  activeSessions: ReadonlySet<string>,
  extraTargets: (string | undefined)[] = []
): string[] {
  const targets = new Set<string>();
  for (const d of history) {
    if (d.sessionId === sessionId && SAFE_TMUX_NAME_RE.test(d.tmuxSession) && activeSessions.has(d.tmuxSession)) {
      targets.add(d.tmuxSession);
    }
  }
  for (const raw of extraTargets) {
    const t = typeof raw === "string" ? raw.trim() : "";
    if (t && SAFE_TMUX_NAME_RE.test(t) && activeSessions.has(t)) {
      targets.add(t);
    }
  }
  return [...targets];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function buildResumeCommand(
  provider: DispatchProvider,
  binary: string,
  sessionId: string
): string[] {
  if (provider === "antigravity") {
    return [shQuote(binary), "--mode", "auto", "--resume", shQuote(sessionId)];
  }
  if (provider === "claude") {
    return [shQuote(binary), "--permission-mode", "auto", "--resume", shQuote(sessionId)];
  }
  return [shQuote(binary), "resume", shQuote(sessionId)];
}

async function resolveProviderBinary(cfg: AppConfig, provider: DispatchProvider): Promise<string | null> {
  const d = cfg.dispatch;
  const home = os.homedir();
  if (provider === "antigravity") {
    return resolveBinary(d.antigravityBin, [
      path.join(home, ".local", "bin", "agy"),
      "/Applications/Gemini.app/Contents/Helpers/agy",
      "/Applications/Antigravity.app/Contents/Helpers/agy",
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    ]);
  }
  if (provider === "claude") {
    return resolveBinary(d.claudeBin, [
      path.join(home, ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      "/usr/bin/claude",
    ]);
  }
  return resolveBinary(d.codexBin, [
    path.join(home, ".local", "bin", "codex"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "/usr/bin/codex",
  ]);
}

export async function resumeSessionInTmux(
  cfg: AppConfig,
  session: ResumeSessionInput,
  opts: ResumeSessionOptions = {}
): Promise<ResumeSessionResult> {
  const provider = session.provider as DispatchProvider;
  if (!["antigravity", "claude", "codex"].includes(provider)) {
    throw new Error(`Proveedor no soportado para reactivar en tmux: ${session.provider}`);
  }
  const sessionId = String(session.id ?? "").trim();
  if (!sessionId || !/^[\w.-]{1,200}$/.test(sessionId)) {
    throw new Error("ID de sesión inválido");
  }

  const tmuxBin = await resolveBinary(cfg.dispatch.tmuxBin, [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux",
  ]);
  if (!tmuxBin) {
    throw new Error(
      process.platform === "darwin"
        ? "tmux no está disponible en la Mac"
        : "tmux no está disponible en este equipo"
    );
  }

  const force = opts.force === true;
  const historyFile = opts.historyFile ?? HISTORY_FILE;
  const dispatchDir = opts.dispatchDir ?? DISPATCH_DIR;
  const killedTmuxSessions: string[] = [];

  const [allHistory, activeSet] = await Promise.all([
    readAllDispatchHistory(historyFile),
    activeTmuxSessions(tmuxBin),
  ]);

  if (!force) {
    // Reuse an already-alive tmux dispatch explicitly linked to this sessionId.
    const linkedAlive = [...allHistory]
      .reverse()
      .filter((d) => d.sessionId === sessionId && activeSet.has(d.tmuxSession));
    for (const d of linkedAlive) {
      const info = await inspectTmuxPane(tmuxBin, d.tmuxSession);
      if (info.state !== "finished") {
        return {
          dispatch: {
            ...d,
            alive: true,
            tmuxState: info.state,
            paneSnippet: info.snippet,
            interactivePrompt: info.interactivePrompt,
          },
          reused: true,
          forced: false,
          killedTmuxSessions: [],
        };
      }
    }
  } else {
    // Force-reactivate: cleanly tear down any existing Agent Board (ab-*) tmux sessions
    // associated with this session before spawning a fresh --resume process.
    const liveClaudeTmux =
      provider === "claude" && cfg.claudeSessionsDir
        ? await findLiveClaudeTmuxSessions(cfg, sessionId).catch(() => [])
        : [];
    const toKill = collectForceKillTmuxTargets(sessionId, allHistory, activeSet, [
      session.tmuxSession,
      ...(opts.knownTmuxSessions ?? []),
      ...liveClaudeTmux,
    ]);

    if (toKill.length > 0) {
      const { dispatchPids } = await scanTmuxPanesAndProcesses(tmuxBin).catch(() => ({
        dispatchPids: new Map<string, Set<number>>(),
      }));
      const trackedPids = new Set<number>();
      for (const name of toKill) {
        const pids = dispatchPids.get(name);
        if (pids) {
          for (const pid of pids) trackedPids.add(pid);
        }
      }

      for (const name of toKill) {
        const killed = await run(tmuxBin, ["kill-session", "-t", name])
          .then(() => true)
          .catch(() => false);
        if (killed) killedTmuxSessions.push(name);
      }

      if (killedTmuxSessions.length > 0 && trackedPids.size > 0) {
        await delay(150);
        for (const pid of trackedPids) {
          if (pid === process.pid) continue;
          if (!isPidAlive(pid)) continue;
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            /* already exited or EPERM */
          }
        }
      }
    }
  }

  const binary = await resolveProviderBinary(cfg, provider);
  if (!binary) {
    const label = provider === "antigravity" ? "Antigravity" : provider === "claude" ? "Claude Code" : "Codex";
    throw new Error(`No se encontró el binario CLI de ${label}`);
  }

  const cwd =
    session.projectPath && (await dirExists(session.projectPath))
      ? session.projectPath
      : os.homedir();
  const envName = path.basename(cwd) || cwd;
  const sessionName = (session.name || session.title || "").trim().slice(0, 120);

  const now = new Date();
  const dispatchId = `${now.getTime().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const tmuxSlug = slugify(sessionName || envName);
  const baseTmuxSession = `ab-${provider === "antigravity" ? "agy" : provider}-${tmuxSlug}-${timeStampTag(now)}`;
  const tmuxSession =
    activeSet.has(baseTmuxSession) || killedTmuxSessions.includes(baseTmuxSession)
      ? `${baseTmuxSession}-${dispatchId.slice(-4)}`
      : baseTmuxSession;

  await fs.mkdir(dispatchDir, { recursive: true, mode: 0o700 });
  const scriptFile = path.join(dispatchDir, `${dispatchId}.sh`);
  const argv = buildResumeCommand(provider, binary, sessionId);

  const shellBin =
    (await resolveBinary(process.env.SHELL ?? "", ["/bin/zsh", "/usr/bin/zsh", "/bin/bash", "/usr/bin/bash", "/bin/sh"])) ??
    "/bin/sh";
  const isZsh = path.basename(shellBin) === "zsh";
  const isBash = path.basename(shellBin) === "bash";
  const nodeBinDir = path.dirname(process.execPath);
  const rcLines = isZsh
    ? [
        '[ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile" 2>/dev/null || true',
        '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" 2>/dev/null || true',
      ]
    : isBash
      ? [
          '[ -f "$HOME/.profile" ] && source "$HOME/.profile" 2>/dev/null || true',
          '[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc" 2>/dev/null || true',
        ]
      : ['[ -f "$HOME/.profile" ] && . "$HOME/.profile" 2>/dev/null || true'];
  const scriptLines = [
    `#!${shellBin}`,
    `export PATH=${shQuote(nodeBinDir)}:"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
    ...rcLines,
    `cd ${shQuote(cwd)} || exit 1`,
    argv.join(" "),
    'code=$?',
    'echo ""',
    'echo "[agent-board] Sesión finalizada (exit $code). Presioná Enter o cerrá tmux."',
    isZsh || isBash ? `exec ${shQuote(shellBin)} -l` : `exec ${shQuote(shellBin)}`,
  ];

  await fs.writeFile(scriptFile, scriptLines.join("\n") + "\n", { mode: 0o700 });
  await launchDetachedTmux(tmuxBin, ["new-session", "-d", "-s", tmuxSession, "-c", cwd, shellBin, scriptFile]);

  const record: DispatchRecord = {
    id: dispatchId,
    at: now.toISOString(),
    provider,
    environmentId: `dir:${cwd}`,
    environmentName: envName,
    ...(sessionName ? { name: sessionName } : {}),
    sessionId,
    cwd,
    tmuxSession,
    promptPreview: force ? "Sesión reactivada forzosamente" : "Sesión reactivada",
    url: "",
    alive: true,
    tmuxState: "running",
  };

  await fs.mkdir(path.dirname(historyFile), { recursive: true, mode: 0o700 });
  await fs.appendFile(historyFile, JSON.stringify(record) + "\n", { mode: 0o600 });
  return { dispatch: record, reused: false, forced: force, killedTmuxSessions };
}

export async function readTailscaleSetup(cfg: AppConfig): Promise<TailscaleSetupInfo> {
  const tsBin = await resolveBinary("/usr/bin/tailscale", [
    "/usr/local/bin/tailscale",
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
