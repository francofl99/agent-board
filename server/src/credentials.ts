import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR, loadAppConfig, type AppConfig, type RemoteHostConfig } from "./config.js";
import {
  fetchRemoteCredentials,
  proxyRemoteCopyRawCredential,
  proxyRemoteSetCredential,
  proxyRemoteTestCredential,
} from "./remotes.js";

const run = promisify(execFile);

export type CredentialKey =
  | "SLACK_USER_TOKEN"
  | "MIRROR_TOKEN"
  | "GMAIL_OAUTH_JSON"
  | "GH_TOKEN"
  | "NOTION_TOKEN"
  | "SUMMARY_API_KEY";

export const CREDENTIAL_KEYS: readonly CredentialKey[] = [
  "SLACK_USER_TOKEN",
  "MIRROR_TOKEN",
  "GMAIL_OAUTH_JSON",
  "GH_TOKEN",
  "NOTION_TOKEN",
  "SUMMARY_API_KEY",
];

export type CredentialSource = "store" | "env" | "file" | "keychain" | "cli" | "none";

export interface CredentialMeta {
  key: CredentialKey;
  label: string;
  provider: string;
  description: string;
  placeholder: string;
  optional: boolean;
  testable: boolean;
}

export const CREDENTIAL_CATALOG: Record<CredentialKey, CredentialMeta> = {
  SLACK_USER_TOKEN: {
    key: "SLACK_USER_TOKEN",
    label: "Slack (User OAuth Token)",
    provider: "Slack",
    description:
      "Necesario para buscar menciones, leer PRs pasados por DM y responder desde Bandeja (scopes: search:read, chat:write, reactions:read).",
    placeholder: "xoxp-…",
    optional: false,
    testable: true,
  },
  MIRROR_TOKEN: {
    key: "MIRROR_TOKEN",
    label: "Mirror (Access Token)",
    provider: "Mirror",
    description:
      "Usado por el CLI `mirror` para escanear tareas del sprint y postular candidatas al autopilot (Read & write en work y docs).",
    placeholder: "Token de mirror.picallex.com › Settings › Access tokens",
    optional: false,
    testable: true,
  },
  GMAIL_OAUTH_JSON: {
    key: "GMAIL_OAUTH_JSON",
    label: "Gmail (OAuth solo lectura)",
    provider: "Gmail",
    description:
      "Credencial OAuth (`gmail.readonly`) para leer mails relevantes y alertas de infra en Mac o Noxi sin depender de Claude Desktop.",
    placeholder: '{"clientId":"…","clientSecret":"…","refreshToken":"…"}',
    optional: false,
    testable: true,
  },
  GH_TOKEN: {
    key: "GH_TOKEN",
    label: "GitHub (Token opcional)",
    provider: "GitHub",
    description:
      "Opcional: si está vacío, Agent Board usa la sesión autenticada de `gh auth login`. Útil en servidores headless sin keyring.",
    placeholder: "ghp_… o github_pat_…",
    optional: true,
    testable: true,
  },
  NOTION_TOKEN: {
    key: "NOTION_TOKEN",
    label: "Notion (Integration Token)",
    provider: "Notion",
    description: "Usado por el export opcional a Notion (`npm run sync`).",
    placeholder: "ntn_… o secret_…",
    optional: true,
    testable: true,
  },
  SUMMARY_API_KEY: {
    key: "SUMMARY_API_KEY",
    label: "Summary API Key",
    provider: "Resúmenes",
    description: "Opcional: API key para el resumidor de turnos del export a Notion.",
    placeholder: "sk-…",
    optional: true,
    testable: false,
  },
};

export interface CredentialStatus {
  key: CredentialKey;
  label: string;
  provider: string;
  description: string;
  placeholder: string;
  optional: boolean;
  testable: boolean;
  configured: boolean;
  source: CredentialSource;
  sourceLabel: string;
  masked: string;
  fingerprint: string;
  copyable: boolean;
  hasStoreOverride: boolean;
  updatedAt: string;
}

export interface NodeCredentialsPayload {
  hostname: string;
  platform: string;
  credentials: CredentialStatus[];
}

export interface CredentialTestResult {
  ok: boolean;
  detail: string;
}

interface StoredCredentialEntry {
  value: string;
  updatedAt: string;
}

