import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR, type AppConfig, type CalendarConfig } from "./config.js";

const run = promisify(execFile);

const KEYCHAIN_SERVICE = "agent-board-gcal";
const KEYCHAIN_ACCOUNT = "oauth";
const AUTH_FILE = path.join(CONFIG_DIR, "calendar-auth.json");
const CACHE_FILE = path.join(CONFIG_DIR, "calendar-cache.json");
const CACHE_VERSION = 1;
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const RECENT_SYNC_DAYS = 14;
const AUTH_STATE_TTL_MS = 10 * 60_000;

export interface GoogleCalendarEvent {
  id?: string;
  status?: string;
  eventType?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  recurringEventId?: string;
  updated?: string;
  attendeesOmitted?: boolean;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { email?: string; self?: boolean };
  attendees?: {
    email?: string;
    self?: boolean;
    organizer?: boolean;
    resource?: boolean;
    responseStatus?: string;
  }[];
  conferenceData?: {
    entryPoints?: { entryPointType?: string; uri?: string }[];
  };
}

export interface CachedMeetEvent {
  id: string;
  recurringEventId: string | null;
  title: string;
  startMs: number;
  endMs: number;
  meetUrl: string;
  htmlLink: string;
  organizerEmail: string;
  attendeeCount: number;
  updated: string;
}

interface StoredOAuth {
  refreshToken: string;
  accountEmail: string;
  connectedAt: string;
}

interface CalendarDiskCache {
  version: number;
  calendarId: string;
  accountEmail: string;
  historyFromMs: number;
  lastSyncAt: string;
  lastError: string;
  events: Record<string, CachedMeetEvent>;
}

export interface CalendarStatus {
  configured: boolean;
  connected: boolean;
  clientId: string;
  hasClientSecret: boolean;
  calendarId: string;
  defaultProject: string;
  historyDays: number;
  autoSyncMinutes: number;
  redirectUri: string;
  accountEmail: string;
  connectedAt: string;
  lastSyncAt: string | null;
  eventCount: number;
  syncing: boolean;
  error: string;
}

export interface CalendarTimeSummary {
  configured: boolean;
  connected: boolean;
  accountEmail: string;
  eventCount: number;
  lastSyncAt: string | null;
  syncing: boolean;
  error: string;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

const VIDEO_LINK_RE =
  /https?:\/\/(?:meet\.google\.com\/[a-z0-9-]+|(?:[a-z0-9-]+\.)?zoom\.us\/(?:j|my|w)\/[^\s<>")]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>")]+|teams\.live\.com\/meet\/[^\s<>")]+|(?:[a-z0-9-]+\.)?webex\.com\/(?:meet|join)\/[^\s<>")]+|whereby\.com\/[^\s<>")]+|meet\.jit\.si\/[^\s<>")]+|app\.slack\.com\/huddle\/[^\s<>")]+|app\.gather\.town\/app\/[^\s<>")]+)/i;

export function parseGoogleCredentialsJson(raw: string): { clientId: string; clientSecret: string } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, any>;
    const root = parsed.installed ?? parsed.web ?? parsed;
    const clientId = typeof root?.client_id === "string" ? root.client_id.trim() : "";
    const clientSecret = typeof root?.client_secret === "string" ? root.client_secret.trim() : "";
    if (!clientId) return null;
    return { clientId, clientSecret };
  } catch {
    return null;
  }
}

export function extractVideoCallLink(ev: GoogleCalendarEvent): string {
  if (typeof ev.hangoutLink === "string" && ev.hangoutLink.trim() !== "") {
    return ev.hangoutLink.trim();
  }
  const eps = ev.conferenceData?.entryPoints;
  if (Array.isArray(eps)) {
    const video = eps.find((ep) => ep?.entryPointType === "video" && typeof ep.uri === "string" && ep.uri.trim() !== "");
    if (video?.uri) return video.uri.trim();
  }
  for (const field of [ev.location, ev.description]) {
    if (typeof field !== "string" || field === "") continue;
    const match = field.match(VIDEO_LINK_RE);
    if (match) return match[0];
  }
  return "";
}

