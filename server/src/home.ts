import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_DIR } from "./config.js";

export interface HomeLight {
  id: string;
  name: string;
  room: string | null;
  entryId: string | null;
  issue: string | null;
  on: boolean;
  available: boolean;
  dim: boolean;
  temp: boolean;
  color: boolean;
  bri: number | null;
  k: number | null;
  minK: number;
  maxK: number;
  hue: number | null;
  sat: number | null;
}

export interface HomeScene {
  id: string;
  name: string;
  lights: string[];
}

export interface HomePresetLight {
  id: string;
  on: boolean;
  bri?: number;
  k?: number;
  hue?: number;
  sat?: number;
  effect?: string;
  speed?: number;
}

export interface HomePreset {
  id: string;
  name: string;
  lights: HomePresetLight[];
}

export interface HomeIssue {
  id: string;
  entryId: string | null;
  domain: string | null;
  name: string;
  kind: string;
  tone: "warn" | "bad";
  title: string;
  detail: string;
  lights: string[];
  url: string | null;
}

export interface HomeSleepAuto {
  enabled: boolean;
  available: boolean;
  host: string;
  mode: "suspend";
}

export interface HomeStatePayload {
  lights: HomeLight[];
  scenes: HomeScene[];
  presets: HomePreset[];
  issues: HomeIssue[];
  sleepAuto: HomeSleepAuto;
}

export interface HomeSettings {
  sleepLights: boolean;
}

export interface LightActionPayload {
  on?: boolean;
  bri?: number;
  k?: number;
  hue?: number;
  sat?: number;
}

export class HomeActionError extends Error {
  status: number;
  issue?: HomeIssue;
  constructor(message: string, status = 502, issue?: HomeIssue) {
    super(message);
    this.name = "HomeActionError";
    this.status = status;
    this.issue = issue;
  }
}

interface HaConfig {
  url: URL;
  publicOrigin: string;
  token: string;
}

interface HaStateRaw {
  entity_id: string;
  state: string;
  attributes: {
    friendly_name?: string;
    supported_color_modes?: string[];
    brightness?: number | null;
    color_temp_kelvin?: number | null;
    min_color_temp_kelvin?: number;
    max_color_temp_kelvin?: number;
    color_mode?: string;
    hs_color?: [number, number];
    entity_id?: string[];
  };
}

interface HaConfigEntry {
  entry_id: string;
  domain: string;
  state: string;
  reason?: string | null;
  disabled_by?: string | null;
}

interface IntegrationInfo {
  entryId: string;
  domain: string;
  name: string;
  lights: string[];
}

interface SleepSnapshot {
  reason: string;
  savedAt: string;
  lights: HomePresetLight[];
}

const LIGHT_META_TEMPLATE =
  `{% set ids = states.light | map(attribute="entity_id") | list %}` +
  `{{ {"ids": ids, "areas": ids | map("area_name") | list, "entries": ids | map("config_entry_id") | list} | tojson }}`;
const COLOR_MODES = ["hs", "xy", "rgb", "rgbw", "rgbww"];
const DOMAIN_NAMES: Record<string, string> = {
  tuya: "Tuya",
  tuya_local: "Tuya Local",
  xiaomi_home: "Xiaomi Home",
  xiaomi_miot: "Xiaomi Miot",
  yeelight: "Yeelight",
  hue: "Philips Hue",
  lifx: "LIFX",
  wiz: "WiZ",
  kasa: "TP-Link Kasa",
  esphome: "ESPHome",
  mqtt: "MQTT",
  zigbee2mqtt: "Zigbee2MQTT",
  zha: "ZHA",
};
const AUTH_ERR = /re-?auth|auth(?:entication)? failed|token|login|credential|sign invalid|expired|unauthorized/i;
const REJECT_ERR = /rejected the command|sign invalid|re-?auth|unauthorized|401/i;
const TIMEOUT_ERR = /failed to send|timed? ?out|timeout|aborted|network|unreachable|connection/i;
const TRANSIENT_HA_ERR = /failed to send the command to the tuya cloud|signature is invalid|sign invalid|timed? ?out|timeout|connection reset/i;

const LIGHT_ID_RE = /^(?:light\.\w+|ble\.light|hid\.(?:keyboard|mouse))$/;
const HA_LIGHT_ID_RE = /^light\.\w+$/;
const HA_SCENE_ID_RE = /^scene\.\w+$/;
const HID_EFFECT_IDS: Record<string, Set<string>> = {
  "hid.keyboard": new Set([
    "static", "breathing", "spectrum", "wave", "wheel", "cascade", "vortex",
    "reactive", "ripple", "line", "starlight", "blooming", "hurricane", "visor",
  ]),
  "hid.mouse": new Set([
    "static", "breathing", "breathing_rainbow", "rainbow", "wave", "flash",
  ]),
};
const HID_SPEED_MAX: Record<string, number> = {
  "hid.keyboard": 6,
  "hid.mouse": 8,
};

