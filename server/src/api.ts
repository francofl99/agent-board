import { createReadStream, promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCalendarAuthUrl,
  disconnectCalendar,
  getCalendarStatus,
  handleCalendarOAuthCallback,
  parseGoogleCredentialsJson,
  syncCalendar,
} from "./calendar.js";
import { loadAppConfig, saveAppConfig } from "./config.js";
import { scanFleet } from "./fleet.js";
import { defaultTarget, openLink, openSession, openTerminalTab, optionsFor, revealFile, type OpenTarget } from "./open.js";
import { findItem, inboxView, recordSent, saveDecision, type InboxStatus } from "./inbox.js";
import { namedAutopilot } from "./issues.js";
import {
  postedCount,
  recordLaunch,
  postCandidates,
  postThread,
  approveThread,
  findThreadByItemId,
  mentionsStatus,
  readRuns,
  readSessionLog,
  rescheduleMentions,
  retryThread,
  startMentionsWatcher,
  tick,
} from "./mentions.js";
import { addNote, loadNotes } from "./notes.js";
import { sendReply, slackConfigured, targetOf } from "./slack.js";
import { readTranscript } from "./timeline.js";
import { addGroup, knownGroups, saveUserData } from "./store.js";
import { loadThemes, THEMES_DIR } from "./themes.js";
import { buildTimeReport, warmTimeCache } from "./time.js";
import {
  addManualEntry,
  deleteManualEntry,
  saveEntryOverride,
  saveSessionOverride,
  updateManualEntry,
} from "./time-store.js";
import type { ScanResult } from "./fleet.js";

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
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

// The Fleet poll and a detail request that follows it would otherwise scan the same
// transcripts twice within milliseconds.
let last: { at: number; result: ScanResult } | null = null;
const SCAN_TTL_MS = 1000;

async function scan(): Promise<ScanResult> {
  if (last !== null && Date.now() - last.at < SCAN_TTL_MS) return last.result;
  const result = await scanFleet(await loadAppConfig());
  last = { at: Date.now(), result };
  return result;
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
  // The entry document must never come from cache, or a rebuilt UI keeps serving the
  // previous bundle; the hashed assets it points at are safe to cache.
  const cache = rel === "index.html" ? "no-store" : "public, max-age=31536000, immutable";
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "cache-control": cache,
  });
  createReadStream(file).pipe(res);
}

// A browser always names the page behind a cross-site POST, so a request with no Origin
// comes from a local process (personal-console's proxy), which could read the token anyway.
function fromBoard(req: http.IncomingMessage, port: number): boolean {
  const local = [`127.0.0.1:${port}`, `localhost:${port}`];
  const pages = [...local, "127.0.0.1:4320", "localhost:4320"].map((h) => `http://${h}`);
  const origins = new Set([...pages, "tauri://localhost"]);
  const origin = req.headers.origin;
  return local.includes(req.headers.host ?? "") && (origin === undefined || origins.has(origin));
}

let cfgPort = 4319;


async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  res.setHeader("access-control-allow-origin", "*"); // the Vite dev server is another origin
  res.setHeader("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (!p.startsWith("/api/")) {
    await serveStatic(p, res);
    return;
  }

  if (p === "/api/fleet" && req.method === "GET") {
    const [result, groups, cfg] = await Promise.all([scan(), knownGroups(), loadAppConfig()]);
    json(res, 200, { ...result, groups, refreshMs: cfg.refreshMs });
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

  if (p === "/api/calendar/callback" && req.method === "GET") {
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
        calendar: { ...appCfg.calendar, clientSecret: appCfg.calendar.clientSecret ? "••••••••" : "" },
      });
      return;
    }
    if (req.method === "PATCH") {
      const patch = await readBody(req);
      if (patch && typeof patch === "object") delete patch.calendar;
      const saved = await saveAppConfig(patch);
      json(res, 200, {
        ...saved,
        calendar: { ...saved.calendar, clientSecret: saved.calendar.clientSecret ? "••••••••" : "" },
      });
      return;
    }
  }

  if (p === "/api/notes") {
    if (req.method === "GET") {
      json(res, 200, await loadNotes());
      return;
    }
    if (req.method === "POST") {
      const note = await addNote(await readBody(req));
      if (note === null) json(res, 400, { error: "text or url required" });
      else json(res, 201, note);
      return;
    }
  }

  if (p === "/api/inbox" && req.method === "GET") {
    json(res, 200, await inboxView());
    return;
  }

  if (p === "/api/slack" && req.method === "GET") {
    json(res, 200, { configured: await slackConfigured() });
    return;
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
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body ?? {})) {
      if (k in cur && typeof v === typeof (cur as unknown as Record<string, unknown>)[k]) patch[k] = v;
    }
    const saved = await saveAppConfig({ mentions: { ...cur, ...patch } });
    rescheduleMentions(saved.mentions.intervalSec);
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
    // Writes to Mirror as you (label + status): the board's own page only.
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can post a task to the autopilot" });
      return;
    }
    const out = await postThread(decodeURIComponent(post[1]));
    json(res, out.ok ? 200 : 409, out);
    return;
  }

  const approve = p.match(/^\/api\/inbox\/(.+)\/approve$/);
  if (approve !== null && req.method === "POST") {
    // Approves on GitHub as you: the board's own page only, and the gate is checked again here.
    if (!fromBoard(req, cfgPort)) {
      json(res, 403, { error: "only the board can approve" });
      return;
    }
    const body = await readBody(req);
    try {
      const out = await approveThread(decodeURIComponent(approve[1]), typeof body.text === "string" ? body.text : "");
      if (out.ok) json(res, 200, out);
      else json(res, 409, { error: `No se puede aprobar: ${(out.reasons ?? []).join(", ")}`, reasons: out.reasons });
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
    const t = await findThreadByItemId(decodeURIComponent(resume[1]));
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
    // Sends as you, so unlike the rest of the API it refuses any page but the board's own:
    // CORS alone would let another site open in the browser post here.
    if (!fromBoard(req, cfgPort)) {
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
      const sent = await sendReply(target, text);
      await recordSent(item, sent);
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
    const { sessions } = await scan();
    const s = sessions.find((x) => x.id === id);
    if (s === undefined) {
      json(res, 404, { error: "session not found" });
      return;
    }

    if (action === "" && req.method === "GET") {
      const t = await readTranscript(s.filePath, s.provider);
      json(res, 200, {
        session: s,
        timeline: t.events,
        totalEvents: t.totalEvents,
        files: t.files,
        prs: t.prs,
        openOptions: optionsFor(s.provider, s.id),
        defaultTarget: defaultTarget(s.provider, s.client),
      });
      return;
    }

    if (action === "/user" && req.method === "PATCH") {
      const body = await readBody(req);
      const saved = await saveUserData(id, {
        ...(typeof body.group === "string" ? { group: body.group } : {}),
        ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
        // Stamped against the session's last activity, so a reply reopens it.
        ...(typeof body.dismissed === "boolean"
          ? { dismissedAt: body.dismissed ? s.lastActivity : "" }
          : {}),
      });
      last = null; // the next scan must re-read what the user just wrote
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
cfgPort = cfg.port;
// Loopback only: the board reads every local transcript, it must not be reachable
// from the network.
// AGENT_BOARD_PORT runs a second board (a branch under test) next to the installed one.
cfgPort = Number(process.env.AGENT_BOARD_PORT) || cfg.port;
server.listen(cfgPort, "127.0.0.1", () => {
  console.log(`Agent Board → http://127.0.0.1:${cfgPort}`);
  warmTimeCache(cfg);
  void startMentionsWatcher();
});