export function filterAcceptedMeetEvent(ev: GoogleCalendarEvent): CachedMeetEvent | null {
  if (!ev || typeof ev.id !== "string" || ev.id === "") return null;
  if (ev.status === "cancelled") return null;

  // Exclude reminders, out-of-office, focus time, working location, birthdays, Gmail-auto events.
  if (ev.eventType && ev.eventType !== "default") return null;

  // Timed events only (rejects all-day events which only carry start.date).
  const startRaw = ev.start?.dateTime;
  const endRaw = ev.end?.dateTime;
  if (typeof startRaw !== "string" || typeof endRaw !== "string") return null;
  const startMs = Date.parse(startRaw);
  const endMs = Date.parse(endRaw);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;

  // Must carry a video call link (Google Meet, Zoom, Teams, Webex, etc.).
  const meetUrl = extractVideoCallLink(ev);
  if (meetUrl === "") return null;

  const attendees = Array.isArray(ev.attendees) ? ev.attendees : [];
  const nonSelfPeople = attendees.filter((a) => !a.self && !a.resource);
  const selfAttendee = attendees.find((a) => a.self === true);

  // Reject solo self-created blocks/reminders (Google Workspace often auto-attaches Meet links).
  if (ev.organizer?.self === true && !ev.attendeesOmitted && nonSelfPeople.length === 0) {
    return null;
  }

  // Strictly accepted meetings only.
  if (selfAttendee) {
    if (selfAttendee.responseStatus !== "accepted") return null;
  } else {
    // Edge case: API-created event where organizer is self with external guests but omitted from attendees.
    if (!(ev.organizer?.self === true && nonSelfPeople.length > 0)) return null;
  }

  const attendeeCount = attendees.filter((a) => !a.resource).length;

  return {
    id: ev.id,
    recurringEventId: typeof ev.recurringEventId === "string" && ev.recurringEventId !== "" ? ev.recurringEventId : null,
    title: (ev.summary ?? "").replace(/\s+/g, " ").trim() || "(Sin título)",
    startMs,
    endMs,
    meetUrl,
    htmlLink: typeof ev.htmlLink === "string" ? ev.htmlLink : "",
    organizerEmail: typeof ev.organizer?.email === "string" ? ev.organizer.email : "",
    attendeeCount,
    updated: typeof ev.updated === "string" ? ev.updated : "",
  };
}

// ---------------------------------------------------------------------------
// Credentials & Token Storage (Keychain + 0600 fallback)
// ---------------------------------------------------------------------------

function resolveClientCreds(cal: CalendarConfig): { clientId: string; clientSecret: string } {
  const clientId = (process.env.GOOGLE_CALENDAR_CLIENT_ID?.trim() || cal.clientId || "").trim();
  const clientSecret = (process.env.GOOGLE_CALENDAR_CLIENT_SECRET?.trim() || cal.clientSecret || "").trim();
  return { clientId, clientSecret };
}

export function redirectUriFor(port: number): string {
  return `http://127.0.0.1:${port}/api/calendar/callback`;
}

function useKeychain(): boolean {
  // Test instances using AGENT_BOARD_DIR stay isolated from the user's real Keychain.
  return process.platform === "darwin" && !process.env.AGENT_BOARD_DIR?.trim();
}

let cachedStoredAuth: StoredOAuth | null | undefined = undefined;
let cachedAccessToken: { token: string; expiresAtMs: number } | null = null;