const PRESETS_FILE = () => path.join(CONFIG_DIR, "home-presets.json");
const SETTINGS_FILE = () => path.join(CONFIG_DIR, "home-settings.json");
const SLEEP_STATE_FILE = () => path.join(CONFIG_DIR, "home-sleep-state.json");

export function getHaConfig(): HaConfig | null {
  const rawUrl = (process.env.HA_URL ?? "").trim();
  const token = (process.env.HA_TOKEN ?? "").trim();
  if (!rawUrl || !token) return null;
  try {
    const url = new URL(rawUrl);
    const pubRaw = (process.env.HA_PUBLIC_URL ?? "").trim();
    let publicOrigin = url.origin;
    if (pubRaw) {
      try {
        publicOrigin = new URL(pubRaw).origin;
      } catch {
        // Ignore invalid HA_PUBLIC_URL and fall back to HA_URL origin.
      }
    }
    return { url, publicOrigin, token };
  } catch {
    return null;
  }
}

export function isHomeConfigured(): boolean {
  return getHaConfig() !== null;
}

export function clampInt(v: unknown, lo: number, hi: number): number | undefined {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(hi, Math.max(lo, Math.round(v)))
    : undefined;
}

const domainLabel = (d: string): string =>
  DOMAIN_NAMES[d] ?? d.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

function haIntegrationUrl(cfg: HaConfig | null, domain: string | null): string | null {
  if (!cfg) return null;
  return `${cfg.publicOrigin}/config/integrations${domain ? `/integration/${encodeURIComponent(domain)}` : ""}`;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2));
  await fs.rename(tmp, file);
}