interface CredentialsFile {
  entries: Partial<Record<CredentialKey, StoredCredentialEntry>>;
}

const SLACK_KEYCHAIN_SERVICE = "agent-board-slack";
const MIRROR_KEYCHAIN_SERVICE = "mirror-token";

export function isCredentialKey(raw: string): raw is CredentialKey {
  return (CREDENTIAL_KEYS as readonly string[]).includes(raw);
}

function credentialsFilePath(): string {
  return path.join(CONFIG_DIR, "credentials.json");
}

function cliEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    ...(extra ?? {}),
  };
}

export function maskSecret(raw: string): string {
  const v = raw.trim();
  if (v === "") return "";
  if (v.startsWith("{")) {
    try {
      const parsed = JSON.parse(v) as { accountEmail?: unknown; refreshToken?: unknown };
      if (typeof parsed.accountEmail === "string" && parsed.accountEmail.trim() !== "") {
        return parsed.accountEmail.trim();
      }
      if (typeof parsed.refreshToken === "string" && parsed.refreshToken.trim() !== "") {
        return `oauth:••••${parsed.refreshToken.trim().slice(-4)}`;
      }
    } catch {
      /* fall through */
    }
  }
  if (v.length <= 10) return "••••••••";
  const prefix = v.slice(0, Math.min(5, v.indexOf("-") > 0 && v.indexOf("-") <= 6 ? v.indexOf("-") + 1 : 4));
  const suffix = v.slice(-4);
  return `${prefix}••••${suffix}`;
}

export function fingerprintOf(raw: string): string {
  const v = raw.trim();
  if (v === "") return "";
  return crypto.createHash("sha256").update(v, "utf8").digest("hex").slice(0, 10);
}

async function loadStore(): Promise<CredentialsFile> {
  const raw = await fs.readFile(credentialsFilePath(), "utf8").catch(() => "");
  if (raw === "") return { entries: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<CredentialsFile>;
    return { entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {} };
  } catch {
    return { entries: {} };
  }
}