async function loadStoredAuth(): Promise<StoredOAuth | null> {
  if (cachedStoredAuth !== undefined) return cachedStoredAuth;

  if (useKeychain()) {
    try {
      const { stdout } = await run("security", [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
      ]);
      const parsed = JSON.parse(stdout.trim()) as Partial<StoredOAuth>;
      if (typeof parsed.refreshToken === "string" && parsed.refreshToken !== "") {
        cachedStoredAuth = {
          refreshToken: parsed.refreshToken,
          accountEmail: typeof parsed.accountEmail === "string" ? parsed.accountEmail : "",
          connectedAt: typeof parsed.connectedAt === "string" ? parsed.connectedAt : "",
        };
        return cachedStoredAuth;
      }
    } catch {
      // Not in Keychain yet — check file fallback below.
    }
  }

  const raw = await fs.readFile(AUTH_FILE, "utf8").catch(() => "");
  if (raw !== "") {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredOAuth>;
      if (typeof parsed.refreshToken === "string" && parsed.refreshToken !== "") {
        cachedStoredAuth = {
          refreshToken: parsed.refreshToken,
          accountEmail: typeof parsed.accountEmail === "string" ? parsed.accountEmail : "",
          connectedAt: typeof parsed.connectedAt === "string" ? parsed.connectedAt : "",
        };
        return cachedStoredAuth;
      }
    } catch {
      /* ignore corrupt auth file */
    }
  }

  cachedStoredAuth = null;
  return null;
}

async function saveStoredAuth(auth: StoredOAuth): Promise<void> {
  cachedStoredAuth = auth;
  const serialized = JSON.stringify(auth);

  if (useKeychain()) {
    try {
      await run("security", [
        "add-generic-password",
        "-U",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
        serialized,
      ]);
      // Clean up any leftover file fallback once Keychain succeeds.
      await fs.unlink(AUTH_FILE).catch(() => {});
      return;
    } catch {
      // Fall through to 0600 file if Keychain is locked/unavailable.
    }
  }

  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(AUTH_FILE, serialized + "\n", { mode: 0o600 });
}

async function clearStoredAuth(): Promise<void> {
  cachedStoredAuth = null;
  cachedAccessToken = null;
  if (useKeychain()) {
    await run("security", [
      "delete-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      KEYCHAIN_ACCOUNT,
    ]).catch(() => {});
  }
  await fs.unlink(AUTH_FILE).catch(() => {});
}

// ---------------------------------------------------------------------------
// Disk Cache
// ---------------------------------------------------------------------------

let memCache: CalendarDiskCache | null = null;
let inflightSync: Promise<CalendarDiskCache> | null = null;

function emptyCache(calendarId = "primary"): CalendarDiskCache {
  return {
    version: CACHE_VERSION,
    calendarId,
    accountEmail: "",
    historyFromMs: 0,
    lastSyncAt: "",
    lastError: "",
    events: {},
  };
}

async function loadCache(calendarId = "primary"): Promise<CalendarDiskCache> {
  if (memCache !== null) return memCache;
  const raw = await fs.readFile(CACHE_FILE, "utf8").catch(() => "");
  if (raw !== "") {
    try {
      const parsed = JSON.parse(raw) as Partial<CalendarDiskCache>;
      if (parsed.version === CACHE_VERSION && parsed.events && typeof parsed.events === "object") {
        memCache = {
          version: CACHE_VERSION,
          calendarId: typeof parsed.calendarId === "string" ? parsed.calendarId : calendarId,
          accountEmail: typeof parsed.accountEmail === "string" ? parsed.accountEmail : "",
          historyFromMs: typeof parsed.historyFromMs === "number" ? parsed.historyFromMs : 0,
          lastSyncAt: typeof parsed.lastSyncAt === "string" ? parsed.lastSyncAt : "",
          lastError: typeof parsed.lastError === "string" ? parsed.lastError : "",
          events: parsed.events as Record<string, CachedMeetEvent>,
        };
        return memCache;
      }
    } catch {
      /* ignore corrupt cache */
    }
  }
  memCache = emptyCache(calendarId);
  return memCache;
}

async function saveCache(cache: CalendarDiskCache): Promise<void> {
  memCache = cache;
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = CACHE_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
  await fs.rename(tmp, CACHE_FILE);
}

// ---------------------------------------------------------------------------
// OAuth 2.0 + PKCE Flow
// ---------------------------------------------------------------------------

