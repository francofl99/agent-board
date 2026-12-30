import crypto from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectLocalAiUsage, mergeAiUsagePayloads } from "./ai-usage.js";
import {
  createCalendarAuthUrl,
  disconnectCalendar,
  getCalendarStatus,
  handleCalendarOAuthCallback,
  parseGoogleCredentialsJson,
  syncCalendar,
} from "./calendar.js";
import { CONFIG_DIR, loadAppConfig, resolveMobileToken, rotateMobileToken, saveAppConfig, type RemoteHostConfig } from "./config.js";
import {
  answerTmuxPrompt,
  attachTmuxDispatch,
  browseDirectories,
  createCustomEnvironment,
  deleteCustomEnvironment,
  enrichSessionWithTmuxPrompt,
  killTmuxDispatch,
  launchDispatch,
  listDispatchOptions,
  listLiveDispatches,
  loadCustomEnvironments,
  matchSessionsToTmux,
  readTailscaleSetup,
  replyToTmuxDispatch,
  respondToTmuxTrust,
  resumeSessionInTmux,
  type DispatchHostOptions,
  type DispatchProvider,
} from "./dispatch.js";
import { clearSessionParseCache, DEFAULT_HISTORY_DAYS, isDismissed, MAX_HISTORY_DAYS, scanFleet } from "./fleet.js";
import {
  activateScene,
  applyLightAction,
  applyPreset,
  createPreset,
  deletePreset,
  getHomeState,
  HomeActionError,
  isBleConfigured,
  isHomeConfigured,
  prepareHomeForSuspend,
  reloadHomeIntegration,
  restartHomeBleHelper,
  startHomeBleHelper,
  startHomePowerWatcher,
  stopHomeBleHelper,
  stopHomePowerWatcher,
  turnAllLightsOff,
  updateHomeSettings,
  updatePreset,
} from "./home.js";
import {
  attachRemoteTmux,
  defaultTarget,
  openLink,
  openRemoteSession,
  openSession,
  openTerminalTab,
  optionsFor,
  remoteDefaultTarget,
  revealFile,
  type OpenTarget,
} from "./open.js";
import {
  checkNodePowerSupport,
  parseNodePowerAction,
  scheduleNodePowerAction,
} from "./power.js";
import {
  decodeRemoteId,
  encodeRemoteId,
  fetchAllRemoteAiUsage,
  fetchAllRemoteFleets,
  fetchAllRemoteMetrics,
  fetchAllRemoteSessionHistory,
  fetchAllRemoteVpn,
  fetchRemoteDetail,
  fetchRemoteDispatchOptions,
  getCachedRemoteStatus,
  maskRemote,
  proxyRemoteCreateEnvironment,
  proxyRemoteDeleteEnvironment,
  proxyRemoteDispatchAction,
  proxyRemoteDispatchDirs,
  proxyRemoteDispatchLaunch,
  proxyRemoteHome,
  proxyRemoteInboxApprove,
  proxyRemoteInboxAutopilot,
  proxyRemoteMarkSlackHandled,
  proxyRemotePostCandidates,
  proxyRemoteProcessConfig,
  proxyRemoteProcessRun,
  proxyRemoteSessionFile,
  proxyRemoteSessionResume,
  proxyRemoteSessionUser,
  proxyRemoteSlackDmAuthor,
  proxyRemoteSlackSend,
  proxyRemoteThreadLog,
  proxyRemoteThreadRetry,
  RemoteFetchError,
  sanitizeRemoteId,
  selectHomeRemote,
  testRemoteConnection,
  triggerRemotePowerAction,
  triggerRemoteVpnAction,
  validateRemoteUrl,
} from "./remotes.js";
import {
  buildVpnFleetState,
  getNodeVpnState,
  isVpnSwitchInFlight,
  orchestrateVpnSwitch,
  parseVpnAction,
  runNodeVpnAction,
  VpnActionError,
  type VpnHostEntry,
} from "./vpn.js";
import {
  copyCredentialBetweenHosts,
  getHubCredentialsOverview,
  getLocalCredentialsPayload,
  isCredentialKey,
  resolveCredentialValue,
  setHostCredential,
  setLocalCredential,
  testHostCredential,
  testLocalCredential,
} from "./credentials.js";
import { createGmailAuthUrl, handleGmailOAuthCallback } from "./gmail.js";
import { getNodeMetrics, startMetricsSampler } from "./metrics.js";
import {
  applyLocalDecision,
  decisionsForItems,
  findItem,
  inboxView,
  recordPrApproved,
  recordSent,
  saveDecision,
  syncNotesToRemoteHost,
  type InboxStatus,
} from "./inbox.js";
import { namedAutopilot } from "./issues.js";
import {
  postedCount,
  recordLaunch,
  postCandidates,
  postThread,
  approveThread,
  findThreadByItemId,
  markPrHandled,
  markSlackHandled,
  mentionsStatus,
  onMentionsConfigUpdated,
  processInboxData,
  readRuns,
  readSessionLog,
  retryThread,
  sanitizeMentionsPatch,
  slackKeyOf,
  startProcessesWatcher,
  tick,
  tickProcess,
  updateWatchRefs,
} from "./mentions.js";
import {
  applyLocalProcessConfig,
  exportLocalProcessTransfer,
  getActiveProcessesForRemote,
  getHubProcessesOverview,
  getLocalProcessesPayload,
  getLocalProcessSummary,
  importLocalProcessTransfer,
  isManagedProcessId,
  resolveProcessHost,
  switchProcessHost,
} from "./processes.js";
import { addNote, loadNotes } from "./notes.js";
import {
  approvePr,
  canForceApprove,
  fetchGhUserProfile,
  ghLogin,
  linkedPrFromItem,
  livePr,
  prBlockMessageForDev,
  prForceGateOf,
  prGateOf,
  prRefOf,
  prUrlOf,
  type PrRef,
} from "./pr-review.js";
import {
  resolveSlackDmForAuthor,
  sendDmToChannel,
  sendReply,
  slackConfigured,
  targetOf,
} from "./slack.js";
import { readTranscript } from "./timeline.js";
import { readSessionFile } from "./session-file.js";
import { addGroup, knownGroups, loadUserData, saveUserData, userDataFor } from "./store.js";
import { loadThemes, THEMES_DIR } from "./themes.js";
import { buildTimeReport, collectLocalTimeEntries, warmTimeCache } from "./time.js";
import {
  addManualEntry,
  deleteManualEntry,
  saveEntryOverride,
  saveSessionOverride,
  updateManualEntry,
} from "./time-store.js";
import type { ScanResult } from "./fleet.js";
import type { FleetSession } from "./types.js";

const NODE_MODE =
  process.argv.includes("--node") ||
  process.env.AGENT_BOARD_NODE === "1" ||
  process.env.AGENT_BOARD_NODE === "true";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, "..", "..", "web", "dist");
// Optional server/.env (SLACK_USER_TOKEN); variables already set win.
try {
  process.loadEnvFile(path.join(HERE, "..", ".env"));
} catch {
  // No .env: the Keychain or nothing.
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

// The Fleet poll and a detail request that follows it would otherwise scan the same
// transcripts twice within milliseconds.
let last: { at: number; result: ScanResult } | null = null;
let lastHistory: { at: number; days: number; result: ScanResult } | null = null;
let inFlightScan: Promise<ScanResult> | null = null;
let inFlightHistory: { days: number; promise: Promise<ScanResult> } | null = null;
let lastRemoteSessions = new Map<string, FleetSession>();
const SCAN_TTL_MS = 1000;
const HISTORY_SCAN_TTL_MS = 60_000;

function clearScanCaches(): void {
  last = null;
  lastHistory = null;
}

async function scan(): Promise<ScanResult> {
  if (last !== null && Date.now() - last.at < SCAN_TTL_MS) return last.result;
  if (inFlightScan !== null) return inFlightScan;
  const p = (async () => {
    const result = await scanFleet(await loadAppConfig());
    last = { at: Date.now(), result };
    return result;
  })();
  inFlightScan = p;
  try {
    return await p;
  } finally {
    if (inFlightScan === p) inFlightScan = null;
  }
}

async function scanHistory(days = DEFAULT_HISTORY_DAYS): Promise<ScanResult> {
  const clampedDays = Math.max(1, Math.min(MAX_HISTORY_DAYS, Math.round(days)));
  if (
    lastHistory !== null &&
    lastHistory.days === clampedDays &&
    Date.now() - lastHistory.at < HISTORY_SCAN_TTL_MS
  ) {
    return lastHistory.result;
  }
  if (inFlightHistory !== null && inFlightHistory.days === clampedDays) {
    return inFlightHistory.promise;
  }
  const p = (async () => {
    const result = await scanFleet(await loadAppConfig(), {
      windowHours: clampedDays * 24,
      historicalOutsideLiveWindow: true,
    });
    lastHistory = { at: Date.now(), days: clampedDays, result };
    return result;
  })();
  inFlightHistory = { days: clampedDays, promise: p };
  try {
    return await p;
  } finally {
    if (inFlightHistory?.promise === p) inFlightHistory = null;
  }
}

function mergeRemoteSessionUserData(
  s: FleetSession,
  ud: ReturnType<typeof userDataFor>
): FleetSession {
  const hubDis = ud.dismissedAt || "";
  const remDis = s.dismissedAt || "";
  let mergedDismissedAt = "";
  if (hubDis && remDis) {
    const hMs = Date.parse(hubDis);
    const rMs = Date.parse(remDis);
    mergedDismissedAt =
      Number.isFinite(hMs) && Number.isFinite(rMs)
        ? hMs >= rMs
          ? hubDis
          : remDis
        : hubDis >= remDis
          ? hubDis
          : remDis;
  } else {
    mergedDismissedAt = hubDis || remDis;
  }
  const customName = ud.customName?.trim();
  return {
    ...s,
    ...(customName ? { name: customName } : {}),
    group: ud.group || s.group,
    notes: ud.notes || s.notes,
    dismissed: isDismissed(s.lastActivity, mergedDismissedAt),
    dismissedAt: mergedDismissedAt,
  };
}

async function findLocalSession(id: string): Promise<FleetSession | undefined> {
  const { sessions } = await scan();
  const hit = sessions.find((x) => x.id === id);
  if (hit !== undefined) return hit;
  const { sessions: historical } = await scanHistory(DEFAULT_HISTORY_DAYS);
  return historical.find((x) => x.id === id);
}

function json(res: http.ServerResponse, code: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

async function serveStatic(url: string, res: http.ServerResponse): Promise<void> {
  const rel = url === "/" ? "index.html" : url.replace(/^\/+/, "");
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR)) {
    res.writeHead(403).end();
    return;
  }
  const st = await fs.stat(file).catch(() => null);
  if (st === null || !st.isFile()) {
    const index = path.join(WEB_DIR, "index.html");
    if (await fs.stat(index).catch(() => null)) {
      res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
      createReadStream(index).pipe(res);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("UI not built — run `npm run build` in web/, or use the Vite dev server.");
    return;
  }
  // The entry document, manifest, and service worker must never come from cache, or a rebuilt
  // UI / PWA keeps serving the previous bundle; the hashed assets it points at are safe to cache.
  const noStore = rel === "index.html" || rel === "sw.js" || rel === "manifest.webmanifest";
  const cache = noStore ? "no-store" : "public, max-age=31536000, immutable";
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "cache-control": cache,
  });
  createReadStream(file).pipe(res);
}

const DISPATCH_FILE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".zip": "application/zip",
};
const DISPATCH_INLINE_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif",
  ".mp4", ".webm", ".mov", ".m4v", ".mp3", ".wav", ".m4a", ".ogg",
  ".pdf", ".txt", ".md", ".json", ".csv", ".log", ".yaml", ".yml",
]);
const DISPATCH_DIR_ROOT = path.resolve(CONFIG_DIR, "dispatches");

async function serveDispatchFile(res: http.ServerResponse, rawDir: string, rawFile: string): Promise<void> {
  let dir: string;
  let fileName: string;
  try {
    dir = decodeURIComponent(rawDir);
    fileName = decodeURIComponent(rawFile);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!/^[a-z0-9._-]+-files$/i.test(dir)) {
    res.writeHead(400).end();
    return;
  }
  if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("\0") || fileName === "." || fileName === "..") {
    res.writeHead(400).end();
    return;
  }
  const fullPath = path.resolve(DISPATCH_DIR_ROOT, dir, fileName);
  if (!fullPath.startsWith(DISPATCH_DIR_ROOT + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  const st = await fs.stat(fullPath).catch(() => null);
  if (st === null || !st.isFile()) {
    res.writeHead(404).end("not found");
    return;
  }
  const ext = path.extname(fileName).toLowerCase();
  const contentType = DISPATCH_FILE_MIME[ext] ?? "application/octet-stream";
  const disp = DISPATCH_INLINE_EXT.has(ext) ? "inline" : `attachment; filename="${fileName.replace(/["\\\r\n]/g, "_")}"`;
  res.writeHead(200, {
    "content-type": contentType,
    "content-disposition": disp,
    "x-content-type-options": "nosniff",
    "content-length": st.size,
    "cache-control": "private, max-age=86400",
  });
  createReadStream(fullPath).pipe(res);
}

// Local loopback requests (the board itself, Vite dev proxy, Tauri rail, or local tools).
// Requests forwarded by `tailscale serve` carry a non-loopback Host and Tailscale/X-Forwarded headers.
function isLocalRequest(req: http.IncomingMessage, port: number): boolean {
  if (
    req.headers["tailscale-user-login"] !== undefined ||
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["x-forwarded-host"] !== undefined
  ) {
    return false;
  }
  const local = [`127.0.0.1:${port}`, `localhost:${port}`, "127.0.0.1:4320", "localhost:4320"];
  return local.includes(req.headers.host ?? "");
}

function isLocalOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  const pages = [`127.0.0.1:${port}`, `localhost:${port}`, "127.0.0.1:4320", "localhost:4320"].map(
    (h) => `http://${h}`
  );
  return pages.includes(origin) || origin === "tauri://localhost";
}