async function saveStore(file: CredentialsFile): Promise<void> {
  const target = credentialsFilePath();
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = `${target}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  await fs.chmod(tmp, 0o600).catch(() => undefined);
  await fs.rename(tmp, target);
}

async function readMacKeychain(service: string): Promise<string> {
  if (process.platform !== "darwin") return "";
  if (process.env.AGENT_BOARD_DIR?.trim()) return "";
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", service, "-w"], {
      timeout: 3000,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

async function checkGhCliLogin(): Promise<string> {
  try {
    const { stdout } = await run("gh", ["api", "user", "-q", ".login"], {
      env: cliEnv(),
      timeout: 3500,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

export interface ResolvedCredential {
  value: string;
  source: CredentialSource;
  sourceLabel: string;
  updatedAt: string;
  hasStoreOverride: boolean;
}

export async function resolveCredential(
  key: CredentialKey,
  opts: { probeCli?: boolean } = {}
): Promise<ResolvedCredential> {
  const store = await loadStore();
  const entry = store.entries[key];
  const hasStoreOverride = Boolean(entry && typeof entry.value === "string" && entry.value.trim() !== "");
  if (hasStoreOverride && entry) {
    return {
      value: entry.value.trim(),
      source: "store",
      sourceLabel: "credentials.json",
      updatedAt: entry.updatedAt ?? "",
      hasStoreOverride: true,
    };
  }

  const fromEnv =
    key === "GH_TOKEN"
      ? (process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || "")
      : (process.env[key]?.trim() ?? "");
  if (fromEnv !== "") {
    return {
      value: fromEnv,
      source: "env",
      sourceLabel: "server/.env",
      updatedAt: "",
      hasStoreOverride: false,
    };
  }

  if (key === "SLACK_USER_TOKEN") {
    const kc = await readMacKeychain(SLACK_KEYCHAIN_SERVICE);
    if (kc !== "") {
      return {
        value: kc,
        source: "keychain",
        sourceLabel: "Llavero macOS",
        updatedAt: "",
        hasStoreOverride: false,
      };
    }
  }

  if (key === "MIRROR_TOKEN") {
    if (!process.env.AGENT_BOARD_DIR?.trim()) {
      const fileToken = (
        await fs.readFile(path.join(os.homedir(), ".config", "mirror", "token"), "utf8").catch(() => "")
      ).trim();
      if (fileToken !== "") {
        return {
          value: fileToken,
          source: "file",
          sourceLabel: "~/.config/mirror/token",
          updatedAt: "",
          hasStoreOverride: false,
        };
      }
    }
    const kc = await readMacKeychain(MIRROR_KEYCHAIN_SERVICE);
    if (kc !== "") {
      return {
        value: kc,
        source: "keychain",
        sourceLabel: "Llavero macOS",
        updatedAt: "",
        hasStoreOverride: false,
      };
    }
  }

  if (key === "GH_TOKEN" && opts.probeCli) {
    const login = await checkGhCliLogin();
    if (login !== "") {
      return {
        value: "",
        source: "cli",
        sourceLabel: `gh CLI (@${login})`,
        updatedAt: "",
        hasStoreOverride: false,
      };
    }
  }

  return {
    value: "",
    source: "none",
    sourceLabel: "Sin configurar",
    updatedAt: "",
    hasStoreOverride: false,
  };
}

export async function resolveCredentialValue(key: CredentialKey): Promise<string> {
  const res = await resolveCredential(key, { probeCli: false });
  return res.value;
}

export async function getCredentialStatus(key: CredentialKey): Promise<CredentialStatus> {
  const meta = CREDENTIAL_CATALOG[key];
  const res = await resolveCredential(key, { probeCli: key === "GH_TOKEN" });
  const configured = res.source !== "none";
  return {
    ...meta,
    configured,
    source: res.source,
    sourceLabel: res.sourceLabel,
    masked: res.value !== "" ? maskSecret(res.value) : "",
    fingerprint: res.value !== "" ? fingerprintOf(res.value) : "",
    copyable: res.value !== "",
    hasStoreOverride: res.hasStoreOverride,
    updatedAt: res.updatedAt,
  };
}

export async function getLocalCredentialsPayload(): Promise<NodeCredentialsPayload> {
  const credentials = await Promise.all(CREDENTIAL_KEYS.map((k) => getCredentialStatus(k)));
  return {
    hostname: os.hostname(),
    platform: process.platform,
    credentials,
  };
}

const onChangeListeners: ((key: CredentialKey) => void)[] = [];
export function onCredentialChanged(fn: (key: CredentialKey) => void): void {
  onChangeListeners.push(fn);
}

export async function setLocalCredential(key: CredentialKey, rawValue: string): Promise<CredentialStatus> {
  const clean = rawValue.trim();
  const store = await loadStore();
  if (clean === "") {
    delete store.entries[key];
  } else {
    store.entries[key] = {
      value: clean,
      updatedAt: new Date().toISOString(),
    };
  }
  await saveStore(store);
  for (const fn of onChangeListeners) fn(key);
  return getCredentialStatus(key);
}

export async function testLocalCredential(key: CredentialKey): Promise<CredentialTestResult> {
  if (key === "SLACK_USER_TOKEN") {
    const token = await resolveCredentialValue("SLACK_USER_TOKEN");
    if (token === "") return { ok: false, detail: "Sin token de Slack configurado." };
    try {
      const r = await fetch("https://slack.com/api/auth.test", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      const body = (await r.json()) as { ok?: boolean; error?: string; user?: string; team?: string };
      if (!body.ok) return { ok: false, detail: `Slack rechazó el token: ${body.error ?? `HTTP ${r.status}`}` };
      const scopes = (r.headers.get("x-oauth-scopes") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const needed = ["search:read", "chat:write", "reactions:read"];
      const missing = scopes.length > 0 ? needed.filter((s) => !scopes.includes(s)) : [];
      const who = [body.user ? `@${body.user}` : "", body.team ?? ""].filter(Boolean).join(" · ");
      const scopeMsg = missing.length > 0 ? ` (faltan scopes: ${missing.join(", ")})` : "";
      return { ok: true, detail: `Válido · ${who || "conectado"}${scopeMsg}` };
    } catch (e) {
      return { ok: false, detail: `Error conectando con Slack: ${(e as Error).message}` };
    }
  }

  if (key === "MIRROR_TOKEN") {
    const token = await resolveCredentialValue("MIRROR_TOKEN");
    if (token === "") return { ok: false, detail: "Sin token de Mirror configurado." };
    const base = (process.env.MIRROR_URL?.trim() || "https://mirror.picallex.com").replace(/\/+$/, "");
    try {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return { ok: false, detail: `Mirror rechazó el token (HTTP ${r.status})` };
      const body = (await r.json()) as {
        error?: { message?: string };
        result?: { tools?: unknown[] };
      };
      if (body.error) return { ok: false, detail: `Mirror: ${body.error.message ?? "error"}` };
      const count = Array.isArray(body.result?.tools) ? body.result.tools.length : 0;
      return { ok: true, detail: `Válido · ${base}${count > 0 ? ` (${count} tools)` : ""}` };
    } catch (e) {
      return { ok: false, detail: `Error conectando con Mirror: ${(e as Error).message}` };
    }
  }

  if (key === "GMAIL_OAUTH_JSON") {
    const raw = await resolveCredentialValue("GMAIL_OAUTH_JSON");
    if (raw === "") return { ok: false, detail: "Sin credencial de Gmail configurada." };
    let parsed: { clientId?: string; clientSecret?: string; refreshToken?: string };
    try {
      parsed = JSON.parse(raw) as { clientId?: string; clientSecret?: string; refreshToken?: string };
    } catch {
      return { ok: false, detail: "JSON de OAuth inválido." };
    }
    if (!parsed.clientId || !parsed.refreshToken) {
      return { ok: false, detail: "Faltan clientId o refreshToken en GMAIL_OAUTH_JSON." };
    }
    try {
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: parsed.clientId,
          ...(parsed.clientSecret ? { client_secret: parsed.clientSecret } : {}),
          refresh_token: parsed.refreshToken,
          grant_type: "refresh_token",
        }),
        signal: AbortSignal.timeout(8000),
      });
      const tokenBody = (await tokenRes.json()) as { access_token?: string; error?: string; error_description?: string };
      if (!tokenRes.ok || !tokenBody.access_token) {
        return { ok: false, detail: `Google OAuth: ${tokenBody.error_description ?? tokenBody.error ?? `HTTP ${tokenRes.status}`}` };
      }
      const profRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
        headers: { authorization: `Bearer ${tokenBody.access_token}` },
        signal: AbortSignal.timeout(8000),
      });
      const prof = (await profRes.json()) as { emailAddress?: string; error?: { message?: string } };
      if (!profRes.ok) {
        return { ok: false, detail: `Gmail API: ${prof.error?.message ?? `HTTP ${profRes.status}`}` };
      }
      return { ok: true, detail: `Válido · ${prof.emailAddress ?? "Gmail conectado"} (solo lectura)` };
    } catch (e) {
      return { ok: false, detail: `Error conectando con Gmail: ${(e as Error).message}` };
    }
  }

  if (key === "GH_TOKEN") {
    const token = await resolveCredentialValue("GH_TOKEN");
    try {
      const { stdout } = await run("gh", ["api", "user", "-q", ".login"], {
        env: cliEnv(token !== "" ? { GH_TOKEN: token } : undefined),
        timeout: 6000,
      });
      const login = stdout.trim();
      if (!login) return { ok: false, detail: "GitHub no devolvió usuario." };
      return {
        ok: true,
        detail: `Autenticado como @${login}${token !== "" ? " (token configurado)" : " (sesión gh CLI)"}`,
      };
    } catch (e) {
      return { ok: false, detail: `GitHub rechazó la autenticación: ${(e as Error).message}` };
    }
  }

  if (key === "NOTION_TOKEN") {
    const token = await resolveCredentialValue("NOTION_TOKEN");
    if (token === "") return { ok: false, detail: "Sin token de Notion configurado." };
    try {
      const r = await fetch("https://api.notion.com/v1/users/me", {
        headers: {
          authorization: `Bearer ${token}`,
          "Notion-Version": "2022-06-28",
        },
        signal: AbortSignal.timeout(8000),
      });
      const body = (await r.json()) as { name?: string; message?: string };
      if (!r.ok) return { ok: false, detail: `Notion: ${body.message ?? `HTTP ${r.status}`}` };
      return { ok: true, detail: `Válido · ${body.name || "integración activa"}` };
    } catch (e) {
      return { ok: false, detail: `Error conectando con Notion: ${(e as Error).message}` };
    }
  }

  const val = await resolveCredentialValue(key);
  return val !== ""
    ? { ok: true, detail: "Clave configurada." }
    : { ok: false, detail: "Sin clave configurada." };
}

export interface HubCredentialsHost {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  hostname: string;
  platform: string;
  error?: string;
  credentials: CredentialStatus[];
}

export interface HubCredentialsOverview {
  catalog: CredentialMeta[];
  hosts: HubCredentialsHost[];
}

function localDisplayName(): string {
  return process.platform === "darwin" ? "Mac (local)" : `${os.hostname()} (local)`;
}

export async function getHubCredentialsOverview(cfg?: AppConfig): Promise<HubCredentialsOverview> {
  const appCfg = cfg ?? (await loadAppConfig());
  const enabledRemotes = appCfg.remotes.filter((r) => r.enabled);
  const [localPayload, ...remoteChunks] = await Promise.all([
    getLocalCredentialsPayload(),
    ...enabledRemotes.map((r) => fetchRemoteCredentials(r)),
  ]);

  const hosts: HubCredentialsHost[] = [
    {
      id: "local",
      name: localDisplayName(),
      isLocal: true,
      online: true,
      hostname: localPayload.hostname,
      platform: localPayload.platform,
      credentials: localPayload.credentials,
    },
    ...remoteChunks.map((c) => ({
      id: c.id,
      name: c.name,
      isLocal: false,
      online: Boolean(c.online && c.payload),
      hostname: c.payload?.hostname ?? "",
      platform: c.payload?.platform ?? "",
      ...(c.error ? { error: c.error } : {}),
      credentials: c.payload?.credentials ?? [],
    })),
  ];

  return {
    catalog: CREDENTIAL_KEYS.map((k) => CREDENTIAL_CATALOG[k]),
    hosts,
  };
}

function findRemote(cfg: AppConfig, hostId: string): RemoteHostConfig | undefined {
  return cfg.remotes.find((r) => r.id === hostId && r.enabled);
}

export async function setHostCredential(
  hostId: string,
  key: CredentialKey,
  value: string
): Promise<CredentialStatus> {
  if (hostId === "local") {
    return setLocalCredential(key, value);
  }
  const cfg = await loadAppConfig();
  const remote = findRemote(cfg, hostId);
  if (!remote) throw new Error(`Servidor remoto no encontrado o deshabilitado: ${hostId}`);
  return proxyRemoteSetCredential(remote, key, value);
}

export async function testHostCredential(
  hostId: string,
  key: CredentialKey
): Promise<CredentialTestResult> {
  if (hostId === "local") {
    return testLocalCredential(key);
  }
  const cfg = await loadAppConfig();
  const remote = findRemote(cfg, hostId);
  if (!remote) throw new Error(`Servidor remoto no encontrado o deshabilitado: ${hostId}`);
  return proxyRemoteTestCredential(remote, key);
}

export interface CopyCredentialResult {
  copied: string[];
  failed: { hostId: string; error: string }[];
  overview: HubCredentialsOverview;
}

export async function copyCredentialBetweenHosts(
  key: CredentialKey,
  fromHostId: string,
  toHostIds: string[]
): Promise<CopyCredentialResult> {
  const cfg = await loadAppConfig();
  let secretValue = "";
  if (fromHostId === "local") {
    secretValue = await resolveCredentialValue(key);
  } else {
    const srcRemote = findRemote(cfg, fromHostId);
    if (!srcRemote) throw new Error(`Servidor origen no encontrado o deshabilitado: ${fromHostId}`);
    const res = await proxyRemoteCopyRawCredential(srcRemote, key);
    secretValue = (res.value ?? "").trim();
  }
  if (secretValue === "") {
    throw new Error(`No hay una credencial copiable de ${key} en el servidor origen.`);
  }

  const targets = [...new Set(toHostIds.map((t) => t.trim()).filter((t) => t !== "" && t !== fromHostId))];
  if (targets.length === 0) {
    throw new Error("Indicá al menos un servidor destino distinto al origen.");
  }

  const copied: string[] = [];
  const failed: { hostId: string; error: string }[] = [];
  await Promise.all(
    targets.map(async (hostId) => {
      try {
        await setHostCredential(hostId, key, secretValue);
        copied.push(hostId);
      } catch (e) {
        failed.push({ hostId, error: (e as Error).message });
      }
    })
  );

  return {
    copied,
    failed,
    overview: await getHubCredentialsOverview(cfg),
  };
}