interface PendingAuth {
  codeVerifier: string;
  redirectUri: string;
  createdAtMs: number;
}

const pendingAuths = new Map<string, PendingAuth>();

function prunePendingAuths(): void {
  const cutoff = Date.now() - AUTH_STATE_TTL_MS;
  for (const [k, v] of pendingAuths.entries()) {
    if (v.createdAtMs < cutoff) pendingAuths.delete(k);
  }
}

export function createCalendarAuthUrl(cfg: AppConfig, port: number): { url: string; redirectUri: string } {
  const { clientId } = resolveClientCreds(cfg.calendar);
  if (!clientId) {
    throw new Error("Configurá primero el Client ID de Google OAuth en Ajustes.");
  }
  prunePendingAuths();

  const state = crypto.randomBytes(24).toString("hex");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const redirectUri = redirectUriFor(port);

  pendingAuths.set(state, { codeVerifier, redirectUri, createdAtMs: Date.now() });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
  });

  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    redirectUri,
  };
}

async function exchangeToken(body: URLSearchParams): Promise<{
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
}> {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await r.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!r.ok || !data.access_token) {
    const detail = data.error_description || data.error || `HTTP ${r.status}`;
    throw new Error(`Google OAuth: ${detail}`);
  }
  return {
    access_token: data.access_token,
    expires_in: data.expires_in,
    refresh_token: data.refresh_token,
  };
}

async function fetchCalendarAccountEmail(accessToken: string, calendarId: string): Promise<string> {
  try {
    const r = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}`,
      {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!r.ok) return "";
    const meta = (await r.json()) as { id?: string; summary?: string };
    return meta.id || meta.summary || "";
  } catch {
    return "";
  }
}

export async function handleCalendarOAuthCallback(
  cfg: AppConfig,
  params: URLSearchParams
): Promise<{ accountEmail: string }> {
  const err = params.get("error");
  if (err) {
    throw new Error(`Autorización rechazada por Google (${err}).`);
  }
  const code = params.get("code") ?? "";
  const state = params.get("state") ?? "";
  if (!code || !state) {
    throw new Error("Faltan parámetros de autorización (code/state).");
  }
  prunePendingAuths();
  const pending = pendingAuths.get(state);
  if (!pending) {
    throw new Error("La solicitud de conexión expiró o ya fue usada. Probá conectar de nuevo desde Ajustes.");
  }
  pendingAuths.delete(state);

  const { clientId, clientSecret } = resolveClientCreds(cfg.calendar);
  if (!clientId) throw new Error("Falta el Client ID de Google Calendar.");

  const form = new URLSearchParams({
    client_id: clientId,
    code,
    code_verifier: pending.codeVerifier,
    grant_type: "authorization_code",
    redirect_uri: pending.redirectUri,
  });
  if (clientSecret) form.set("client_secret", clientSecret);

  const tok = await exchangeToken(form);
  const existing = await loadStoredAuth();
  const refreshToken = tok.refresh_token || existing?.refreshToken || "";
  if (!refreshToken) {
    throw new Error("Google no devolvió refresh_token. Revocá el acceso en tu cuenta de Google y volvé a conectar.");
  }

  cachedAccessToken = {
    token: tok.access_token,
    expiresAtMs: Date.now() + Math.max(60, (tok.expires_in ?? 3600) - 60) * 1000,
  };

  const calendarId = cfg.calendar.calendarId || "primary";
  const accountEmail = await fetchCalendarAccountEmail(tok.access_token, calendarId);

  await saveStoredAuth({
    refreshToken,
    accountEmail,
    connectedAt: new Date().toISOString(),
  });

  // Trigger full 6-month historical sync asynchronously so the browser callback returns immediately.
  void syncCalendar(cfg, { full: true }).catch(() => {});

  return { accountEmail };
}

async function getValidAccessToken(cfg: AppConfig): Promise<string> {
  if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAtMs) {
    return cachedAccessToken.token;
  }
  const auth = await loadStoredAuth();
  if (!auth?.refreshToken) {
    throw new Error("Google Calendar no está conectado.");
  }
  const { clientId, clientSecret } = resolveClientCreds(cfg.calendar);
  if (!clientId) {
    throw new Error("Falta el Client ID de Google Calendar.");
  }

  const form = new URLSearchParams({
    client_id: clientId,
    refresh_token: auth.refreshToken,
    grant_type: "refresh_token",
  });
  if (clientSecret) form.set("client_secret", clientSecret);

  const tok = await exchangeToken(form);
  cachedAccessToken = {
    token: tok.access_token,
    expiresAtMs: Date.now() + Math.max(60, (tok.expires_in ?? 3600) - 60) * 1000,
  };
  return tok.access_token;
}

export async function disconnectCalendar(): Promise<void> {
  const auth = await loadStoredAuth();
  if (auth?.refreshToken) {
    // Best-effort revocation with Google.
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(auth.refreshToken)}`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }
  await clearStoredAuth();
  memCache = emptyCache();
  await fs.unlink(CACHE_FILE).catch(() => {});
}