// A browser always names the page behind a cross-site POST, so a request with no Origin
// comes from a local process (personal-console's proxy), which could read the token anyway.
function fromBoard(req: http.IncomingMessage, port: number): boolean {
  return isLocalRequest(req, port) && isLocalOrigin(req.headers.origin, port);
}

function hasValidToken(req: http.IncomingMessage, expected: string): boolean {
  if (!expected) return false;
  const auth = req.headers.authorization ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

let cfgPort = 4319;


async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const origin = req.headers.origin;
  if (origin && isLocalOrigin(origin, cfgPort)) {
    res.setHeader("access-control-allow-origin", origin);
  }
  res.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type, authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (!p.startsWith("/api/")) {
    await serveStatic(p, res);
    return;
  }

  const localReq = isLocalRequest(req, cfgPort);
  let authedRemote = false;
  if (!localReq) {
    const expectedToken = await resolveMobileToken();
    if (!hasValidToken(req, expectedToken)) {
      json(res, 401, { error: "unauthorized" });
      return;
    }
    authedRemote = true;
  }

  if (p === "/api/node/info" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const ts = await readTailscaleSetup(appCfg).catch(() => null);
    json(res, 200, {
      hostname: os.hostname(),
      platform: process.platform,
      nodeMode: NODE_MODE,
      tailscaleDnsName: ts?.dnsName ?? "",
      timeWindowDays: appCfg.timeWindowDays,
      home: isHomeConfigured(),
    });
    return;
  }

  // --- Home Assistant lights, scenes, presets & suspend auto-off ---
  if (p === "/api/home" || p.startsWith("/api/home/")) {
    const isWrite = req.method !== "GET";
    if (isWrite && !fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }

    if (!isHomeConfigured()) {
      if (!NODE_MODE) {
        const appCfg = await loadAppConfig();
        const remote = await selectHomeRemote(appCfg.remotes);
        if (remote) {
          const body = isWrite && req.method !== "DELETE" ? await readBody(req) : undefined;
          try {
            const proxied = await proxyRemoteHome(remote, p, req.method ?? "GET", body, 20_000);
            if (proxied.status === 204) {
              res.writeHead(204).end();
            } else {
              res.writeHead(proxied.status, {
                "content-type": proxied.contentType,
                "cache-control": "no-store",
              });
              res.end(proxied.raw);
            }
            return;
          } catch (e) {
            json(res, 502, { error: `No se pudo contactar a ${remote.name}: ${(e as Error).message}` });
            return;
          }
        }
      }
      json(res, 503, { error: "No lights configured" });
      return;
    }

    const sendHomeErr = (e: unknown): void => {
      if (e instanceof HomeActionError) {
        json(res, e.status, {
          error: e.message,
          ...(e.issue ? { issue: e.issue } : {}),
        });
        return;
      }
      json(res, 502, { error: e instanceof Error ? e.message : String(e) });
    };

    try {
      if (p === "/api/home" && req.method === "GET") {
        json(res, 200, await getHomeState());
        return;
      }
      if (p === "/api/home/off" && req.method === "POST") {
        await turnAllLightsOff();
        res.writeHead(204).end();
        return;
      }
      if (p === "/api/home/settings" && req.method === "PATCH") {
        const body = await readBody(req);
        if (typeof body?.sleepLights !== "boolean") {
          json(res, 400, { error: "sleepLights boolean required" });
          return;
        }
        json(res, 200, await updateHomeSettings({ sleepLights: body.sleepLights }));
        return;
      }
      const lightMatch = p.match(/^\/api\/home\/lights\/(light\.\w+|ble\.light)$/);
      if (lightMatch && req.method === "POST") {
        const body = await readBody(req);
        await applyLightAction(lightMatch[1], body ?? {});
        res.writeHead(204).end();
        return;
      }
      if (p === "/api/home/ble/restart" && req.method === "POST") {
        await restartHomeBleHelper();
        res.writeHead(204).end();
        return;
      }
      const sceneMatch = p.match(/^\/api\/home\/scenes\/(scene\.\w+)$/);
      if (sceneMatch && req.method === "POST") {
        await activateScene(sceneMatch[1]);
        res.writeHead(204).end();
        return;
      }
      const reloadMatch = p.match(/^\/api\/home\/integrations\/([\w-]+)\/reload$/);
      if (reloadMatch && req.method === "POST") {
        await reloadHomeIntegration(reloadMatch[1]);
        res.writeHead(204).end();
        return;
      }
      const presetMatch = p.match(/^\/api\/home\/presets(?:\/(p-[0-9a-f]{8}))?$/);
      if (presetMatch) {
        const presetId = presetMatch[1];
        if (!presetId && req.method === "POST") {
          const body = await readBody(req);
          json(res, 201, await createPreset(body ?? {}));
          return;
        }
        if (presetId && req.method === "PUT") {
          const body = await readBody(req);
          json(res, 200, await updatePreset(presetId, body ?? {}));
          return;
        }
        if (presetId && req.method === "DELETE") {
          await deletePreset(presetId);
          res.writeHead(204).end();
          return;
        }
        if (presetId && req.method === "POST") {
          const preset = await applyPreset(presetId);
          json(res, 200, { ok: true, preset });
          return;
        }
      }
      json(res, 404, { error: "home route not found" });
      return;
    } catch (e) {
      sendHomeErr(e);
      return;
    }
  }

  if (p === "/api/node/metrics" && req.method === "GET") {
    const payload = await getNodeMetrics();
    json(res, 200, payload);
    return;
  }

  if (p === "/api/node/ai-usage" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const payload = await collectLocalAiUsage(appCfg, {
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      refresh: url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true",
    });
    json(res, 200, payload);
    return;
  }

  if (p === "/api/ai-usage" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const from = url.searchParams.get("from") ?? undefined;
    const to = url.searchParams.get("to") ?? undefined;
    const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const localOnly = url.searchParams.get("localOnly") === "1" || NODE_MODE;
    const [local, remotes] = await Promise.all([
      collectLocalAiUsage(appCfg, { from, to, refresh }),
      !localOnly && appCfg.remotes.length > 0
        ? fetchAllRemoteAiUsage(appCfg.remotes, { from, to, refresh })
        : Promise.resolve([]),
    ]);
    const report = mergeAiUsagePayloads(local, remotes, encodeRemoteId);
    json(res, 200, report);
    return;
  }

  if (p === "/api/node/power" && req.method === "POST") {
    if (!NODE_MODE) {
      json(res, 403, { error: "El control de energía solo está habilitado en modo nodo" });
      return;
    }
    const body = await readBody(req);
    const action = parseNodePowerAction(body?.action);
    if (!action) {
      json(res, 400, { error: "Acción de energía inválida (solo se permite suspend o poweroff)" });
      return;
    }
    const check = await checkNodePowerSupport(action);
    if (!check.ok) {
      json(res, check.status, {
        error:
          check.error ??
          (action === "poweroff"
            ? "No se puede apagar este servidor"
            : "No se puede suspender este servidor"),
      });
      return;
    }
    const scheduled = scheduleNodePowerAction(action, {
      beforeAction: isHomeConfigured() ? prepareHomeForSuspend : undefined,
    });
    json(res, 202, {
      ok: true,
      action,
      scheduled: scheduled.scheduled,
      ...(scheduled.alreadyScheduled ? { alreadyScheduled: true } : {}),
      hostname: os.hostname(),
    });
    return;
  }

  if (p === "/api/remotes/metrics" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const remotes = await fetchAllRemoteMetrics(appCfg.remotes);
    json(res, 200, { remotes });
    return;
  }

  const remotePowerMatch = p.match(/^\/api\/remotes\/([^/]+)\/power$/);
  if (remotePowerMatch !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can control remote power" });
      return;
    }
    const remoteId = decodeURIComponent(remotePowerMatch[1]);
    const body = await readBody(req);
    const action = parseNodePowerAction(body?.action);
    if (!action) {
      json(res, 400, { error: "Acción de energía inválida (solo se permite suspend o poweroff)" });
      return;
    }
    const appCfg = await loadAppConfig();
    const remote = appCfg.remotes.find((r) => r.id === remoteId);
    if (!remote) {
      json(res, 404, { error: "Servidor remoto no encontrado" });
      return;
    }
    if (!remote.enabled) {
      json(res, 400, { error: "El servidor remoto está deshabilitado" });
      return;
    }
    try {
      const result = await triggerRemotePowerAction(remote, action);
      last = null;
      json(res, 202, result);
    } catch (e) {
      const status =
        e instanceof RemoteFetchError && e.status && [400, 401, 403, 404, 501].includes(e.status)
          ? e.status
          : 502;
      json(res, status, { error: (e as Error).message });
    }
    return;
  }

  // --- picallex-vpn status & cross-server switcher ---
  if (p === "/api/node/vpn" && req.method === "GET") {
    json(res, 200, await getNodeVpnState());
    return;
  }

  if (p === "/api/node/vpn" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const action = parseVpnAction(body?.action);
    if (!action) {
      json(res, 400, { error: "Acción VPN inválida (up, down o sync)" });
      return;
    }
    try {
      const vpn = await runNodeVpnAction(action);
      json(res, 200, { ok: true, action, vpn });
    } catch (e) {
      const status = e instanceof VpnActionError ? e.status : 502;
      json(res, status, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/vpn" && req.method === "GET") {
    const localOnly = url.searchParams.get("localOnly") === "1";
    const appCfg = localOnly ? null : await loadAppConfig();
    const localName = process.platform === "darwin" ? "Mac" : os.hostname();
    const [localVpn, remoteEntries] = await Promise.all([
      getNodeVpnState(),
      localOnly || !appCfg ? Promise.resolve([]) : fetchAllRemoteVpn(appCfg.remotes),
    ]);
    const localEntry: VpnHostEntry = {
      id: "local",
      name: localName,
      isLocal: true,
      online: true,
      vpn: localVpn,
    };
    json(res, 200, buildVpnFleetState([localEntry, ...remoteEntries], isVpnSwitchInFlight()));
    return;
  }

  if (p === "/api/vpn/switch" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const target = typeof body?.target === "string" ? body.target.trim() : "";
    if (!target) {
      json(res, 400, { error: "Falta indicar el servidor destino (target)" });
      return;
    }
    const appCfg = await loadAppConfig();
    const localName = process.platform === "darwin" ? "Mac" : os.hostname();
    try {
      const result = await orchestrateVpnSwitch(target, {
        readHosts: async () => {
          const [localVpn, remoteEntries] = await Promise.all([
            getNodeVpnState(),
            fetchAllRemoteVpn(appCfg.remotes),
          ]);
          return [
            { id: "local", name: localName, isLocal: true, online: true, vpn: localVpn },
            ...remoteEntries,
          ];
        },
        runAction: async (hostId, action) => {
          if (hostId === "local") return runNodeVpnAction(action);
          const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
          if (!remote) throw new VpnActionError(`Servidor remoto no encontrado: ${hostId}`, 404);
          try {
            return await triggerRemoteVpnAction(remote, action);
          } catch (e) {
            const status =
              e instanceof RemoteFetchError && e.status && [400, 401, 403, 404, 409, 501, 503].includes(e.status)
                ? e.status
                : 502;
            throw new VpnActionError((e as Error).message, status);
          }
        },
      });
      json(res, 200, result);
    } catch (e) {
      const status = e instanceof VpnActionError ? e.status : 502;
      json(res, status, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/vpn/sync" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const requestedHostId = typeof body?.hostId === "string" ? body.hostId.trim() : "";
    const appCfg = await loadAppConfig();
    const localName = process.platform === "darwin" ? "Mac" : os.hostname();
    try {
      const [localVpn, remoteEntries] = await Promise.all([
        getNodeVpnState(),
        fetchAllRemoteVpn(appCfg.remotes),
      ]);
      const currentHosts: VpnHostEntry[] = [
        { id: "local", name: localName, isLocal: true, online: true, vpn: localVpn },
        ...remoteEntries,
      ];
      const fleet = buildVpnFleetState(currentHosts, isVpnSwitchInFlight());
      const hostId = requestedHostId || fleet.activeHostId || "local";
      if (hostId === "local") {
        await runNodeVpnAction("sync");
      } else {
        const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
        if (!remote) {
          json(res, 404, { error: `Servidor remoto no encontrado: ${hostId}` });
          return;
        }
        await triggerRemoteVpnAction(remote, "sync");
      }
      const [nextLocal, nextRemotes] = await Promise.all([
        getNodeVpnState(),
        fetchAllRemoteVpn(appCfg.remotes),
      ]);
      json(res, 200, {
        ok: true,
        hostId,
        state: buildVpnFleetState(
          [{ id: "local", name: localName, isLocal: true, online: true, vpn: nextLocal }, ...nextRemotes],
          isVpnSwitchInFlight()
        ),
      });
    } catch (e) {
      const status =
        e instanceof VpnActionError
          ? e.status
          : e instanceof RemoteFetchError && e.status && [400, 401, 403, 404, 409, 501, 503].includes(e.status)
            ? e.status
            : 502;
      json(res, status, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/node/time-entries" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const gapRaw = url.searchParams.get("gap");
    const gap = gapRaw !== null && gapRaw !== "" ? Number(gapRaw) : undefined;
    const payload = await collectLocalTimeEntries(appCfg, {
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      gap: Number.isFinite(gap) ? gap : undefined,
    });
    json(res, 200, payload);
    return;
  }

  if (p === "/api/node/credentials" && req.method === "GET") {
    json(res, 200, await getLocalCredentialsPayload());
    return;
  }

  const nodeCredAction = p.match(/^\/api\/node\/credentials\/([^/]+)(?:\/(test|copy-raw))?$/);
  if (nodeCredAction !== null) {
    const rawKey = decodeURIComponent(nodeCredAction[1]);
    const sub = nodeCredAction[2] ?? "";
    if (!isCredentialKey(rawKey)) {
      json(res, 404, { error: `Credencial desconocida: ${rawKey}` });
      return;
    }
    if (sub === "copy-raw" && req.method === "POST") {
      // Server-to-server only (Tailscale Bearer token); never callable from a browser page.
      if (!authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      json(res, 200, { value: await resolveCredentialValue(rawKey) });
      return;
    }
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    if (sub === "" && req.method === "PUT") {
      const body = await readBody(req);
      const val = typeof body?.value === "string" ? body.value : "";
      json(res, 200, await setLocalCredential(rawKey, val));
      return;
    }
    if (sub === "test" && req.method === "POST") {
      json(res, 200, await testLocalCredential(rawKey));
      return;
    }
  }

  if (p === "/api/credentials" && req.method === "GET") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can view credentials" });
      return;
    }
    json(res, 200, await getHubCredentialsOverview());
    return;
  }

  if (p === "/api/credentials/copy" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can copy credentials" });
      return;
    }
    const body = await readBody(req);
    const rawKey = typeof body?.key === "string" ? body.key : "";
    const fromHostId = typeof body?.fromHostId === "string" ? body.fromHostId.trim() : "";
    const toHostIds = Array.isArray(body?.toHostIds)
      ? body.toHostIds.filter((x: unknown): x is string => typeof x === "string")
      : [];
    if (!isCredentialKey(rawKey) || fromHostId === "" || toHostIds.length === 0) {
      json(res, 400, { error: "key, fromHostId y toHostIds son requeridos" });
      return;
    }
    try {
      const out = await copyCredentialBetweenHosts(rawKey, fromHostId, toHostIds);
      json(res, out.failed.length > 0 && out.copied.length === 0 ? 502 : 200, out);
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  const hubCredMatch = p.match(/^\/api\/credentials\/([^/]+)\/([^/]+)(?:\/(test))?$/);
  if (hubCredMatch !== null) {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can manage credentials" });
      return;
    }
    const hostId = decodeURIComponent(hubCredMatch[1]);
    const rawKey = decodeURIComponent(hubCredMatch[2]);
    const sub = hubCredMatch[3] ?? "";
    if (!isCredentialKey(rawKey)) {
      json(res, 404, { error: `Credencial desconocida: ${rawKey}` });
      return;
    }
    try {
      if (sub === "" && req.method === "PUT") {
        const body = await readBody(req);
        const val = typeof body?.value === "string" ? body.value : "";
        const status = await setHostCredential(hostId, rawKey, val);
        json(res, 200, status);
        return;
      }
      if (sub === "test" && req.method === "POST") {
        const result = await testHostCredential(hostId, rawKey);
        json(res, 200, result);
        return;
      }
    } catch (e) {
      const status = e instanceof RemoteFetchError && e.status ? e.status : 502;
      json(res, status, { error: (e as Error).message });
      return;
    }
  }

  if (p === "/api/node/processes" && req.method === "GET") {
    json(res, 200, await getLocalProcessesPayload());
    return;
  }

  if (p === "/api/node/processes/summary" && req.method === "GET") {
    json(res, 200, await getLocalProcessSummary());
    return;
  }

  if (p === "/api/node/processes/watch-refs" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    await updateWatchRefs({
      ...(Array.isArray(body?.slackUrls) ? { slackUrls: body.slackUrls } : {}),
      ...(Array.isArray(body?.prRefs) ? { prRefs: body.prRefs } : {}),
      ...(Array.isArray(body?.notes) ? { notes: body.notes } : {}),
    });
    json(res, 200, { ok: true });
    return;
  }

  if (p === "/api/node/processes/slack/handled" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    if (typeof body?.key === "string" && body.key !== "" && typeof body?.ts === "string") {
      await markSlackHandled(body.key, body.ts, "reply");
    }
    json(res, 200, { ok: true });
    return;
  }

  const nodeProcThread = p.match(/^\/api\/node\/processes\/threads\/([^/]+)\/(retry|log)$/);
  if (nodeProcThread !== null) {
    const key = decodeURIComponent(nodeProcThread[1]);
    if (nodeProcThread[2] === "log" && req.method === "GET") {
      json(res, 200, { log: await readSessionLog(key) });
      return;
    }
    if (nodeProcThread[2] === "retry" && req.method === "POST") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      json(res, (await retryThread(key)) ? 200 : 409, { ok: true });
      return;
    }
  }

  const nodeProcMatch = p.match(/^\/api\/node\/processes\/([^/]+)\/(run|config|export|import|inbox-data)$/);
  if (nodeProcMatch !== null) {
    const rawId = decodeURIComponent(nodeProcMatch[1]);
    const action = nodeProcMatch[2];
    if (!isManagedProcessId(rawId)) {
      json(res, 404, { error: `Proceso desconocido: ${rawId}` });
      return;
    }
    if (action === "inbox-data" && req.method === "GET") {
      const data = await processInboxData(rawId);
      const decisions = await decisionsForItems(data.items);
      json(res, 200, { ...data, decisions });
      return;
    }
    if (action === "export" && req.method === "GET") {
      json(res, 200, await exportLocalProcessTransfer(rawId));
      return;
    }
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    if (action === "run" && req.method === "POST") {
      json(res, 200, await tickProcess(rawId, "manual"));
      return;
    }
    if (action === "config" && req.method === "PATCH") {
      const body = await readBody(req);
      const out = await applyLocalProcessConfig(rawId, body ?? {});
      if (!out.ok) json(res, 400, { error: out.error });
      else json(res, 200, { status: out.status, config: out.config });
      return;
    }
    if (action === "import" && req.method === "POST") {
      const body = await readBody(req);
      const out = await importLocalProcessTransfer(rawId, body ?? {});
      if (!out.ok) json(res, 400, { error: out.error });
      else json(res, 200, { status: out.status, config: out.config });
      return;
    }
  }

  if (p === "/api/node/autopilot/post-candidates" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const out = await postCandidates();
    json(res, out.failed.length > 0 && out.posted.length === 0 ? 409 : 200, out);
    return;
  }

  if (p === "/api/node/slack/send" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const target = body?.target;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!target || typeof target.channel !== "string" || text === "") {
      json(res, 400, { error: "target and text required" });
      return;
    }
    try {
      const sent = await sendReply(target, text);
      json(res, 200, sent);
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/node/slack/dm-author" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const login = typeof body?.login === "string" ? body.login.trim() : "";
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const preferredChannel = typeof body?.preferredChannel === "string" ? body.preferredChannel.trim() : "";
    const preferredUsername = typeof body?.preferredUsername === "string" ? body.preferredUsername.trim() : "";
    if ((login === "" && preferredChannel === "") || text === "") {
      json(res, 400, { error: "login (o preferredChannel) y text son obligatorios" });
      return;
    }
    try {
      const appCfg = await loadAppConfig();
      const dm = await resolveSlackDmForAuthor({
        login,
        name,
        email,
        selfUserId: appCfg.mentions.userId,
        ignoredUsers: appCfg.mentions.ignoredUsers,
        preferredChannel,
        preferredUsername,
      });
      if (dm === null) {
        json(res, 404, {
          error: `No encontré un DM en Slack con @${login || preferredUsername}${name ? ` (${name})` : ""}`,
        });
        return;
      }
      const sent = await sendDmToChannel(dm.channel, text, dm.workspace);
      json(res, 200, {
        ok: true,
        sent,
        recipient: {
          username: dm.username,
          channel: dm.channel,
          authorLogin: login,
          authorName: name,
        },
      });
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const nodeInboxDecision = p.match(/^\/api\/node\/inbox\/(.+)\/decision$/);
  if (nodeInboxDecision !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const id = decodeURIComponent(nodeInboxDecision[1]);
    const body = await readBody(req);
    const statuses: InboxStatus[] = ["pending", "done", "dismissed", "snoozed"];
    const rawPatch = body?.patch && typeof body.patch === "object" ? body.patch : {};
    const patch = {
      ...(statuses.includes(rawPatch.status) ? { status: rawPatch.status as InboxStatus } : {}),
      ...(typeof rawPatch.approve === "boolean" ? { approve: rawPatch.approve } : {}),
      ...(typeof rawPatch.text === "string" ? { text: rawPatch.text } : {}),
    };
    const saved = await applyLocalDecision(id, {
      ...(Object.keys(patch).length > 0 ? { patch } : {}),
      ...(typeof body?.fingerprint === "string" ? { fingerprint: body.fingerprint } : {}),
      ...(body?.sent && typeof body.sent === "object" ? { sent: body.sent } : {}),
      ...(body?.prApproved && typeof body.prApproved === "object" ? { prApproved: body.prApproved } : {}),
      ...(body?.keepPending === true ? { keepPending: true } : {}),
    });
    if (saved === null) json(res, 404, { error: "item not found" });
    else json(res, 200, saved);
    return;
  }

  const nodeInboxAutopilot = p.match(/^\/api\/node\/inbox\/(.+)\/autopilot$/);
  if (nodeInboxAutopilot !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const out = await postThread(decodeURIComponent(nodeInboxAutopilot[1]));
    json(res, out.ok ? 200 : 409, out);
    return;
  }

  const nodeInboxApprove = p.match(/^\/api\/node\/inbox\/(.+)\/approve$/);
  if (nodeInboxApprove !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const id = decodeURIComponent(nodeInboxApprove[1]);
    const body = await readBody(req);
    const hasText = typeof body?.text === "string";
    const text = hasText ? body.text : "";
    const force = body?.force === true;
    const requestedPrRef = typeof body?.prUrl === "string" ? prRefOf(body.prUrl) : null;
    const keepPending = body?.keepPending === true;
    try {
      const thread = await findThreadByItemId(id);
      if (thread?.pr !== undefined) {
        const out = await approveThread(id, hasText ? text : undefined, { force });
        if (out.ok) json(res, 200, out);
        else {
          json(res, 409, {
            error: `No se puede aprobar: ${(out.reasons ?? []).join(", ")}`,
            reasons: out.reasons,
            canForce: out.canForce ?? (!force && canForceApprove(out.reasons ?? [])),
            author: out.author ?? "",
            authorName: out.authorName ?? "",
            prUrl: out.prUrl ?? "",
          });
        }
        return;
      }
      const item = await findItem(id);
      const appCfg = await loadAppConfig();
      const ref: PrRef | null =
        requestedPrRef ??
        (item !== undefined
          ? item.source === "pr"
            ? prRefOf(item.url)
            : linkedPrFromItem(item, appCfg.mentions.prRepoOwner)
          : null);
      if (ref === null) {
        json(res, 409, {
          error: "No se puede aprobar: el item no tiene un PR de GitHub",
          reasons: ["no es un PR de GitHub"],
          canForce: false,
        });
        return;
      }
      const cfg = appCfg.mentions;
      const [pr, me] = await Promise.all([livePr(ref), ghLogin()]);
      const reviewedSha =
        item?.source === "pr" && /^[0-9a-f]{7,40}$/i.test(item.fingerprint) ? item.fingerprint : undefined;
      const gate = force
        ? prForceGateOf(pr, me)
        : prGateOf(pr, me, cfg, { reviewedSha, findings: item?.findings });
      if (!gate.ok) {
        if (!id.startsWith("note:")) {
          const settled =
            pr.state === "MERGED"
              ? "merged"
              : pr.state === "CLOSED"
                ? "closed"
                : gate.reasons.includes("ya lo aprobaste")
                  ? "approved"
                  : null;
          if (settled !== null) await markPrHandled(ref, settled, pr.headRefOid).catch(() => undefined);
        }
        json(res, 409, {
          error: `No se puede aprobar: ${gate.reasons.join(", ")}`,
          reasons: gate.reasons,
          canForce: !force && canForceApprove(gate.reasons),
          author: pr.author.login,
          authorName: pr.author.name ?? "",
          prUrl: prUrlOf(ref),
        });
        return;
      }
      const comment = hasText ? text.trim() : item?.source === "pr" ? (item.action?.text ?? "").trim() : "";
      const url = await approvePr(ref, comment);
      const at = new Date().toISOString();
      await markPrHandled(ref, "approved", pr.headRefOid).catch(() => undefined);
      if (item !== undefined) {
        await recordPrApproved(item, { at, url, text: comment }, { keepPending: keepPending || item.source === "slack" });
      }
      json(res, 200, { ok: true, url });
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/remotes" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const remotesWithProcs = await Promise.all(
      appCfg.remotes.map(async (r) => ({
        ...maskRemote(r),
        status: getCachedRemoteStatus(r),
        activeProcesses: await getActiveProcessesForRemote(appCfg, r),
      }))
    );
    json(res, 200, { remotes: remotesWithProcs });
    return;
  }

  if (p === "/api/remotes/test" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can test remotes" });
      return;
    }
    const body = await readBody(req);
    const appCfg = await loadAppConfig();
    const existing =
      typeof body?.id === "string" ? appCfg.remotes.find((r) => r.id === body.id) : undefined;
    const rawUrl = typeof body?.url === "string" && body.url.trim() !== "" ? body.url : existing?.url ?? "";
    const providedToken = typeof body?.token === "string" ? body.token.trim() : "";
    const token =
      providedToken !== "" && providedToken !== "••••••••" ? providedToken : existing?.token ?? "";
    const result = await testRemoteConnection(rawUrl, token);
    json(res, 200, result);
    return;
  }

  if (p === "/api/remotes" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can manage remotes" });
      return;
    }
    const body = await readBody(req);
    const appCfg = await loadAppConfig();
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    let cleanUrl: string;
    try {
      cleanUrl = validateRemoteUrl(typeof body?.url === "string" ? body.url : "");
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
      return;
    }
    const baseId = sanitizeRemoteId(
      typeof body?.id === "string" && body.id.trim() !== "" ? body.id : name || new URL(cleanUrl).hostname
    );
    if (!baseId || baseId === "local") {
      json(res, 400, { error: "Nombre o ID de servidor inválido" });
      return;
    }
    let id = baseId;
    let n = 2;
    while (appCfg.remotes.some((r) => r.id === id)) {
      id = `${baseId}-${n++}`;
    }
    const nextRemote: RemoteHostConfig = {
      id,
      name: name || id,
      url: cleanUrl,
      token: typeof body?.token === "string" ? body.token.trim() : "",
      sshHost: typeof body?.sshHost === "string" ? body.sshHost.trim() : "",
      enabled: body?.enabled !== false,
    };
    const saved = await saveAppConfig({ remotes: [...appCfg.remotes, nextRemote] });
    last = null;
    json(res, 201, {
      remote: { ...maskRemote(nextRemote), status: getCachedRemoteStatus(nextRemote) },
      remotes: saved.remotes.map((r) => ({ ...maskRemote(r), status: getCachedRemoteStatus(r) })),
    });
    return;
  }

  const remoteMatch = p.match(/^\/api\/remotes\/([^/]+)$/);
  if (remoteMatch !== null && (req.method === "PATCH" || req.method === "DELETE")) {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can manage remotes" });
      return;
    }
    const remoteId = decodeURIComponent(remoteMatch[1]);
    const appCfg = await loadAppConfig();
    const idx = appCfg.remotes.findIndex((r) => r.id === remoteId);
    if (idx === -1) {
      json(res, 404, { error: "remote not found" });
      return;
    }
    if (req.method === "DELETE") {
      const next = appCfg.remotes.filter((r) => r.id !== remoteId);
      const saved = await saveAppConfig({ remotes: next });
      last = null;
      json(res, 200, {
        ok: true,
        remotes: saved.remotes.map((r) => ({ ...maskRemote(r), status: getCachedRemoteStatus(r) })),
      });
      return;
    }
    const body = await readBody(req);
    const cur = appCfg.remotes[idx];
    let nextUrl = cur.url;
    if (typeof body?.url === "string" && body.url.trim() !== "") {
      try {
        nextUrl = validateRemoteUrl(body.url);
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
        return;
      }
    }
    const providedToken = typeof body?.token === "string" ? body.token.trim() : undefined;
    const nextToken =
      providedToken === undefined || providedToken === "••••••••" ? cur.token : providedToken;
    const updated: RemoteHostConfig = {
      id: cur.id,
      name: typeof body?.name === "string" && body.name.trim() !== "" ? body.name.trim() : cur.name,
      url: nextUrl,
      token: nextToken,
      sshHost: typeof body?.sshHost === "string" ? body.sshHost.trim() : cur.sshHost,
      enabled: typeof body?.enabled === "boolean" ? body.enabled : cur.enabled,
    };
    const nextList = appCfg.remotes.map((r, i) => (i === idx ? updated : r));
    const saved = await saveAppConfig({ remotes: nextList });
    last = null;
    json(res, 200, {
      remote: { ...maskRemote(updated), status: getCachedRemoteStatus(updated) },
      remotes: saved.remotes.map((r) => ({ ...maskRemote(r), status: getCachedRemoteStatus(r) })),
    });
    return;
  }

  if (p === "/api/fleet" && req.method === "GET") {
    const cfg = await loadAppConfig();
    const localOnly = url.searchParams.get("localOnly") === "1" || NODE_MODE;
    const [result, groups, localDispatches, remoteFleet, hubUserData] = await Promise.all([
      scan(),
      knownGroups(),
      listLiveDispatches(cfg),
      !localOnly && cfg.remotes.length > 0
        ? fetchAllRemoteFleets(cfg.remotes)
        : Promise.resolve({ sessions: [], dispatches: [], paths: [], statuses: [] }),
      !localOnly && cfg.remotes.length > 0 ? loadUserData() : Promise.resolve({}),
    ]);
    const activeResumedIds = new Set(
      localDispatches
        .filter((d) => d.alive && d.tmuxState === "running" && Boolean(d.sessionId))
        .map((d) => d.sessionId!)
    );
    const presentIds = new Set(result.sessions.map((s) => s.id));
    const missingResumedIds = new Set([...activeResumedIds].filter((id) => !presentIds.has(id)));
    let baseLocalSessions = result.sessions;
    if (missingResumedIds.size > 0) {
      const recovered = await scanFleet(cfg, {
        windowHours: MAX_HISTORY_DAYS * 24,
        onlySessionIds: missingResumedIds,
        historicalOutsideLiveWindow: true,
      }).catch(() => ({ sessions: [] as FleetSession[] }));
      if (recovered.sessions.length > 0) {
        baseLocalSessions = [
          ...result.sessions,
          ...recovered.sessions.filter((s) => !presentIds.has(s.id)),
        ];
      }
    }

    const tmuxMap = await matchSessionsToTmux(cfg, baseLocalSessions, localDispatches);
    const dispatchByTmux = new Map(localDispatches.map((d) => [d.tmuxSession, d]));
    const localSessions = baseLocalSessions.map((s) => {
      const matched = tmuxMap.get(s.id);
      if (!matched) return s;
      const { tmuxSession, interactivePrompt } = matched;
      const dispatch = dispatchByTmux.get(tmuxSession);
      const customName = !dispatch?.sessionId ? dispatch?.name?.trim() : "";
      const envId = !dispatch?.sessionId ? dispatch?.environmentId?.trim() : "";
      const envName = !dispatch?.sessionId ? dispatch?.environmentName?.trim() : "";
      const enriched = enrichSessionWithTmuxPrompt(s, interactivePrompt);
      const keepAlive =
        !s.dismissed &&
        Boolean(dispatch?.sessionId === s.id && dispatch.alive && dispatch.tmuxState === "running") &&
        enriched.liveStatus !== "working" &&
        enriched.liveStatus !== "waiting_input";
      return {
        ...enriched,
        ...(keepAlive ? { status: "waiting_user" as const, liveStatus: "waiting_input" as const } : {}),
        tmuxSession,
        ...(customName ? { name: customName } : {}),
        ...(!enriched.environmentId && envId ? { environmentId: envId } : {}),
        ...(!enriched.environmentName && envName ? { environmentName: envName } : {}),
      };
    });

    const remoteSessions = remoteFleet.sessions.map((s) =>
      mergeRemoteSessionUserData(s, userDataFor(hubUserData, s.id))
    );

    if (!localOnly) {
      lastRemoteSessions = new Map(remoteSessions.map((s) => [s.id, s]));
    }

    const sessions = [...localSessions, ...remoteSessions].sort((a, b) =>
      b.lastActivity.localeCompare(a.lastActivity)
    );
    const dispatches = [...localDispatches, ...remoteFleet.dispatches].sort((a, b) =>
      b.at.localeCompare(a.at)
    );
    const paths = [...result.paths, ...remoteFleet.paths];

    json(res, 200, {
      ...result,
      sessions,
      paths,
      groups,
      dispatches,
      ...(remoteFleet.statuses.length > 0 ? { remotes: remoteFleet.statuses } : {}),
      refreshMs: cfg.refreshMs,
    });
    return;
  }

  if (p === "/api/sessions/history" && req.method === "GET") {
    const cfg = await loadAppConfig();
    const localOnly = url.searchParams.get("localOnly") === "1" || NODE_MODE;
    const rawDays = Number(url.searchParams.get("days"));
    const windowDays =
      Number.isFinite(rawDays) && rawDays > 0
        ? Math.max(1, Math.min(MAX_HISTORY_DAYS, Math.round(rawDays)))
        : DEFAULT_HISTORY_DAYS;

    const [result, remoteHist, hubUserData] = await Promise.all([
      scanHistory(windowDays),
      !localOnly && cfg.remotes.length > 0
        ? fetchAllRemoteSessionHistory(cfg.remotes, windowDays)
        : Promise.resolve({ sessions: [], statuses: [] }),
      !localOnly && cfg.remotes.length > 0 ? loadUserData() : Promise.resolve({}),
    ]);

    const remoteSessions = remoteHist.sessions.map((s) =>
      mergeRemoteSessionUserData(s, userDataFor(hubUserData, s.id))
    );

    if (!localOnly) {
      for (const rs of remoteSessions) {
        if (!lastRemoteSessions.has(rs.id)) lastRemoteSessions.set(rs.id, rs);
      }
    }

    const sessions = [...result.sessions, ...remoteSessions].sort((a, b) =>
      b.lastActivity.localeCompare(a.lastActivity)
    );

    json(res, 200, {
      sessions,
      scannedAt: result.scannedAt,
      windowDays,
      ...(remoteHist.statuses.length > 0 ? { remotes: remoteHist.statuses } : {}),
    });
    return;
  }

  if (p === "/api/time" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const gapRaw = url.searchParams.get("gap");
    const gap = gapRaw !== null && gapRaw !== "" ? Number(gapRaw) : undefined;
    const report = await buildTimeReport(appCfg, {
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      gap: Number.isFinite(gap) ? gap : undefined,
      project: url.searchParams.get("project") ?? undefined,
      provider: url.searchParams.get("provider") ?? undefined,
      tag: url.searchParams.get("tag") ?? undefined,
      q: url.searchParams.get("q") ?? undefined,
      includeHidden: url.searchParams.get("includeHidden") === "1" || url.searchParams.get("includeHidden") === "true",
      localOnly: url.searchParams.get("localOnly") === "1" || NODE_MODE,
    });
    json(res, 200, report);
    return;
  }

  if (p === "/api/time/manual" && req.method === "POST") {
    try {
      const created = await addManualEntry(await readBody(req));
      json(res, 201, created);
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  const manualMatch = p.match(/^\/api\/time\/manual\/(.+)$/);
  if (manualMatch !== null) {
    const id = decodeURIComponent(manualMatch[1]);
    if (req.method === "PATCH") {
      try {
        const updated = await updateManualEntry(id, await readBody(req));
        if (updated === null) json(res, 404, { error: "manual entry not found" });
        else json(res, 200, updated);
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }
    if (req.method === "DELETE") {
      const ok = await deleteManualEntry(id);
      if (!ok) json(res, 404, { error: "manual entry not found" });
      else json(res, 200, { ok: true });
      return;
    }
  }

  const timeSessionMatch = p.match(/^\/api\/time\/sessions\/(.+)$/);
  if (timeSessionMatch !== null && req.method === "PATCH") {
    const id = decodeURIComponent(timeSessionMatch[1]);
    try {
      const saved = await saveSessionOverride(id, await readBody(req));
      json(res, 200, { ok: true, override: saved });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  const timeEntryMatch = p.match(/^\/api\/time\/entries\/(.+)$/);
  if (timeEntryMatch !== null && req.method === "PATCH") {
    const id = decodeURIComponent(timeEntryMatch[1]);
    try {
      const saved = await saveEntryOverride(id, await readBody(req));
      json(res, 200, { ok: true, override: saved });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/groups" && req.method === "POST") {
    const body = await readBody(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name === "") {
      json(res, 400, { error: "name required" });
      return;
    }
    json(res, 200, { groups: await addGroup(name) });
    return;
  }

  if (p === "/api/themes" && req.method === "GET") {
    const [themes, cfg] = await Promise.all([loadThemes(), loadAppConfig()]);
    json(res, 200, { themes, dir: THEMES_DIR, selected: cfg.theme });
    return;
  }

  if (p === "/api/gmail/callback" && req.method === "GET") {
    if (!localReq) {
      json(res, 403, { error: "local only" });
      return;
    }
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const renderHtml = (ok: boolean, title: string, detail: string) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>${esc(title)} — Agent Board</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#16171b;color:#f2f3f5;font:14px/1.55 system-ui,-apple-system,sans-serif;}
  .card{max-width:440px;padding:26px 28px;border-radius:14px;background:#1f2128;border:1px solid #323642;box-shadow:0 16px 40px rgba(0,0,0,.35);}
  h1{margin:0 0 8px;font-size:17px;color:${ok ? "#6ee7a8" : "#f87171"};}
  p{margin:0 0 18px;color:#b8beca;}
  a{display:inline-block;padding:8px 14px;border-radius:8px;background:#e5a93c;color:#1b1506;text-decoration:none;font-weight:600;}
</style></head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p><a href="http://127.0.0.1:${cfgPort}/">Volver a Agent Board</a></div></body></html>`;
    try {
      const { accountEmail } = await handleGmailOAuthCallback(url.searchParams);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        renderHtml(
          true,
          "Gmail conectado (solo lectura)",
          `Cuenta vinculada${accountEmail ? `: ${accountEmail}` : ""}. Ya podés copiarla a Noxi desde Ajustes → Credenciales y activar el proceso Mail.`
        )
      );
    } catch (e) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderHtml(false, "No se pudo conectar Gmail", (e as Error).message));
    }
    return;
  }

  if (p === "/api/gmail/auth-url" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can connect Gmail" });
      return;
    }
    const appCfg = await loadAppConfig();
    const body = await readBody(req);
    try {
      const auth = createGmailAuthUrl(appCfg, cfgPort, {
        clientId: typeof body?.clientId === "string" ? body.clientId : undefined,
        clientSecret: typeof body?.clientSecret === "string" ? body.clientSecret : undefined,
      });
      if (body?.open !== false) {
        await openLink(auth.url, appCfg.linkBrowser).catch(() => {});
      }
      json(res, 200, auth);
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/calendar/callback" && req.method === "GET") {
    if (!localReq) {
      json(res, 403, { error: "local only" });
      return;
    }
    const esc = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const renderHtml = (ok: boolean, title: string, detail: string) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><title>${esc(title)} — Agent Board</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#16171b;color:#f2f3f5;font:14px/1.55 system-ui,-apple-system,sans-serif;}
  .card{max-width:440px;padding:26px 28px;border-radius:14px;background:#1f2128;border:1px solid #323642;box-shadow:0 16px 40px rgba(0,0,0,.35);}
  h1{margin:0 0 8px;font-size:17px;color:${ok ? "#6ee7a8" : "#f87171"};}
  p{margin:0 0 18px;color:#b8beca;}
  a{display:inline-block;padding:8px 14px;border-radius:8px;background:#e5a93c;color:#1b1506;text-decoration:none;font-weight:600;}
</style></head><body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p><a href="http://127.0.0.1:${cfgPort}/">Volver a Agent Board</a></div></body></html>`;
    try {
      const appCfg = await loadAppConfig();
      const { accountEmail } = await handleCalendarOAuthCallback(appCfg, url.searchParams);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        renderHtml(
          true,
          "Google Calendar conectado",
          `Cuenta vinculada${accountEmail ? `: ${accountEmail}` : ""}. Ya se están sincronizando las reuniones aceptadas de los últimos ${appCfg.calendar.historyDays || 180} días. Podés cerrar esta pestaña.`
        )
      );
    } catch (e) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderHtml(false, "No se pudo conectar Google Calendar", (e as Error).message));
    }
    return;
  }

  if (p === "/api/calendar/status" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    json(res, 200, await getCalendarStatus(appCfg, cfgPort));
    return;
  }

  if (p === "/api/calendar/config" && req.method === "PATCH") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can change calendar settings" });
      return;
    }
    const body = await readBody(req);
    const cur = await loadAppConfig();
    const next = { ...cur.calendar };

    if (typeof body?.credentialsJson === "string" && body.credentialsJson.trim() !== "") {
      const parsed = parseGoogleCredentialsJson(body.credentialsJson);
      if (!parsed) {
        json(res, 400, { error: "JSON de credenciales inválido (se esperaba installed o web con client_id)." });
        return;
      }
      next.clientId = parsed.clientId;
      if (parsed.clientSecret) next.clientSecret = parsed.clientSecret;
    }
    if (typeof body?.clientId === "string") next.clientId = body.clientId.trim();
    if (typeof body?.clientSecret === "string" && body.clientSecret.trim() !== "") {
      next.clientSecret = body.clientSecret.trim();
    } else if (body?.clearClientSecret === true) {
      next.clientSecret = "";
    }
    if (typeof body?.calendarId === "string") {
      next.calendarId = body.calendarId.trim() || "primary";
    }
    if (typeof body?.defaultProject === "string") {
      next.defaultProject = body.defaultProject.trim() || "Reuniones";
    }
    if (typeof body?.historyDays === "number" && Number.isFinite(body.historyDays)) {
      next.historyDays = Math.max(7, Math.min(365, Math.round(body.historyDays)));
    }
    if (typeof body?.autoSyncMinutes === "number" && Number.isFinite(body.autoSyncMinutes)) {
      next.autoSyncMinutes = Math.max(1, Math.min(120, Math.round(body.autoSyncMinutes)));
    }

    const saved = await saveAppConfig({ calendar: next });
    json(res, 200, await getCalendarStatus(saved, cfgPort));
    return;
  }

  if (p === "/api/calendar/auth-url" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can connect Google Calendar" });
      return;
    }
    const appCfg = await loadAppConfig();
    const body = await readBody(req);
    try {
      const auth = createCalendarAuthUrl(appCfg, cfgPort);
      if (body?.open === true) {
        await openLink(auth.url, appCfg.linkBrowser).catch(() => {});
      }
      json(res, 200, auth);
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/calendar/sync" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can sync calendar" });
      return;
    }
    const appCfg = await loadAppConfig();
    const body = await readBody(req);
    try {
      await syncCalendar(appCfg, { full: body?.full === true });
      json(res, 200, await getCalendarStatus(appCfg, cfgPort));
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/calendar/disconnect" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only local board can disconnect calendar" });
      return;
    }
    await disconnectCalendar();
    const appCfg = await loadAppConfig();
    json(res, 200, await getCalendarStatus(appCfg, cfgPort));
    return;
  }

  if (p === "/api/settings") {
    if (req.method === "GET") {
      const appCfg = await loadAppConfig();
      json(res, 200, {
        ...appCfg,
        dispatch: { ...appCfg.dispatch, mobileToken: appCfg.dispatch.mobileToken ? "••••••••" : "" },
        calendar: { ...appCfg.calendar, clientSecret: appCfg.calendar.clientSecret ? "••••••••" : "" },
        remotes: appCfg.remotes.map(maskRemote),
      });
      return;
    }
    if (req.method === "PATCH") {
      if (!fromBoard(req, cfgPort)) {
        json(res, 403, { error: "only local board can change settings" });
        return;
      }
      const patch = await readBody(req);
      if (patch && typeof patch === "object") {
        delete patch.dispatch;
        delete patch.calendar;
        delete patch.remotes;
      }
      const saved = await saveAppConfig(patch);
      json(res, 200, {
        ...saved,
        dispatch: { ...saved.dispatch, mobileToken: saved.dispatch.mobileToken ? "••••••••" : "" },
        calendar: { ...saved.calendar, clientSecret: saved.calendar.clientSecret ? "••••••••" : "" },
        remotes: saved.remotes.map(maskRemote),
      });
      return;
    }
  }

  if (p === "/api/dispatch/options" && req.method === "GET") {
    const appCfg = await loadAppConfig();
    const localOnly = url.searchParams.get("localOnly") === "1" || NODE_MODE;
    const localOpts = await listDispatchOptions(appCfg);
    if (localOnly || appCfg.remotes.length === 0) {
      json(res, 200, localOpts);
      return;
    }
    const enabledRemotes = appCfg.remotes.filter((r) => r.enabled);
    if (enabledRemotes.length === 0) {
      json(res, 200, localOpts);
      return;
    }
    const remoteHosts = await Promise.all(enabledRemotes.map((r) => fetchRemoteDispatchOptions(r)));
    const localHost: DispatchHostOptions = {
      id: "local",
      name: process.platform === "darwin" ? "Mac (local)" : `${os.hostname()} (local)`,
      isLocal: true,
      online: true,
      tmuxAvailable: localOpts.tmuxAvailable,
      providers: localOpts.providers,
      recent: localOpts.recent,
    };
    const mergedRecent = [...localOpts.recent, ...remoteHosts.flatMap((h) => h.recent)]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 16);
    json(res, 200, {
      ...localOpts,
      recent: mergedRecent,
      hosts: [localHost, ...remoteHosts],
    });
    return;
  }

  if (p === "/api/dispatch/dirs" && req.method === "GET") {
    const dirPath = url.searchParams.get("path") ?? "";
    const hostId = (url.searchParams.get("hostId") ?? "").trim();
    const showHidden = url.searchParams.get("showHidden") === "1";
    try {
      if (hostId !== "" && hostId !== "local") {
        const appCfg = await loadAppConfig();
        const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
        if (!remote) {
          json(res, 404, { error: `Servidor remoto no encontrado o deshabilitado: ${hostId}` });
          return;
        }
        const data = await proxyRemoteDispatchDirs(remote, dirPath, showHidden);
        json(res, 200, data);
        return;
      }
      const data = await browseDirectories(dirPath, { showHidden });
      json(res, 200, data);
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/dispatch/environments" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const hostId = typeof body?.hostId === "string" ? body.hostId.trim() : "";
    const name = typeof body?.name === "string" ? body.name : "";
    const cwd = typeof body?.cwd === "string" ? body.cwd : "";
    const additionalDirs = Array.isArray(body?.additionalDirs)
      ? body.additionalDirs.filter((d: unknown): d is string => typeof d === "string")
      : [];
    const rawProvider = typeof body?.provider === "string" ? body.provider.trim() : "all";
    const provider =
      rawProvider === "claude" || rawProvider === "codex" || rawProvider === "antigravity"
        ? (rawProvider as DispatchProvider)
        : "all";
    if (!cwd.trim()) {
      json(res, 400, { error: "cwd is required" });
      return;
    }
    try {
      if (hostId !== "" && hostId !== "local") {
        const appCfg = await loadAppConfig();
        const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
        if (!remote) {
          json(res, 404, { error: `Servidor remoto no encontrado o deshabilitado: ${hostId}` });
          return;
        }
        const environment = await proxyRemoteCreateEnvironment(remote, {
          name,
          cwd,
          additionalDirs,
          provider,
        });
        json(res, 201, { ok: true, environment });
        return;
      }
      const environment = await createCustomEnvironment({ name, cwd, additionalDirs, provider });
      json(res, 201, { ok: true, environment });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  const dispatchEnvDeleteMatch = p.match(/^\/api\/dispatch\/environments\/([^/]+)$/);
  if (dispatchEnvDeleteMatch !== null && req.method === "DELETE") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const envId = decodeURIComponent(dispatchEnvDeleteMatch[1]);
    const hostId = (url.searchParams.get("hostId") ?? "").trim();
    try {
      if (hostId !== "" && hostId !== "local") {
        const appCfg = await loadAppConfig();
        const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
        if (!remote) {
          json(res, 404, { error: `Servidor remoto no encontrado o deshabilitado: ${hostId}` });
          return;
        }
        const deleted = await proxyRemoteDeleteEnvironment(remote, envId);
        json(res, 200, { ok: true, deleted });
        return;
      }
      const deleted = await deleteCustomEnvironment(envId);
      if (!deleted) {
        json(res, 404, { error: "Environment personalizado no encontrado" });
        return;
      }
      json(res, 200, { ok: true, deleted: true });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/dispatch" && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "forbidden" });
      return;
    }
    const body = await readBody(req);
    const hostId = typeof body?.hostId === "string" ? body.hostId.trim() : "";
    const provider = body?.provider as DispatchProvider;
    const environmentId = typeof body?.environmentId === "string" ? body.environmentId.trim() : "";
    const name = typeof body?.name === "string" ? body.name : "";
    const prompt = typeof body?.prompt === "string" ? body.prompt : "";
    const link = typeof body?.url === "string" ? body.url : "";
    const links = Array.isArray(body?.links)
      ? body.links.filter((l: unknown): l is string => typeof l === "string")
      : undefined;
    const attachments = Array.isArray(body?.attachments) ? body.attachments : undefined;
    if (!["antigravity", "claude", "codex"].includes(provider) || !environmentId) {
      json(res, 400, { error: "provider and environmentId are required" });
      return;
    }
    const appCfg = await loadAppConfig();
    try {
      if (hostId !== "" && hostId !== "local") {
        const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
        if (!remote) {
          json(res, 404, { error: `Servidor remoto no encontrado o deshabilitado: ${hostId}` });
          return;
        }
        const dispatch = await proxyRemoteDispatchLaunch(remote, {
          provider,
          environmentId,
          name,
          prompt,
          url: link,
          links,
          attachments,
        });
        last = null;
        json(res, 201, { ok: true, dispatch });
        return;
      }
      const dispatch = await launchDispatch(appCfg, {
        provider,
        environmentId,
        name,
        prompt,
        url: link,
        links,
        attachments,
      });
      last = null;
      json(res, 201, { ok: true, dispatch });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  const dispatchFileMatch = p.match(/^\/api\/dispatches\/files\/([^/]+)\/([^/]+)$/);
  if (dispatchFileMatch !== null && req.method === "GET") {
    await serveDispatchFile(res, dispatchFileMatch[1], dispatchFileMatch[2]);
    return;
  }

  const remoteDispatchFileMatch = p.match(/^\/api\/remotes\/([^/]+)\/dispatches\/files\/([^/]+)\/([^/]+)$/);
  if (remoteDispatchFileMatch !== null && req.method === "GET") {
    const remoteId = decodeURIComponent(remoteDispatchFileMatch[1]);
    const dir = remoteDispatchFileMatch[2];
    const file = remoteDispatchFileMatch[3];
    const appCfg = await loadAppConfig();
    const remote = appCfg.remotes.find((r) => r.id === remoteId && r.enabled);
    if (!remote) {
      json(res, 404, { error: `Servidor remoto no encontrado: ${remoteId}` });
      return;
    }
    try {
      const targetUrl = `${remote.url.replace(/\/+$/, "")}/api/dispatches/files/${dir}/${file}`;
      const up = await fetch(targetUrl, {
        headers: remote.token ? { authorization: `Bearer ${remote.token}` } : {},
        signal: AbortSignal.timeout(15_000),
      });
      if (!up.ok) {
        res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "text/plain" });
        res.end(await up.text().catch(() => ""));
        return;
      }
      const buf = Buffer.from(await up.arrayBuffer());
      res.writeHead(200, {
        "content-type": up.headers.get("content-type") ?? "application/octet-stream",
        "content-disposition": up.headers.get("content-disposition") ?? "inline",
        "x-content-type-options": "nosniff",
        "content-length": buf.length,
        "cache-control": "private, max-age=86400",
      });
      res.end(buf);
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const dispatchAction = p.match(/^\/api\/dispatches\/([^/]+)\/(attach|kill|reply|trust|answer)$/);
  if (dispatchAction !== null && req.method === "POST") {
    const tmuxSession = decodeURIComponent(dispatchAction[1]);
    const action = dispatchAction[2] as "attach" | "kill" | "reply" | "trust" | "answer";
    const appCfg = await loadAppConfig();
    const remoteTmux = decodeRemoteId(tmuxSession);

    if (remoteTmux !== null) {
      const remote = appCfg.remotes.find((r) => r.id === remoteTmux.remoteId && r.enabled);
      if (!remote) {
        json(res, 404, { error: `Servidor remoto no encontrado: ${remoteTmux.remoteId}` });
        return;
      }
      if (action === "attach") {
        if (!fromBoard(req, cfgPort)) {
          json(res, 403, { error: "local only" });
          return;
        }
        try {
          const resAttach = await attachRemoteTmux(remote.sshHost, remoteTmux.rawId);
          json(res, 200, { ok: true, ...resAttach });
        } catch (e) {
          json(res, 400, { error: (e as Error).message });
        }
        return;
      }
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      const body = await readBody(req);
      try {
        const proxied = await proxyRemoteDispatchAction(remote, remoteTmux.rawId, action, body);
        last = null;
        json(res, 200, { ok: true, ...proxied });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }

    if (action === "answer") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      const body = await readBody(req);
      try {
        const answered = await answerTmuxPrompt(appCfg, tmuxSession, {
          ...(typeof body?.optionIndex === "number" ? { optionIndex: body.optionIndex } : {}),
          ...(Array.isArray(body?.optionIndices) ? { optionIndices: body.optionIndices } : {}),
          ...(typeof body?.customText === "string" ? { customText: body.customText } : {}),
          ...(body?.cancel === true ? { cancel: true } : {}),
        });
        last = null;
        json(res, 200, { ok: true, ...answered });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }
    if (action === "reply") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      const body = await readBody(req);
      const text = typeof body?.text === "string" ? body.text : "";
      const attachments = Array.isArray(body?.attachments) ? body.attachments : undefined;
      try {
        const sent = await replyToTmuxDispatch(appCfg, tmuxSession, text, attachments);
        last = null;
        json(res, 200, { ok: true, ...sent });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }
    if (action === "trust") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      const body = await readBody(req);
      const allow = body?.allow === true;
      try {
        const resTrust = await respondToTmuxTrust(appCfg, tmuxSession, allow);
        last = null;
        json(res, 200, { ok: true, ...resTrust });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }
    if (action === "kill") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      try {
        await killTmuxDispatch(appCfg, tmuxSession);
        last = null;
        json(res, 200, { ok: true, tmuxSession });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "local only" });
      return;
    }
    try {
      const resAttach = await attachTmuxDispatch(appCfg, tmuxSession);
      json(res, 200, { ok: true, ...resAttach });
    } catch (e) {
      json(res, 400, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/mobile/setup" && req.method === "GET") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "local only" });
      return;
    }
    const [appCfg, token] = await Promise.all([loadAppConfig(), resolveMobileToken()]);
    const ts = await readTailscaleSetup({ ...appCfg, port: cfgPort });
    const pairUrl = ts.shareUrl ? `${ts.shareUrl}#token=${encodeURIComponent(token)}` : "";
    json(res, 200, { token, ...ts, pairUrl });
    return;
  }

  if (p === "/api/mobile/rotate-token" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "local only" });
      return;
    }
    const token = await rotateMobileToken();
    const appCfg = await loadAppConfig();
    const ts = await readTailscaleSetup({ ...appCfg, port: cfgPort });
    const pairUrl = ts.shareUrl ? `${ts.shareUrl}#token=${encodeURIComponent(token)}` : "";
    json(res, 200, { token, ...ts, pairUrl });
    return;
  }

  if (p === "/api/notes") {
    if (req.method === "GET") {
      json(res, 200, await loadNotes());
      return;
    }
    if (req.method === "POST") {
      const note = await addNote(await readBody(req));
      if (note === null) json(res, 400, { error: "text or url required" });
      else {
        void syncNotesToRemoteHost().catch(() => {});
        json(res, 201, note);
      }
      return;
    }
  }

  if (p === "/api/inbox" && req.method === "GET") {
    json(res, 200, await inboxView());
    return;
  }

  if (p === "/api/slack" && req.method === "GET") {
    const localOk = await slackConfigured();
    if (localOk) {
      json(res, 200, { configured: true });
      return;
    }
    const appCfg = await loadAppConfig();
    const slackHost = resolveProcessHost(appCfg, "slack");
    if (!slackHost.isLocal && slackHost.remote) {
      const overview = await getHubProcessesOverview(appCfg).catch(() => null);
      const slackProc = overview?.processes.find((x) => x.id === "slack");
      const tokenCheck = slackProc?.preflight.checks.find((c) => c.id === "slackToken");
      json(res, 200, { configured: Boolean(slackProc?.hostOnline && tokenCheck?.ok) });
      return;
    }
    json(res, 200, { configured: false });
    return;
  }

  if (p === "/api/processes" && req.method === "GET") {
    json(res, 200, await getHubProcessesOverview());
    return;
  }

  const hubProcThread = p.match(/^\/api\/processes\/([^/]+)\/threads\/([^/]+)\/(retry|log)$/);
  if (hubProcThread !== null) {
    const rawId = decodeURIComponent(hubProcThread[1]);
    const key = decodeURIComponent(hubProcThread[2]);
    const action = hubProcThread[3];
    if (!isManagedProcessId(rawId)) {
      json(res, 404, { error: `Proceso desconocido: ${rawId}` });
      return;
    }
    const appCfg = await loadAppConfig();
    const host = resolveProcessHost(appCfg, rawId);
    if (action === "log" && req.method === "GET") {
      try {
        if (host.isLocal) {
          json(res, 200, { log: await readSessionLog(key) });
        } else if (host.remote) {
          json(res, 200, await proxyRemoteThreadLog(host.remote, key));
        } else {
          json(res, 502, { error: `Servidor remoto no disponible: ${host.hostId}` });
        }
      } catch (e) {
        json(res, 502, { error: (e as Error).message });
      }
      return;
    }
    if (action === "retry" && req.method === "POST") {
      if (!fromBoard(req, cfgPort)) {
        json(res, 403, { error: "only the board can retry threads" });
        return;
      }
      try {
        if (host.isLocal) {
          json(res, (await retryThread(key)) ? 200 : 409, { ok: true });
        } else if (host.remote) {
          json(res, 200, await proxyRemoteThreadRetry(host.remote, key));
        } else {
          json(res, 502, { error: `Servidor remoto no disponible: ${host.hostId}` });
        }
      } catch (e) {
        json(res, 502, { error: (e as Error).message });
      }
      return;
    }
  }

  const hubProcAction = p.match(/^\/api\/processes\/([^/]+)\/(run|config|host)$/);
  if (hubProcAction !== null) {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can manage processes" });
      return;
    }
    const rawId = decodeURIComponent(hubProcAction[1]);
    const action = hubProcAction[2];
    if (!isManagedProcessId(rawId)) {
      json(res, 404, { error: `Proceso desconocido: ${rawId}` });
      return;
    }
    const appCfg = await loadAppConfig();
    const host = resolveProcessHost(appCfg, rawId);

    if (action === "run" && req.method === "POST") {
      try {
        if (host.isLocal) {
          json(res, 200, await tickProcess(rawId, "manual"));
        } else if (host.remote) {
          if (rawId === "notes") await syncNotesToRemoteHost().catch(() => {});
          json(res, 200, await proxyRemoteProcessRun(host.remote, rawId));
        } else {
          json(res, 502, { error: `Servidor remoto no disponible: ${host.hostId}` });
        }
      } catch (e) {
        json(res, 502, { error: (e as Error).message });
      }
      return;
    }

    if (action === "config" && req.method === "PATCH") {
      const body = await readBody(req);
      try {
        if (host.isLocal) {
          const out = await applyLocalProcessConfig(rawId, body ?? {});
          if (!out.ok) json(res, 400, { error: out.error });
          else json(res, 200, { status: out.status, config: out.config });
        } else if (host.remote) {
          const out = await proxyRemoteProcessConfig(host.remote, rawId, body ?? {});
          json(res, 200, out);
        } else {
          json(res, 502, { error: `Servidor remoto no disponible: ${host.hostId}` });
        }
      } catch (e) {
        const status = e instanceof RemoteFetchError && e.status ? e.status : 502;
        json(res, status, { error: (e as Error).message });
      }
      return;
    }

    if (action === "host" && req.method === "POST") {
      const body = await readBody(req);
      const targetHostId = typeof body?.hostId === "string" ? body.hostId : "";
      if (targetHostId === "") {
        json(res, 400, { error: "hostId requerido" });
        return;
      }
      const result = await switchProcessHost(rawId, targetHostId, { force: body?.force === true });
      if (!result.ok) {
        json(res, result.status, {
          error: result.error,
          ...(result.preflight ? { preflight: result.preflight } : {}),
        });
      } else {
        if (rawId === "notes") void syncNotesToRemoteHost().catch(() => {});
        json(res, 200, result.overview);
      }
      return;
    }
  }

  if (p === "/api/open-link" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can open links" });
      return;
    }
    const body = await readBody(req);
    const link = typeof body.url === "string" ? body.url : "";
    if (!/^https?:\/\//.test(link)) {
      json(res, 400, { error: "http(s) url required" });
      return;
    }
    await openLink(link, (await loadAppConfig()).linkBrowser);
    json(res, 200, { ok: true });
    return;
  }

  if (p === "/api/autopilot/post-candidates" && req.method === "POST") {
    // Writes to Mirror as you, once per candidate: the board's own page only.
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can post tasks to the autopilot" });
      return;
    }
    const appCfg = await loadAppConfig();
    const mirrorHost = resolveProcessHost(appCfg, "mirror");
    if (!mirrorHost.isLocal && mirrorHost.remote) {
      try {
        const out = await proxyRemotePostCandidates(mirrorHost.remote);
        json(res, out.failed.length > 0 && out.posted.length === 0 ? 409 : 200, out);
      } catch (e) {
        json(res, 502, { error: (e as Error).message });
      }
      return;
    }
    const out = await postCandidates();
    json(res, out.failed.length > 0 && out.posted.length === 0 ? 409 : 200, out);
    return;
  }

  if (p === "/api/autopilot/launch" && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can launch the autopilot" });
      return;
    }
    const { cwd, command: configured } = (await loadAppConfig()).autopilot;
    const command = namedAutopilot(configured, await postedCount().catch(() => 0));
    try {
      const app = await openTerminalTab(cwd, command);
      await recordLaunch();
      json(res, 200, { app, cwd, command });
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  if (p === "/api/mentions" && req.method === "GET") {
    const [status, runs] = await Promise.all([mentionsStatus(), readRuns()]);
    json(res, 200, { ...status, runs });
    return;
  }

  if (p.startsWith("/api/mentions/") && req.method !== "GET" && !fromBoard(req, cfgPort)) {
    // Each run can start Claude sessions on your account: only the board may trigger it.
    json(res, 403, { error: "only the board can drive the mention watcher" });
    return;
  }

  if (p === "/api/mentions/run" && req.method === "POST") {
    json(res, 200, await tick("manual"));
    return;
  }

  if (p === "/api/mentions/config" && req.method === "PATCH") {
    const body = await readBody(req);
    const cur = (await loadAppConfig()).mentions;
    const sanitized = sanitizeMentionsPatch(cur, body);
    if (!sanitized.ok) {
      json(res, 400, { error: sanitized.error });
      return;
    }
    const saved = await saveAppConfig({ mentions: { ...cur, ...sanitized.patch } });
    await onMentionsConfigUpdated(saved.mentions);
    json(res, 200, saved.mentions);
    return;
  }

  const thread = p.match(/^\/api\/mentions\/threads\/([^/]+)\/(retry|log)$/);
  if (thread !== null) {
    const key = decodeURIComponent(thread[1]);
    if (thread[2] === "log" && req.method === "GET") {
      json(res, 200, { log: await readSessionLog(key) });
      return;
    }
    if (thread[2] === "retry" && req.method === "POST") {
      json(res, (await retryThread(key)) ? 200 : 409, { ok: true });
      return;
    }
  }

  const post = p.match(/^\/api\/inbox\/(.+)\/autopilot$/);
  if (post !== null && req.method === "POST") {
    // Writes to Mirror as you (label + status): the board's own page or an authenticated client only.
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "only the board can post a task to the autopilot" });
      return;
    }
    const itemId = decodeURIComponent(post[1]);
    const appCfg = await loadAppConfig();
    const mirrorHost = resolveProcessHost(appCfg, "mirror");
    if (!mirrorHost.isLocal && mirrorHost.remote) {
      try {
        const out = await proxyRemoteInboxAutopilot(mirrorHost.remote, itemId);
        json(res, out.ok ? 200 : 409, out);
      } catch (e) {
        const status = e instanceof RemoteFetchError && e.status ? e.status : 502;
        json(res, status, { error: (e as Error).message });
      }
      return;
    }
    const out = await postThread(itemId);
    json(res, out.ok ? 200 : 409, out);
    return;
  }

  const approve = p.match(/^\/api\/inbox\/(.+)\/approve$/);
  if (approve !== null && req.method === "POST") {
    // Approves on GitHub as you: the board's own page or an authenticated client only, and the gate is checked again here.
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "only the board can approve" });
      return;
    }
    const id = decodeURIComponent(approve[1]);
    const body = await readBody(req);
    const hasText = typeof body.text === "string";
    const text = hasText ? body.text : "";
    const force = body.force === true;
    const requestedPrRef = typeof body.prUrl === "string" ? prRefOf(body.prUrl) : null;
    try {
      const appCfg = await loadAppConfig();
      const item = await findItem(id);
      const linkedRef: PrRef | null =
        requestedPrRef ??
        (item !== undefined
          ? item.source === "pr"
            ? prRefOf(item.url)
            : linkedPrFromItem(item, appCfg.mentions.prRepoOwner)
          : null);
      const keepPending = body.keepPending === true || item?.source === "slack";
      const prsHost = resolveProcessHost(appCfg, "prs");
      if (!prsHost.isLocal && prsHost.remote) {
        const shouldProxyRemote =
          item?.hostId === prsHost.hostId || (item?.source === "slack" && linkedRef !== null);
        if (shouldProxyRemote) {
          try {
            const out = await proxyRemoteInboxApprove(
              prsHost.remote,
              id,
              hasText ? text : undefined,
              force,
              {
                ...(linkedRef !== null && item?.source !== "pr" ? { prUrl: prUrlOf(linkedRef) } : {}),
                ...(keepPending ? { keepPending: true } : {}),
              }
            );
            if (out.ok) {
              if (keepPending && item !== undefined) {
                await recordPrApproved(
                  item,
                  {
                    at: new Date().toISOString(),
                    url: out.url || (linkedRef !== null ? prUrlOf(linkedRef) : item.url),
                    text: hasText ? text.trim() : "",
                  },
                  { keepPending: true }
                ).catch(() => undefined);
              } else {
                await saveDecision(id, { status: "done" }).catch(() => undefined);
              }
              json(res, 200, out);
            } else {
              const reasons = out.reasons ?? [];
              json(res, 409, {
                error: `No se puede aprobar: ${reasons.join(", ")}`,
                reasons,
                canForce: out.canForce ?? (!force && canForceApprove(reasons)),
                author: out.author || item?.who || "",
                authorName: out.authorName ?? "",
                prUrl: out.prUrl || (linkedRef !== null ? prUrlOf(linkedRef) : item?.url || ""),
              });
            }
          } catch (e) {
            const status = e instanceof RemoteFetchError && e.status ? e.status : 502;
            if (status === 409 && e instanceof RemoteFetchError && e.data) {
              const reasons = Array.isArray(e.data.reasons)
                ? e.data.reasons.filter((r): r is string => typeof r === "string")
                : [];
              json(res, 409, {
                error: (typeof e.data.error === "string" && e.data.error) || e.message,
                reasons,
                canForce:
                  typeof e.data.canForce === "boolean"
                    ? e.data.canForce
                    : !force && canForceApprove(reasons),
                author: (typeof e.data.author === "string" && e.data.author) || item?.who || "",
                authorName: typeof e.data.authorName === "string" ? e.data.authorName : "",
                prUrl:
                  (typeof e.data.prUrl === "string" && e.data.prUrl) ||
                  (linkedRef !== null ? prUrlOf(linkedRef) : item?.url || ""),
              });
            } else {
              json(res, status, { error: (e as Error).message });
            }
          }
          return;
        }
      }
      const thread = await findThreadByItemId(id);
      if (thread?.pr !== undefined) {
        const out = await approveThread(id, hasText ? text : undefined, { force });
        if (out.ok) {
          await saveDecision(id, { status: "done" }).catch(() => undefined);
          json(res, 200, out);
        } else {
          const reasons = out.reasons ?? [];
          json(res, 409, {
            error: `No se puede aprobar: ${reasons.join(", ")}`,
            reasons,
            canForce: out.canForce ?? (!force && canForceApprove(reasons)),
            author: out.author ?? "",
            authorName: out.authorName ?? "",
            prUrl: out.prUrl ?? prUrlOf(thread.pr),
          });
        }
        return;
      }
      if (item === undefined) {
        json(res, 404, { error: "item not found" });
        return;
      }
      const ref = linkedRef;
      if (ref === null) {
        json(res, 409, {
          error: "No se puede aprobar: el item no es un PR de GitHub",
          reasons: ["no es un PR de GitHub"],
          canForce: false,
        });
        return;
      }
      if (item.source === "pr" && item.executed !== null) {
        json(res, 409, {
          error: "No se puede aprobar: ya fue aprobado",
          reasons: ["ya fue aprobado"],
          canForce: false,
        });
        return;
      }
      const cfg = appCfg.mentions;
      const [pr, me] = await Promise.all([livePr(ref), ghLogin()]);
      const reviewedSha =
        item.source === "pr" && /^[0-9a-f]{7,40}$/i.test(item.fingerprint) ? item.fingerprint : undefined;
      const gate = force
        ? prForceGateOf(pr, me)
        : prGateOf(pr, me, cfg, { reviewedSha, findings: item.findings });
      if (!gate.ok) {
        if (!item.id.startsWith("note:")) {
          const settled =
            pr.state === "MERGED"
              ? "merged"
              : pr.state === "CLOSED"
                ? "closed"
                : gate.reasons.includes("ya lo aprobaste")
                  ? "approved"
                  : null;
          if (settled !== null) await markPrHandled(ref, settled, pr.headRefOid).catch(() => undefined);
        }
        json(res, 409, {
          error: `No se puede aprobar: ${gate.reasons.join(", ")}`,
          reasons: gate.reasons,
          canForce: !force && canForceApprove(gate.reasons),
          author: pr.author.login,
          authorName: pr.author.name ?? "",
          prUrl: prUrlOf(ref),
        });
        return;
      }
      const comment = hasText ? text.trim() : item.source === "pr" ? (item.action?.text ?? "").trim() : "";
      const url = await approvePr(ref, comment);
      const at = new Date().toISOString();
      await markPrHandled(ref, "approved", pr.headRefOid).catch(() => undefined);
      await recordPrApproved(item, { at, url, text: comment }, { keepPending });
      json(res, 200, { ok: true, url });
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const notifyAuthor = p.match(/^\/api\/inbox\/(.+)\/notify-author$/);
  if (notifyAuthor !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "only the board can notify PR authors" });
      return;
    }
    const id = decodeURIComponent(notifyAuthor[1]);
    const body = await readBody(req);
    const customText = typeof body.text === "string" ? body.text.trim() : "";
    const reqReasons = Array.isArray(body.reasons)
      ? body.reasons.filter((r: unknown): r is string => typeof r === "string" && r.trim() !== "").slice(0, 15)
      : [];
    try {
      const [thread, item] = await Promise.all([findThreadByItemId(id), findItem(id)]);
      const ref =
        thread?.pr !== undefined
          ? { repo: thread.pr.repo, number: thread.pr.number }
          : item !== undefined && item.source === "pr"
            ? prRefOf(item.url)
            : null;
      if (ref === null) {
        json(res, 404, { error: "El item no corresponde a un PR de GitHub" });
        return;
      }

      const live = await livePr(ref).catch(() => null);
      const authorLogin = live?.author.login || (thread?.pr?.origin === "requested" ? thread.who : "") || item?.who || "";
      let authorName = live?.author.name?.trim() ?? "";
      let authorEmail = "";
      if (authorLogin !== "" && authorName === "") {
        const profile = await fetchGhUserProfile(authorLogin);
        authorName = profile.name;
        authorEmail = profile.email;
      }

      const preferredChannel =
        thread?.pr !== undefined && thread.pr.origin !== "requested" && thread.channel.startsWith("D")
          ? thread.channel
          : "";
      const preferredUsername = preferredChannel !== "" ? thread?.who ?? "" : "";

      if (authorLogin === "" && preferredChannel === "") {
        json(res, 404, { error: "No se pudo identificar el autor del PR" });
        return;
      }

      const reasons =
        reqReasons.length > 0
          ? reqReasons
          : thread?.pr?.gate?.reasons?.length
            ? thread.pr.gate.reasons
            : item?.mention?.gateReasons ?? [];
      const message = customText !== "" ? customText : prBlockMessageForDev(ref, reasons);

      const appCfg = await loadAppConfig();
      const slackHost = resolveProcessHost(appCfg, "slack");
      const localSlackOk = await slackConfigured();

      if (localSlackOk || slackHost.isLocal || !slackHost.remote) {
        if (!localSlackOk) {
          json(res, 400, { error: "Falta el token de Slack (SLACK_USER_TOKEN)" });
          return;
        }
        const dm = await resolveSlackDmForAuthor({
          login: authorLogin,
          name: authorName,
          email: authorEmail,
          selfUserId: appCfg.mentions.userId,
          ignoredUsers: appCfg.mentions.ignoredUsers,
          preferredChannel,
          preferredUsername,
        });
        if (dm === null) {
          json(res, 404, {
            error: `No encontré un DM en Slack con @${authorLogin || preferredUsername}${authorName ? ` (${authorName})` : ""}`,
          });
          return;
        }
        const sent = await sendDmToChannel(dm.channel, message, dm.workspace);
        json(res, 200, {
          ok: true,
          sent,
          recipient: {
            username: dm.username,
            channel: dm.channel,
            authorLogin,
            authorName,
          },
        });
        return;
      }

      try {
        const out = await proxyRemoteSlackDmAuthor(slackHost.remote, {
          login: authorLogin,
          name: authorName,
          email: authorEmail,
          text: message,
          preferredChannel,
          preferredUsername,
        });
        json(res, 200, out);
      } catch (e) {
        const status = e instanceof RemoteFetchError && e.status ? e.status : 502;
        json(res, status, { error: (e as Error).message });
      }
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const resume = p.match(/^\/api\/inbox\/(.+)\/session$/);
  if (resume !== null && req.method === "POST") {
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can open a session" });
      return;
    }
    const itemId = decodeURIComponent(resume[1]);
    const item = await findItem(itemId);
    if (item?.hostId && item.mention?.sessionId) {
      const appCfg = await loadAppConfig();
      const remote = appCfg.remotes.find((r) => r.id === item.hostId && r.enabled);
      if (!remote || !remote.sshHost) {
        json(res, 400, {
          error: `Configurá sshHost en Ajustes → Servidores remotos para abrir la sesión en ${item.hostName || item.hostId}`,
        });
        return;
      }
      const target = remoteDefaultTarget("claude", remote.sshHost);
      if (!target) {
        json(res, 400, { error: "No hay destino SSH disponible para abrir la sesión remota" });
        return;
      }
      try {
        const ran = await openRemoteSession(target, remote.sshHost, item.mention.sessionId, "");
        json(res, 200, { app: ran, sessionId: item.mention.sessionId });
      } catch (e) {
        json(res, 502, { error: (e as Error).message });
      }
      return;
    }
    const t = await findThreadByItemId(itemId);
    if (t === undefined || t.sessionId === "") {
      json(res, 404, { error: "no analysis session for this item" });
      return;
    }
    const { cwd } = (await loadAppConfig()).mentions;
    try {
      const app = await openTerminalTab(cwd, `claude --resume ${t.sessionId}`);
      json(res, 200, { app, sessionId: t.sessionId });
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const send = p.match(/^\/api\/inbox\/(.+)\/send$/);
  if (send !== null && req.method === "POST") {
    // Sends as you, so unlike the rest of the API it refuses any page but the board's own or an authenticated client:
    // CORS alone would let another site open in the browser post here.
    if (!fromBoard(req, cfgPort) && !authedRemote) {
      json(res, 403, { error: "only the board or a local process can send" });
      return;
    }
    const item = await findItem(decodeURIComponent(send[1]));
    const target = item === undefined ? null : targetOf(item.url);
    const body = await readBody(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (item === undefined || target === null || text === "") {
      json(res, 400, { error: "item without a Slack permalink, or empty text" });
      return;
    }
    try {
      const appCfg = await loadAppConfig();
      const slackHost = resolveProcessHost(appCfg, "slack");
      const localSlackOk = await slackConfigured();
      const sent =
        localSlackOk || slackHost.isLocal || !slackHost.remote
          ? await sendReply(target, text)
          : await proxyRemoteSlackSend(slackHost.remote, target, text);
      await recordSent(item, sent);
      const sk = slackKeyOf(item.url);
      if (sk !== null) {
        if (slackHost.isLocal) {
          await markSlackHandled(sk.key, sk.ts, "reply").catch(() => undefined);
        } else if (slackHost.remote) {
          await proxyRemoteMarkSlackHandled(slackHost.remote, sk.key, sk.ts).catch(() => undefined);
        }
      }
      json(res, 200, sent);
    } catch (e) {
      json(res, 502, { error: (e as Error).message });
    }
    return;
  }

  const inbox = p.match(/^\/api\/inbox\/(.+)$/);
  if (inbox !== null && req.method === "PATCH") {
    const body = await readBody(req);
    const statuses: InboxStatus[] = ["pending", "done", "dismissed", "snoozed"];
    const saved = await saveDecision(decodeURIComponent(inbox[1]), {
      ...(statuses.includes(body.status) ? { status: body.status as InboxStatus } : {}),
      ...(typeof body.approve === "boolean" ? { approve: body.approve } : {}),
      ...(typeof body.text === "string" ? { text: body.text } : {}),
    });
    if (saved === null) json(res, 404, { error: "item not found" });
    else json(res, 200, saved);
    return;
  }

  const m = p.match(/^\/api\/sessions\/([^/]+)(\/[a-z]+)?$/);
  if (m !== null) {
    const id = decodeURIComponent(m[1]);
    const action = m[2] ?? "";
    const remoteRef = decodeRemoteId(id);

    if (remoteRef !== null) {
      const appCfg = await loadAppConfig();
      const remote = appCfg.remotes.find((r) => r.id === remoteRef.remoteId && r.enabled);
      if (!remote) {
        json(res, 404, { error: `Servidor remoto no encontrado: ${remoteRef.remoteId}` });
        return;
      }

      if (action === "" && req.method === "GET") {
        try {
          const hubUserData = await loadUserData();
          const cached = lastRemoteSessions.get(id);
          const detail = await fetchRemoteDetail(remote, remoteRef.rawId, cached);
          const ud = userDataFor(hubUserData, id);
          detail.session = mergeRemoteSessionUserData(detail.session, ud);
          lastRemoteSessions.set(id, detail.session);
          json(res, 200, detail);
        } catch (e) {
          json(res, 502, { error: (e as Error).message });
        }
        return;
      }

      if (action === "/file" && req.method === "GET") {
        const requestedPath = (url.searchParams.get("path") ?? "").trim();
        if (!requestedPath) {
          json(res, 400, { error: "path query parameter is required" });
          return;
        }
        try {
          const payload = await proxyRemoteSessionFile(remote, remoteRef.rawId, requestedPath);
          json(res, 200, payload);
        } catch (e) {
          const status = (e as { status?: number })?.status;
          json(res, status && status >= 400 && status < 600 ? status : 502, { error: (e as Error).message });
        }
        return;
      }

      if (action === "/user" && req.method === "PATCH") {
        const body = await readBody(req);
        let lastActivity =
          typeof body.lastActivity === "string" && body.lastActivity !== ""
            ? body.lastActivity
            : lastRemoteSessions.get(id)?.lastActivity ?? "";
        if (typeof body.dismissed === "boolean" && body.dismissed && lastActivity === "") {
          const detail = await fetchRemoteDetail(remote, remoteRef.rawId).catch(() => null);
          lastActivity = detail?.session.lastActivity || new Date().toISOString();
        }
        const remotePatch = {
          ...(typeof body.group === "string" ? { group: body.group } : {}),
          ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
          ...(typeof body.dismissed === "boolean" ? { dismissed: body.dismissed } : {}),
          ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
        };
        const [saved] = await Promise.all([
          saveUserData(id, {
            ...(typeof body.group === "string" ? { group: body.group } : {}),
            ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
            ...(typeof body.name === "string" ? { customName: body.name.trim() } : {}),
            ...(typeof body.dismissed === "boolean"
              ? { dismissedAt: body.dismissed ? lastActivity : "" }
              : {}),
          }),
          // Propagate user-data changes to the owning remote node so mobile/direct clients stay in sync.
          Object.keys(remotePatch).length > 0
            ? proxyRemoteSessionUser(remote, remoteRef.rawId, remotePatch).catch(() => null)
            : Promise.resolve(null),
        ]);
        const cached = lastRemoteSessions.get(id);
        if (cached) {
          lastRemoteSessions.set(id, {
            ...cached,
            ...(saved.customName?.trim() ? { name: saved.customName.trim() } : {}),
            group: saved.group,
            notes: saved.notes,
            dismissedAt: saved.dismissedAt,
            dismissed: isDismissed(cached.lastActivity, saved.dismissedAt),
          });
        }
        json(res, 200, saved);
        return;
      }

      if (action === "/open" && req.method === "POST") {
        if (!fromBoard(req, cfgPort)) {
          json(res, 403, { error: "local only" });
          return;
        }
        const body = await readBody(req);
        let sess = lastRemoteSessions.get(id) ?? null;
        if (!sess) {
          const detail = await fetchRemoteDetail(remote, remoteRef.rawId).catch(() => null);
          sess = detail?.session ?? null;
        }
        if (!sess) {
          json(res, 404, { error: "Sesión remota no encontrada" });
          return;
        }
        const target = (body.target as OpenTarget | undefined) ?? remoteDefaultTarget(sess.provider, remote.sshHost);
        if (!target) {
          json(res, 400, { error: "Configurá sshHost en Ajustes → Servidores remotos para abrir por SSH" });
          return;
        }
        try {
          const ran = await openRemoteSession(target, remote.sshHost, remoteRef.rawId, sess.projectPath ?? "");
          json(res, 200, { ok: true, ran });
        } catch (e) {
          json(res, 500, { ok: false, error: (e as Error).message });
        }
        return;
      }

      if (action === "/resume" && req.method === "POST") {
        if (!fromBoard(req, cfgPort) && !authedRemote) {
          json(res, 403, { error: "forbidden" });
          return;
        }
        const body = await readBody(req);
        const force = body?.force === true;
        try {
          const resumed = await proxyRemoteSessionResume(remote, remoteRef.rawId, { force });
          await saveUserData(id, { dismissedAt: "" }).catch(() => {});
          const cached = lastRemoteSessions.get(id);
          if (cached) {
            lastRemoteSessions.set(id, {
              ...cached,
              dismissed: false,
              dismissedAt: "",
              tmuxSession: resumed.dispatch.tmuxSession,
              ...(force
                ? {
                    status: "waiting_user" as const,
                    liveStatus: "waiting_input" as const,
                    pendingQuestion: null,
                    waitingReason: "",
                  }
                : {}),
            });
          }
          clearScanCaches();
          json(res, 200, { ok: true, ...resumed });
        } catch (e) {
          json(res, 400, { error: (e as Error).message });
        }
        return;
      }

      if (action === "/reveal" && req.method === "POST") {
        const sess = lastRemoteSessions.get(id);
        json(res, 400, {
          error: sess
            ? `El archivo está en ${remote.name}: ${sess.filePath}`
            : `El archivo está en el servidor remoto ${remote.name}`,
        });
        return;
      }
    }

    const s = await findLocalSession(id);
    if (s === undefined) {
      json(res, 404, { error: "session not found" });
      return;
    }

    if (action === "" && req.method === "GET") {
      const t = await readTranscript(s.filePath, s.provider, s.model);
      const context = t.context ?? s.context;
      json(res, 200, {
        session: context ? { ...s, context } : s,
        timeline: t.events,
        totalEvents: t.totalEvents,
        files: t.files,
        prs: t.prs,
        ...(context ? { context } : {}),
        openOptions: optionsFor(s.provider, s.id),
        defaultTarget: defaultTarget(s.provider, s.client),
      });
      return;
    }

    if (action === "/file" && req.method === "GET") {
      const requestedPath = (url.searchParams.get("path") ?? "").trim();
      if (!requestedPath) {
        json(res, 400, { error: "path query parameter is required" });
        return;
      }
      const additionalDirs: string[] = [];
      if (s.environmentId?.startsWith("custom-")) {
        const customs = await loadCustomEnvironments().catch(() => []);
        const hit = customs.find((c) => c.id === s.environmentId);
        if (hit) additionalDirs.push(...hit.additionalDirs);
      }
      try {
        const payload = await readSessionFile(requestedPath, {
          projectPath: s.projectPath,
          additionalDirs,
        });
        json(res, 200, payload);
      } catch {
        try {
          const t = await readTranscript(s.filePath, s.provider, s.model);
          const payload = await readSessionFile(requestedPath, {
            projectPath: s.projectPath,
            additionalDirs,
            touchedFiles: t.files,
          });
          json(res, 200, payload);
        } catch (e) {
          json(res, 404, { error: (e as Error).message });
        }
      }
      return;
    }

    if (action === "/user" && req.method === "PATCH") {
      const body = await readBody(req);
      const saved = await saveUserData(id, {
        ...(typeof body.group === "string" ? { group: body.group } : {}),
        ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
        ...(typeof body.name === "string" ? { customName: body.name.trim() } : {}),
        // Stamped against the session's last activity, so a reply reopens it.
        ...(typeof body.dismissed === "boolean"
          ? { dismissedAt: body.dismissed ? s.lastActivity : "" }
          : {}),
      });
      clearScanCaches(); // the next scan must re-read what the user just wrote
      json(res, 200, saved);
      return;
    }

    if (action === "/open" && req.method === "POST") {
      const body = await readBody(req);
      const target: OpenTarget = body.target ?? defaultTarget(s.provider, s.client);
      try {
        const ran = await openSession(target, s.id, s.projectPath ?? "");
        json(res, 200, { ok: true, ran });
      } catch (e) {
        json(res, 500, { ok: false, error: (e as Error).message });
      }
      return;
    }

    if (action === "/resume" && req.method === "POST") {
      if (!fromBoard(req, cfgPort) && !authedRemote) {
        json(res, 403, { error: "forbidden" });
        return;
      }
      const body = await readBody(req);
      const force = body?.force === true;
      const appCfg = await loadAppConfig();
      try {
        const knownTmuxSessions: string[] = [];
        if (force) {
          const [scanRes, liveDispatches] = await Promise.all([
            scan().catch(() => ({ sessions: [s] as FleetSession[] })),
            listLiveDispatches(appCfg).catch(() => []),
          ]);
          const allSessions = scanRes.sessions.some((x) => x.id === s.id)
            ? scanRes.sessions
            : [...scanRes.sessions, s];
          const matched = await matchSessionsToTmux(appCfg, allSessions, liveDispatches).catch(() => new Map());
          const hit = matched.get(s.id);
          if (hit?.tmuxSession) knownTmuxSessions.push(hit.tmuxSession);
          clearSessionParseCache(s.filePath);
        }
        const resumed = await resumeSessionInTmux(appCfg, s, { force, knownTmuxSessions });
        if (s.dismissed || force) {
          await saveUserData(s.id, { dismissedAt: "" }).catch(() => {});
        }
        clearScanCaches();
        json(res, 200, { ok: true, ...resumed });
      } catch (e) {
        json(res, 400, { error: (e as Error).message });
      }
      return;
    }

    if (action === "/reveal" && req.method === "POST") {
      await revealFile(s.filePath);
      json(res, 200, { ok: true });
      return;
    }
  }

  json(res, 404, { error: "no route" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    json(res, 500, { error: (e as Error).message });
  });
});

const cfg = await loadAppConfig();
cfgPort = Number(process.env.AGENT_BOARD_PORT) || cfg.port;
// Loopback only: the board reads every local transcript, it must not be reachable
// from the network.
server.listen(cfgPort, "127.0.0.1", () => {
  console.log(`Agent Board${NODE_MODE ? " (node mode)" : ""} → http://127.0.0.1:${cfgPort}`);
  warmTimeCache(cfg, { calendar: !NODE_MODE });
  // Pre-warm the 30-day historical transcript mtime cache in the background so opening History is fast.
  setTimeout(() => {
    void scanHistory(DEFAULT_HISTORY_DAYS).catch(() => {});
  }, 2500).unref();
  // Start per-process watchers in both Hub and Node mode; disabled processes stay completely idle.
  void startProcessesWatcher();
  if (isBleConfigured()) {
    startHomeBleHelper();
  }
  if (isHomeConfigured()) {
    startHomePowerWatcher();
  }
  if (NODE_MODE) {
    startMetricsSampler();
    void (async () => {
      const [token, ts] = await Promise.all([
        resolveMobileToken(),
        readTailscaleSetup({ ...cfg, port: cfgPort }),
      ]);
      const baseUrl = ts.shareUrl ? ts.shareUrl.replace(/\/share$/, "") : "";
      console.log(`  Host:      ${os.hostname()} (${process.platform})`);
      console.log(`  Token:     ${token}`);
      if (ts.serveActive && baseUrl) {
        console.log(`  Tailscale: ${baseUrl} (activo)`);
      } else {
        console.log(`  Tailscale: inactivo — ejecutá:\n    ${ts.serveCommand}`);
        if (baseUrl) console.log(`  URL luego: ${baseUrl}`);
      }
    })();
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopHomeBleHelper();
    stopHomePowerWatcher();
    process.exit(0);
  });
}