async function haRequest(
  pathname: string,
  body: Record<string, unknown> | null = null,
  timeoutMs = 8000,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const cfg = getHaConfig();
  if (!cfg) throw new HomeActionError("Home Assistant no configurado", 503);
  const res = await fetchImpl(new URL(pathname, cfg.url), {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let msg = "";
    try {
      const parsed = JSON.parse(text) as { message?: string };
      msg = parsed.message ?? "";
    } catch {
      msg = text.trim();
    }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res;
}

// Kept in memory from the last /api/home poll so command errors and reloads map a light to its HA integration.
let lightIntegrations = new Map<string, IntegrationInfo>();
let lightEntries = new Map<string, string>();

function describeEntryIssue(e: HaConfigEntry, lights: string[], cfg: HaConfig | null): HomeIssue {
  const name = domainLabel(e.domain);
  const reason = e.reason ?? "";
  const url = haIntegrationUrl(cfg, e.domain);
  if (AUTH_ERR.test(reason)) {
    const detail =
      e.domain === "tuya"
        ? "La sesión venció en Home Assistant. Abrilo y volvé a iniciar sesión en Tuya (escaneando el QR desde Smart Life) para recuperar el control."
        : `La sesión de ${name} venció en Home Assistant. Abrilo y volvé a iniciar sesión para recuperar el control.`;
    return {
      id: e.entry_id,
      entryId: e.entry_id,
      domain: e.domain,
      name,
      kind: "auth",
      tone: "bad",
      title: `${name} necesita volver a iniciar sesión`,
      detail,
      lights,
      url,
    };
  }
  if (e.state === "setup_retry") {
    return {
      id: e.entry_id,
      entryId: e.entry_id,
      domain: e.domain,
      name,
      kind: "retry",
      tone: "warn",
      title: `Sin conexión con ${name}`,
      detail: `Home Assistant está reintentando conectar con ${name}${reason ? ` (${reason})` : ""}.`,
      lights,
      url,
    };
  }
  return {
    id: e.entry_id,
    entryId: e.entry_id,
    domain: e.domain,
    name,
    kind: "setup",
    tone: "bad",
    title: `Falló la integración de ${name}`,
    detail: `Home Assistant no pudo iniciar ${name}${reason ? ` (${reason})` : ""}. Probá recargarla o revisala en Home Assistant.`,
    lights,
    url,
  };
}

function describeActionError(e: unknown, lightId?: string): HomeIssue {
  const err = e instanceof Error ? e : new Error(String(e ?? "Error desconocido"));
  const msg = err.message || "Error desconocido";
  const cfg = getHaConfig();
  const info =
    (lightId && lightIntegrations.get(lightId)) ||
    (/tuya/i.test(msg)
      ? [...lightIntegrations.values()].find((v) => v.domain === "tuya") ?? {
          domain: "tuya",
          name: "Tuya",
          entryId: "",
          lights: [],
        }
      : null);
  const name = info?.name ?? "Home Assistant";
  const entryId = info?.entryId || null;
  const domain = info?.domain ?? null;
  const lights = info?.lights ?? [];
  const url = haIntegrationUrl(cfg, domain);

  if (REJECT_ERR.test(msg)) {
    return {
      id: entryId ?? `err-${domain ?? "ha"}`,
      entryId,
      domain,
      name,
      kind: "rejected",
      tone: "bad",
      title: `${name} rechazó el comando`,
      detail: `Suele pasar cuando vence la sesión de ${name} en Home Assistant. Probá recargar la integración; si venció, Home Assistant te va a pedir volver a iniciar sesión.`,
      lights,
      url,
    };
  }
  if (err.name === "TimeoutError" || TIMEOUT_ERR.test(msg)) {
    return {
      id: entryId ?? `err-${domain ?? "ha"}`,
      entryId,
      domain,
      name,
      kind: "timeout",
      tone: "warn",
      title: `${name} no respondió a tiempo`,
      detail: `El servicio de ${name} tardó demasiado en responder. Probá de nuevo en unos segundos o recargá la integración.`,
      lights,
      url,
    };
  }
  return {
    id: entryId ?? `err-${domain ?? "ha"}`,
    entryId,
    domain,
    name,
    kind: "error",
    tone: "bad",
    title: `${name} no pudo aplicar el cambio`,
    detail: msg,
    lights,
    url,
  };
}

export function toLight(
  s: HaStateRaw,
  room: string | null,
  entryId: string | null,
  issueKind: string | null
): HomeLight {
  const a = s.attributes ?? {};
  const modes = a.supported_color_modes ?? [];
  const color = modes.some((m) => COLOR_MODES.includes(m));
  const inColorMode = Boolean(a.color_mode && COLOR_MODES.includes(a.color_mode));
  return {
    id: s.entity_id,
    name: a.friendly_name ?? s.entity_id,
    room,
    entryId,
    issue: issueKind,
    on: s.state === "on",
    available: s.state !== "unavailable",
    dim: modes.some((m) => m !== "onoff"),
    temp: color || modes.includes("color_temp"),
    color,
    bri: a.brightness == null ? null : Math.max(1, Math.round(a.brightness / 2.55)),
    k: a.color_temp_kelvin == null ? null : Math.round(a.color_temp_kelvin),
    minK: Math.round(a.min_color_temp_kelvin ?? 2000),
    maxK: Math.round(a.max_color_temp_kelvin ?? 6500),
    hue: inColorMode && a.hs_color?.[0] != null ? Math.round(a.hs_color[0]) : null,
    sat: inColorMode && a.hs_color?.[1] != null ? Math.round(a.hs_color[1]) : null,
  };
}

export function buildLightCall(
  lightId: string,
  b: LightActionPayload
): [string, Record<string, unknown>] {
  if (b.on === false) return ["light/turn_off", { entity_id: lightId }];
  const hue = clampInt(b.hue, 0, 360);
  const data: Record<string, unknown> = { entity_id: lightId };
  const bri = clampInt(b.bri, 1, 100);
  if (bri !== undefined) data.brightness_pct = bri;
  const k = clampInt(b.k, 1000, 10000);
  if (hue != null) {
    data.hs_color = [hue, clampInt(b.sat, 0, 100) ?? 100];
  } else if (k !== undefined) {
    data.color_temp_kelvin = k;
  }
  return ["light/turn_on", data];
}

export async function fetchHaHome(
  timeoutMs = 8000,
  fetchImpl: typeof fetch = fetch
): Promise<{ lights: HomeLight[]; scenes: HomeScene[]; issues: HomeIssue[] }> {
  const cfg = getHaConfig();
  if (!cfg) return { lights: [], scenes: [], issues: [] };
  const [states, meta, entries] = await Promise.all([
    haRequest("/api/states", null, timeoutMs, fetchImpl).then((r) => r.json() as Promise<HaStateRaw[]>),
    haRequest("/api/template", { template: LIGHT_META_TEMPLATE }, timeoutMs, fetchImpl)
      .then((r) => r.json() as Promise<{ ids?: string[]; areas?: (string | null)[]; entries?: (string | null)[] }>)
      .catch(() => ({ ids: [], areas: [], entries: [] })),
    haRequest("/api/config/config_entries/entry", null, timeoutMs, fetchImpl)
      .then((r) => r.json() as Promise<HaConfigEntry[]>)
      .catch(() => [] as HaConfigEntry[]),
  ]);

  const rooms = new Map((meta.ids ?? []).map((id, i) => [id, meta.areas?.[i] ?? null]));
  const entryOf = new Map((meta.ids ?? []).map((id, i) => [id, meta.entries?.[i] ?? null]));
  const entryById = new Map(entries.map((e) => [e.entry_id, e]));
  const rawLights = states.filter((s) => s.entity_id.startsWith("light."));
  const lightsByEntry = new Map<string, string[]>();
  const unavailableByEntry = new Map<string, string[]>();
  for (const s of rawLights) {
    const eid = entryOf.get(s.entity_id);
    if (!eid) continue;
    const label = s.attributes?.friendly_name ?? s.entity_id;
    const list = lightsByEntry.get(eid) ?? [];
    list.push(label);
    lightsByEntry.set(eid, list);
    if (s.state === "unavailable") {
      const ulist = unavailableByEntry.get(eid) ?? [];
      ulist.push(label);
      unavailableByEntry.set(eid, ulist);
    }
  }

  const issues: HomeIssue[] = [];
  const issueByEntry = new Map<string, string>();
  const nextIntegrations = new Map<string, IntegrationInfo>();
  const nextEntries = new Map<string, string>();
  for (const [eid, names] of lightsByEntry) {
    const entry = entryById.get(eid);
    if (!entry) continue;
    nextEntries.set(eid, entry.domain);
    const info: IntegrationInfo = {
      entryId: eid,
      domain: entry.domain,
      name: domainLabel(entry.domain),
      lights: names,
    };
    for (const s of rawLights) {
      if (entryOf.get(s.entity_id) === eid) nextIntegrations.set(s.entity_id, info);
    }
    if (!entry.disabled_by && entry.state !== "loaded") {
      const issue = describeEntryIssue(entry, names, cfg);
      issues.push(issue);
      issueByEntry.set(eid, issue.kind);
    } else if (!entry.disabled_by && unavailableByEntry.has(eid)) {
      const unavail = unavailableByEntry.get(eid)!;
      issues.push({
        id: eid,
        entryId: eid,
        domain: entry.domain,
        name: info.name,
        kind: "retry",
        tone: "warn",
        title: `${info.name}: luz no disponible`,
        detail: `Si ${unavail.length === 1 ? "la luz está encendida" : "las luces están encendidas"} físicamente, probá recargar ${info.name}.`,
        lights: unavail,
        url: haIntegrationUrl(cfg, entry.domain),
      });
      issueByEntry.set(eid, "retry");
    }
  }
  lightIntegrations = nextIntegrations;
  lightEntries = nextEntries;

  const lights = rawLights
    .map((s) => {
      const eid = entryOf.get(s.entity_id) ?? null;
      return toLight(s, rooms.get(s.entity_id) ?? null, eid, eid ? issueByEntry.get(eid) ?? null : null);
    })
    .sort((a, b) => (a.room ?? "\uffff").localeCompare(b.room ?? "\uffff") || a.name.localeCompare(b.name));

  const scenes = states
    .filter((s) => s.entity_id.startsWith("scene."))
    .map((s) => ({
      id: s.entity_id,
      name: s.attributes?.friendly_name ?? s.entity_id,
      lights: (s.attributes?.entity_id ?? []).filter((e) => e.startsWith("light.")),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { lights, scenes, issues };
}

// --- Presets ---

let cachedPresets: HomePreset[] | null = null;

export async function loadPresets(): Promise<HomePreset[]> {
  if (cachedPresets) return cachedPresets;
  try {
    const raw = await fs.readFile(PRESETS_FILE(), "utf8");
    const parsed = JSON.parse(raw);
    cachedPresets = Array.isArray(parsed) ? (parsed as HomePreset[]) : [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      cachedPresets = [];
    } else {
      throw e;
    }
  }
  return cachedPresets;
}

async function savePresets(next: HomePreset[]): Promise<void> {
  await writeJsonAtomic(PRESETS_FILE(), next);
  cachedPresets = next;
}

export function sanitizePreset(id: string, body: Record<string, unknown>): HomePreset | null {
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (!name || !Array.isArray(body.lights)) return null;
  const dedup = new Map<string, HomePresetLight>();
  for (const raw of body.lights) {
    if (!raw || typeof raw !== "object") continue;
    const l = raw as Record<string, unknown>;
    const lightId = typeof l.id === "string" ? l.id : "";
    if (!LIGHT_ID_RE.test(lightId)) continue;
    if (dedup.size >= 50 && !dedup.has(lightId)) break;
    if (l.on === false) {
      dedup.set(lightId, { id: lightId, on: false });
      continue;
    }
    const hue = clampInt(l.hue, 0, 360);
    const k = hue == null ? clampInt(l.k, 1000, 10000) : undefined;
    const bri = clampInt(l.bri, 1, 100);
    const sat = clampInt(l.sat, 0, 100);
    const validEffects = HID_EFFECT_IDS[lightId];
    const effect =
      validEffects && typeof l.effect === "string" && validEffects.has(l.effect)
        ? l.effect
        : undefined;
    const speedMax = HID_SPEED_MAX[lightId];
    const speed = speedMax ? clampInt(l.speed, 1, speedMax) : undefined;
    const entry: HomePresetLight = { id: lightId, on: true };
    if (bri !== undefined) entry.bri = bri;
    if (k !== undefined) entry.k = k;
    if (hue !== undefined) entry.hue = hue;
    if (sat !== undefined) entry.sat = sat;
    if (effect !== undefined) entry.effect = effect;
    if (speed !== undefined) entry.speed = speed;
    dedup.set(lightId, entry);
  }
  const lights = [...dedup.values()];
  return lights.length ? { id, name, lights } : null;
}

export async function createPreset(body: Record<string, unknown>): Promise<HomePreset> {
  const list = await loadPresets();
  const preset = sanitizePreset(`p-${crypto.randomUUID().slice(0, 8)}`, body);
  if (!preset) throw new HomeActionError("Preset inválido", 400);
  await savePresets([...list, preset]);
  return preset;
}

export async function updatePreset(id: string, body: Record<string, unknown>): Promise<HomePreset> {
  const list = await loadPresets();
  const idx = list.findIndex((p) => p.id === id);
  if (idx < 0) throw new HomeActionError("Preset no encontrado", 404);
  const preset = sanitizePreset(id, body);
  if (!preset) throw new HomeActionError("Preset inválido", 400);
  const next = list.slice();
  next[idx] = preset;
  await savePresets(next);
  return preset;
}

export async function deletePreset(id: string): Promise<void> {
  const list = await loadPresets();
  const idx = list.findIndex((p) => p.id === id);
  if (idx < 0) throw new HomeActionError("Preset no encontrado", 404);
  await savePresets(list.filter((_, i) => i !== idx));
}

export async function callHaServiceWithRetry(
  service: string,
  data: Record<string, unknown>,
  timeoutMs = 8000,
  retries = 1,
  fetchImpl: typeof fetch = fetch,
  retryDelayMs = 500
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await haRequest(`/api/services/${service}`, data, timeoutMs, fetchImpl);
      return;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt < retries && TRANSIENT_HA_ERR.test(msg)) {
        await abortableSleep(retryDelayMs * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

/**
 * Runs light service calls grouped by HA config entry: different integrations run in parallel,
 * while lights sharing an integration (e.g. Tuya cloud) run sequentially to avoid concurrent
 * token-refresh / signature-invalid races in tuya-device-sharing-sdk.
 */
async function runLightCallsByIntegration(
  calls: { lightId: string; service: string; data: Record<string, unknown> }[],
  timeoutMs = 8000,
  retries = 1,
  fetchImpl: typeof fetch = fetch
): Promise<{ lightId: string; error: unknown }[]> {
  if (!calls.length) return [];
  if (!lightIntegrations.size && calls.length > 1) {
    await fetchHaHome(Math.min(timeoutMs, 4000), fetchImpl).catch(() => {});
  }
  const groups = new Map<string, typeof calls>();
  for (const c of calls) {
    const key = lightIntegrations.get(c.lightId)?.entryId ?? "__unknown__";
    const list = groups.get(key) ?? [];
    list.push(c);
    groups.set(key, list);
  }
  const failures: { lightId: string; error: unknown }[] = [];
  await Promise.all(
    [...groups.values()].map(async (group) => {
      for (const c of group) {
        try {
          await callHaServiceWithRetry(c.service, c.data, timeoutMs, retries, fetchImpl);
        } catch (error) {
          failures.push({ lightId: c.lightId, error });
        }
      }
    })
  );
  return failures;
}

export async function applyPreset(
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<HomePreset> {
  const list = await loadPresets();
  const preset = list.find((p) => p.id === id);
  if (!preset) throw new HomeActionError("Preset no encontrado", 404);
  const haLights = preset.lights.filter((l) => HA_LIGHT_ID_RE.test(l.id));
  const calls = haLights.map((l) => {
    const [service, data] = buildLightCall(l.id, l);
    return { lightId: l.id, service, data };
  });
  const failures = await runLightCallsByIntegration(calls, 8000, 1, fetchImpl);
  if (failures.length > 0) {
    const first = failures[0];
    throw new HomeActionError(
      first.error instanceof Error ? first.error.message : String(first.error),
      502,
      describeActionError(first.error, first.lightId)
    );
  }
  return preset;
}

// --- Settings & Sleep Snapshot ---

let cachedSettings: HomeSettings | null = null;
let cachedSleepSnapshot: SleepSnapshot | null | undefined;

export async function loadHomeSettings(): Promise<HomeSettings> {
  if (cachedSettings) return cachedSettings;
  try {
    const raw = await fs.readFile(SETTINGS_FILE(), "utf8");
    const parsed = JSON.parse(raw) as { sleepLights?: unknown };
    cachedSettings = { sleepLights: Boolean(parsed?.sleepLights) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      cachedSettings = { sleepLights: false };
    } else {
      throw e;
    }
  }
  return cachedSettings;
}

export async function updateHomeSettings(next: HomeSettings): Promise<HomeSettings> {
  cachedSettings = { sleepLights: Boolean(next.sleepLights) };
  await writeJsonAtomic(SETTINGS_FILE(), cachedSettings);
  if (!cachedSettings.sleepLights) {
    if (restoreController) {
      restoreController.abort();
      restoreController = null;
    }
    await clearSleepSnapshot();
  }
  return cachedSettings;
}

async function loadSleepSnapshot(): Promise<SleepSnapshot | null> {
  if (cachedSleepSnapshot !== undefined) return cachedSleepSnapshot;
  try {
    const raw = await fs.readFile(SLEEP_STATE_FILE(), "utf8");
    cachedSleepSnapshot = JSON.parse(raw) as SleepSnapshot;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      cachedSleepSnapshot = null;
    } else {
      throw e;
    }
  }
  return cachedSleepSnapshot;
}

async function saveSleepSnapshot(snap: SleepSnapshot): Promise<void> {
  cachedSleepSnapshot = snap;
  await writeJsonAtomic(SLEEP_STATE_FILE(), snap);
}

async function clearSleepSnapshot(): Promise<void> {
  cachedSleepSnapshot = null;
  await fs.unlink(SLEEP_STATE_FILE()).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
}

// --- Public Actions ---

export async function getHomeState(
  timeoutMs = 8000,
  fetchImpl: typeof fetch = fetch
): Promise<HomeStatePayload> {
  if (!isHomeConfigured()) {
    throw new HomeActionError("No lights configured", 503);
  }
  try {
    const [{ lights, scenes, issues }, presets, settings] = await Promise.all([
      fetchHaHome(timeoutMs, fetchImpl),
      loadPresets(),
      loadHomeSettings(),
    ]);
    return {
      lights,
      scenes,
      presets,
      issues,
      sleepAuto: {
        enabled: settings.sleepLights,
        available: isHomePowerWatcherActive(),
        host: os.hostname(),
        mode: "suspend",
      },
    };
  } catch (e) {
    if (e instanceof HomeActionError) throw e;
    throw new HomeActionError(`Home Assistant ${e instanceof Error ? e.message : String(e)}`, 502);
  }
}

export async function applyLightAction(
  lightId: string,
  body: LightActionPayload,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!isHomeConfigured()) throw new HomeActionError("Not configured", 503);
  if (!HA_LIGHT_ID_RE.test(lightId)) throw new HomeActionError("Invalid light id", 400);
  const [service, data] = buildLightCall(lightId, body);
  try {
    await callHaServiceWithRetry(service, data, 8000, 1, fetchImpl);
  } catch (e) {
    throw new HomeActionError(
      e instanceof Error ? e.message : String(e),
      502,
      describeActionError(e, lightId)
    );
  }
}

export async function activateScene(
  sceneId: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!isHomeConfigured()) throw new HomeActionError("Not configured", 503);
  if (!HA_SCENE_ID_RE.test(sceneId)) throw new HomeActionError("Invalid scene id", 400);
  try {
    await callHaServiceWithRetry("scene/turn_on", { entity_id: sceneId }, 8000, 1, fetchImpl);
  } catch (e) {
    throw new HomeActionError(
      e instanceof Error ? e.message : String(e),
      502,
      describeActionError(e)
    );
  }
}

export async function turnAllLightsOff(
  timeoutMs = 8000,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!isHomeConfigured()) throw new HomeActionError("Not configured", 503);
  let litIds: string[] | null = null;
  try {
    const { lights } = await fetchHaHome(Math.min(timeoutMs, 4000), fetchImpl);
    litIds = lights.filter((l) => l.on && l.available).map((l) => l.id);
  } catch {
    litIds = null;
  }
  if (litIds !== null) {
    if (litIds.length === 0) return;
    const calls = litIds.map((lightId) => ({
      lightId,
      service: "light/turn_off",
      data: { entity_id: lightId },
    }));
    const failures = await runLightCallsByIntegration(calls, timeoutMs, 1, fetchImpl);
    if (failures.length > 0) {
      const first = failures[0];
      throw new HomeActionError(
        first.error instanceof Error ? first.error.message : String(first.error),
        502,
        describeActionError(first.error, first.lightId)
      );
    }
    return;
  }
  try {
    await callHaServiceWithRetry("light/turn_off", { entity_id: "all" }, timeoutMs, 1, fetchImpl);
  } catch (e) {
    throw new HomeActionError(
      e instanceof Error ? e.message : String(e),
      502,
      describeActionError(e)
    );
  }
}

export async function reloadHomeIntegration(
  entryId: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!isHomeConfigured()) throw new HomeActionError("Not configured", 503);
  if (!lightEntries.size) await fetchHaHome(8000, fetchImpl);
  if (!lightEntries.has(entryId)) throw new HomeActionError("Integración no encontrada", 404);
  try {
    await haRequest(
      "/api/services/homeassistant/reload_config_entry",
      { entry_id: entryId },
      12_000,
      fetchImpl
    );
  } catch (e) {
    throw new HomeActionError(e instanceof Error ? e.message : String(e), 502);
  }
}

// --- Linux systemd-logind Suspend Watcher ---

let monitorProc: ChildProcess | null = null;
let inhibitProc: ChildProcess | null = null;
let watcherStopping = false;
let watcherActive = false;
let powerQueue: Promise<void> = Promise.resolve();
let restoreController: AbortController | null = null;

const enqueuePower = (fn: () => Promise<void>): Promise<void> => {
  powerQueue = powerQueue.then(fn, fn);
  return powerQueue;
};

export function isHomePowerWatcherActive(): boolean {
  return watcherActive && monitorProc !== null;
}

export function parsePrepareForSleepLine(line: string): boolean | null {
  const m = line.match(/PrepareForSleep\s*\(\s*(true|false)\s*,?\s*\)/i);
  if (!m) return null;
  return m[1].toLowerCase() === "true";
}

function toLightSnapshot(l: HomeLight): HomePresetLight {
  const snap: HomePresetLight = { id: l.id, on: true };
  if (l.dim && l.bri != null) snap.bri = l.bri;
  if (l.hue != null) {
    snap.hue = l.hue;
    snap.sat = l.sat ?? 100;
  } else if (l.k != null) {
    snap.k = l.k;
  }
  return snap;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function acquireSleepInhibitor(): void {
  if (watcherStopping || inhibitProc) return;
  const child = spawn(
    "systemd-inhibit",
    [
      "--what=sleep",
      "--mode=delay",
      "--who=Agent Board Lights",
      "--why=Apagar luces antes de suspender",
      "sleep",
      "infinity",
    ],
    { stdio: "ignore" }
  );
  inhibitProc = child;
  child.on("error", (e) => {
    if (inhibitProc === child) inhibitProc = null;
    console.error(`[home-power] systemd-inhibit failed: ${e.message}`);
  });
  child.on("exit", () => {
    if (inhibitProc === child) inhibitProc = null;
  });
}

function releaseSleepInhibitor(): void {
  const proc = inhibitProc;
  inhibitProc = null;
  if (proc && !proc.killed) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function isNetworkManagerSleeping(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "busctl",
      [
        "get-property",
        "org.freedesktop.NetworkManager",
        "/org/freedesktop/NetworkManager",
        "org.freedesktop.NetworkManager",
        "State",
      ],
      { timeout: 600 },
      (err, stdout) => {
        if (err) return resolve(false);
        // NMState: 10 = ASLEEP, 20 = DISCONNECTED
        const m = String(stdout ?? "").match(/\bu\s+(\d+)/);
        const state = m ? Number(m[1]) : 70;
        resolve(state <= 20);
      }
    );
  });
}

async function waitForNetworkReady(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return;
    try {
      await Promise.race([
        dns.lookup("cloudflare.com"),
        abortableSleep(1500, signal).then(() => {
          throw new Error("dns timeout");
        }),
      ]);
      // DNS + default route are up; give cloud integrations (e.g. Tuya) a moment to settle.
      await abortableSleep(1200, signal);
      return;
    } catch {
      await abortableSleep(600, signal);
    }
  }
}

/**
 * Called BEFORE `systemctl suspend` when suspending via `/api/node/power`, while Wi-Fi is still
 * fully connected (NetworkManager tears down Wi-Fi within milliseconds of `PrepareForSleep`).
 */
export async function prepareHomeForSuspend(): Promise<void> {
  if (!isHomeConfigured()) return;
  if (restoreController) {
    restoreController.abort();
    restoreController = null;
  }
  await enqueuePower(async () => {
    const cfg = await loadHomeSettings();
    if (!cfg.sleepLights) return;
    const existing = await loadSleepSnapshot();
    if (existing) return;
    const haRes = await fetchHaHome(4000).catch((e: Error) => {
      console.error(`[home-power] pre-suspend snapshot failed: ${e.message}`);
      return { lights: [] as HomeLight[] };
    });
    const lit = haRes.lights.filter((l) => l.on && l.available).map(toLightSnapshot);
    await saveSleepSnapshot({
      reason: "pre-suspend",
      savedAt: new Date().toISOString(),
      lights: lit,
    });
    if (lit.length > 0) {
      await turnAllLightsOff(6000).catch((e: Error) =>
        console.error(`[home-power] pre-suspend ha off failed: ${e.message}`)
      );
    }
    console.log(`[home-power] pre-suspend: saved ${lit.length} lit light(s) and turned all off`);
  });
}

async function handleSystemSuspend(interruptedRestore: boolean): Promise<void> {
  try {
    const cfg = await loadHomeSettings();
    if (!cfg.sleepLights) return;
    const existing = await loadSleepSnapshot();
    if (existing) {
      if (interruptedRestore) {
        const nmDown = await isNetworkManagerSleeping();
        if (!nmDown) {
          await turnAllLightsOff(2800).catch((e: Error) =>
            console.error(`[home-power] ha off failed: ${e.message}`)
          );
        }
      }
      return;
    }
    // If suspend came from outside /api/node/power, NetworkManager often drops Wi-Fi immediately on
    // PrepareForSleep. Don't send a doomed light.turn_off to HA while offline — it would stay queued
    // inside HA and turn the lights off AFTER the server wakes up!
    if (await isNetworkManagerSleeping()) {
      console.warn(
        "[home-power] suspend: NetworkManager ya desconectó la red; se omite turn_off para evitar que se ejecute al despertar"
      );
      return;
    }
    const haRes = await fetchHaHome(2000).catch((e: Error) => {
      console.error(`[home-power] ha snapshot failed: ${e.message}`);
      return { lights: [] as HomeLight[] };
    });
    const lit = haRes.lights.filter((l) => l.on && l.available).map(toLightSnapshot);
    await saveSleepSnapshot({
      reason: "suspend",
      savedAt: new Date().toISOString(),
      lights: lit,
    });
    if (lit.length > 0) {
      await turnAllLightsOff(2500).catch((e: Error) =>
        console.error(`[home-power] ha off failed: ${e.message}`)
      );
    }
    console.log(`[home-power] suspend: saved ${lit.length} lit light(s) and turned all off`);
  } finally {
    // Always release the delay inhibitor promptly so systemd proceeds with suspend.
    releaseSleepInhibitor();
  }
}

async function handleSystemResume(reason: string): Promise<void> {
  acquireSleepInhibitor();
  const cfg = await loadHomeSettings();
  if (!cfg.sleepLights) return;
  const snap = await loadSleepSnapshot();
  if (!snap) return;

  const toRestore = Array.isArray(snap.lights)
    ? snap.lights.filter((l) => HA_LIGHT_ID_RE.test(l.id))
    : [];
  if (!toRestore.length) {
    await clearSleepSnapshot();
    console.log(`[home-power] ${reason}: nothing to restore`);
    return;
  }

  const ac = new AbortController();
  restoreController = ac;
  try {
    // Wait until Wi-Fi + DHCP + DNS are actually back up after wake (USB Wi-Fi can take 4-8s).
    await waitForNetworkReady(15_000, ac.signal);
    if (ac.signal.aborted) return;

    let remaining = [...toRestore];
    const delays = [2000, 3000, 5000, 8000];
    for (let attempt = 0; attempt <= delays.length && remaining.length; attempt++) {
      if (ac.signal.aborted) return;
      const calls = remaining.map((l) => {
        const [service, data] = buildLightCall(l.id, l);
        return { lightId: l.id, service, data };
      });
      const failures = await runLightCallsByIntegration(calls, 8000, 0);
      if (ac.signal.aborted) return;
      const failedIds = new Set(failures.map((f) => f.lightId));
      remaining = remaining.filter((l) => failedIds.has(l.id));
      if (remaining.length && attempt < delays.length) {
        await abortableSleep(delays[attempt], ac.signal);
      }
    }

    if (ac.signal.aborted) return;
    await clearSleepSnapshot();
    const ok = toRestore.length - remaining.length;
    if (remaining.length) {
      console.error(
        `[home-power] ${reason}: restored ${ok}/${toRestore.length} light(s); failed: ${remaining
          .map((l) => l.id)
          .join(", ")}`
      );
    } else {
      console.log(`[home-power] ${reason}: restored ${ok} light(s)`);
    }
  } finally {
    if (restoreController === ac) restoreController = null;
  }
}

function spawnLogindMonitor(): void {
  if (watcherStopping || monitorProc) return;
  const child = spawn(
    "gdbus",
    [
      "monitor",
      "--system",
      "--dest",
      "org.freedesktop.login1",
      "--object-path",
      "/org/freedesktop/login1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  monitorProc = child;
  watcherActive = true;

  let buf = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const starting = parsePrepareForSleepLine(line);
      if (starting === true) {
        const interrupted = Boolean(restoreController);
        if (restoreController) {
          restoreController.abort();
          restoreController = null;
        }
        void enqueuePower(() => handleSystemSuspend(interrupted));
      } else if (starting === false) {
        void enqueuePower(() => handleSystemResume("wake"));
      }
    }
  });

  child.stderr?.setEncoding("utf8").on("data", (d: string) => {
    const msg = d.trim();
    if (msg) console.error(`[home-power] gdbus: ${msg}`);
  });

  child.on("error", (e) => {
    console.error(`[home-power] gdbus spawn failed: ${e.message}`);
    if (monitorProc === child) {
      monitorProc = null;
      watcherActive = false;
    }
  });

  child.on("exit", (code, sig) => {
    if (monitorProc === child) {
      monitorProc = null;
      watcherActive = false;
    }
    if (!watcherStopping) {
      console.error(`[home-power] logind monitor exited (${sig ?? code}); restarting in 3s`);
      setTimeout(spawnLogindMonitor, 3000).unref();
    }
  });
}

export function startHomePowerWatcher(): void {
  if (process.platform !== "linux") return;
  if (process.env.HOME_SLEEP_WATCH === "0") return;
  if (!isHomeConfigured()) return;
  watcherStopping = false;
  acquireSleepInhibitor();
  spawnLogindMonitor();
  // If the server rebooted/restarted with a pending sleep snapshot, restore lights now.
  void enqueuePower(() => handleSystemResume("startup"));
}

export function stopHomePowerWatcher(): void {
  watcherStopping = true;
  watcherActive = false;
  if (restoreController) {
    restoreController.abort();
    restoreController = null;
  }
  releaseSleepInhibitor();
  const proc = monitorProc;
  monitorProc = null;
  if (proc && !proc.killed) {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

export function _resetHomeStateForTests(): void {
  cachedPresets = null;
  cachedSettings = null;
  cachedSleepSnapshot = undefined;
  lightIntegrations = new Map();
  lightEntries = new Map();
}