// ---------------------------------------------------------------------------
// Sync Engine (6-month history + fast rolling daily sync)
// ---------------------------------------------------------------------------

function startOfLocalDayDaysAgo(daysAgo: number): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - daysAgo);
  return d.getTime();
}

function endOfTodayLocal(): number {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

async function fetchEventsRange(
  accessToken: string,
  calendarId: string,
  fromMs: number,
  toMs: number
): Promise<GoogleCalendarEvent[]> {
  const all: GoogleCalendarEvent[] = [];
  let pageToken = "";

  for (let page = 0; page < 25; page++) {
    const qs = new URLSearchParams({
      singleEvents: "true",
      orderBy: "startTime",
      timeMin: new Date(fromMs).toISOString(),
      timeMax: new Date(toMs).toISOString(),
      maxResults: "2500",
    });
    if (pageToken) qs.set("pageToken", pageToken);

    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`;
    const r = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(20_000),
    });

    if (!r.ok) {
      let detail = `HTTP ${r.status}`;
      try {
        const errBody = (await r.json()) as { error?: { message?: string } };
        if (errBody.error?.message) detail = errBody.error.message;
      } catch {
        /* ignore */
      }
      throw new Error(`Google Calendar API: ${detail}`);
    }

    const body = (await r.json()) as {
      items?: GoogleCalendarEvent[];
      nextPageToken?: string;
    };
    if (Array.isArray(body.items)) {
      all.push(...body.items);
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }

  return all;
}

export async function syncCalendar(
  cfg: AppConfig,
  opts: { full?: boolean } = {}
): Promise<CalendarDiskCache> {
  if (inflightSync !== null) return inflightSync;

  inflightSync = (async () => {
    const calendarId = cfg.calendar.calendarId || "primary";
    const cache = await loadCache(calendarId);
    const auth = await loadStoredAuth();
    if (!auth) return cache;

    const historyDays = Math.max(7, Math.min(365, Math.round(cfg.calendar.historyDays || 180)));
    const historyFromMs = startOfLocalDayDaysAgo(historyDays);
    const toMs = endOfTodayLocal();

    const needsFull =
      opts.full === true ||
      cache.calendarId !== calendarId ||
      cache.historyFromMs === 0 ||
      cache.historyFromMs > historyFromMs + 86_400_000;

    const fetchFromMs = needsFull ? historyFromMs : startOfLocalDayDaysAgo(RECENT_SYNC_DAYS);

    try {
      const accessToken = await getValidAccessToken(cfg);
      const rawEvents = await fetchEventsRange(accessToken, calendarId, fetchFromMs, toMs);

      const nextEvents: Record<string, CachedMeetEvent> = needsFull ? {} : { ...cache.events };

      // Drop cached events overlapping the refreshed range (and anything older than history window)
      // so cancelled, declined, or rescheduled meetings disappear cleanly.
      for (const [id, ev] of Object.entries(nextEvents)) {
        if (ev.endMs < historyFromMs || ev.endMs > fetchFromMs) {
          delete nextEvents[id];
        }
      }

      for (const raw of rawEvents) {
        const accepted = filterAcceptedMeetEvent(raw);
        if (accepted) {
          nextEvents[accepted.id] = accepted;
        }
      }

      const updated: CalendarDiskCache = {
        version: CACHE_VERSION,
        calendarId,
        accountEmail: auth.accountEmail || cache.accountEmail,
        historyFromMs: needsFull ? historyFromMs : Math.min(cache.historyFromMs || historyFromMs, historyFromMs),
        lastSyncAt: new Date().toISOString(),
        lastError: "",
        events: nextEvents,
      };
      await saveCache(updated);
      return updated;
    } catch (e) {
      const msg = (e as Error).message;
      const failed: CalendarDiskCache = {
        ...cache,
        lastError: msg,
      };
      await saveCache(failed).catch(() => {});
      throw e;
    }
  })();

  try {
    return await inflightSync;
  } finally {
    inflightSync = null;
  }
}

export async function maybeRefreshCalendarInBackground(cfg: AppConfig): Promise<void> {
  const auth = await loadStoredAuth();
  if (!auth) return;
  const { clientId } = resolveClientCreds(cfg.calendar);
  if (!clientId) return;
  if (inflightSync !== null) return;

  const cache = await loadCache(cfg.calendar.calendarId || "primary");
  const ttlMs = Math.max(1, cfg.calendar.autoSyncMinutes || 10) * 60_000;
  const lastMs = cache.lastSyncAt ? Date.parse(cache.lastSyncAt) : 0;
  if (!Number.isFinite(lastMs) || Date.now() - lastMs >= ttlMs) {
    void syncCalendar(cfg).catch(() => {});
  }
}

export function warmCalendarCache(cfg: AppConfig): void {
  void maybeRefreshCalendarInBackground(cfg).catch(() => {});
}

export async function getCalendarTimeData(cfg: AppConfig): Promise<{
  events: CachedMeetEvent[];
  summary: CalendarTimeSummary;
}> {
  const { clientId } = resolveClientCreds(cfg.calendar);
  const auth = await loadStoredAuth();
  const cache = await loadCache(cfg.calendar.calendarId || "primary");
  const connected = auth !== null && clientId !== "";

  if (connected) {
    void maybeRefreshCalendarInBackground(cfg).catch(() => {});
  }

  const events = connected ? Object.values(cache.events) : [];
  return {
    events,
    summary: {
      configured: clientId !== "",
      connected,
      accountEmail: auth?.accountEmail || cache.accountEmail || "",
      eventCount: events.length,
      lastSyncAt: cache.lastSyncAt || null,
      syncing: inflightSync !== null,
      error: connected ? cache.lastError : "",
    },
  };
}

export async function getCalendarStatus(cfg: AppConfig, port: number): Promise<CalendarStatus> {
  const { clientId, clientSecret } = resolveClientCreds(cfg.calendar);
  const auth = await loadStoredAuth();
  const cache = await loadCache(cfg.calendar.calendarId || "primary");
  const connected = auth !== null && clientId !== "";
  return {
    configured: clientId !== "",
    connected,
    clientId,
    hasClientSecret: clientSecret !== "",
    calendarId: cfg.calendar.calendarId || "primary",
    defaultProject: cfg.calendar.defaultProject || "Reuniones",
    historyDays: cfg.calendar.historyDays || 180,
    autoSyncMinutes: cfg.calendar.autoSyncMinutes || 10,
    redirectUri: redirectUriFor(port),
    accountEmail: auth?.accountEmail || cache.accountEmail || "",
    connectedAt: auth?.connectedAt || "",
    lastSyncAt: cache.lastSyncAt || null,
    eventCount: connected ? Object.keys(cache.events).length : 0,
    syncing: inflightSync !== null,
    error: connected ? cache.lastError : "",
  };
}
