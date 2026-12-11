import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "./config.js";

// User edits, session/entry overrides, tags and manual time entries live here.
// Re-scanning transcripts never clobbers anything saved in this file.
const FILE = path.join(CONFIG_DIR, "time-data.json");

export interface SessionOverride {
  title?: string;
  project?: string;
  tags?: string[];
  notes?: string;
  hidden?: boolean;
}

export interface EntryOverride {
  title?: string;
  project?: string;
  tags?: string[];
  notes?: string;
  startMs?: number;
  endMs?: number;
  hidden?: boolean;
}

export interface ManualTimeEntry {
  id: string;
  title: string;
  project: string;
  tags: string[];
  notes: string;
  startMs: number;
  endMs: number;
  createdAt: string;
}

export interface TimeStoreData {
  sessionOverrides: Record<string, SessionOverride>;
  entryOverrides: Record<string, EntryOverride>;
  manualEntries: ManualTimeEntry[];
  tags: string[];
}

function emptyStore(): TimeStoreData {
  return {
    sessionOverrides: {},
    entryOverrides: {},
    manualEntries: [],
    tags: [],
  };
}

function normalizeTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const t = item.trim();
    if (t === "" || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out;
}

function rememberTags(data: TimeStoreData, tags: string[] | undefined): void {
  if (!tags || tags.length === 0) return;
  const map = new Map(data.tags.map((t) => [t.toLowerCase(), t]));
  for (const t of tags) {
    if (!map.has(t.toLowerCase())) map.set(t.toLowerCase(), t);
  }
  data.tags = [...map.values()].sort((a, b) => a.localeCompare(b));
}

export async function loadTimeData(): Promise<TimeStoreData> {
  const raw = await fs.readFile(FILE, "utf8").catch(() => "");
  if (raw === "") return emptyStore();
  try {
    const parsed = JSON.parse(raw) as Partial<TimeStoreData>;
    return {
      sessionOverrides:
        parsed.sessionOverrides && typeof parsed.sessionOverrides === "object" ? parsed.sessionOverrides : {},
      entryOverrides:
        parsed.entryOverrides && typeof parsed.entryOverrides === "object" ? parsed.entryOverrides : {},
      manualEntries: Array.isArray(parsed.manualEntries) ? parsed.manualEntries : [],
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter((t) => typeof t === "string") : [],
    };
  } catch {
    return emptyStore();
  }
}

async function persistTimeData(data: TimeStoreData): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
  await fs.rename(tmp, FILE);
}

function isEmptyObject(o: Record<string, unknown>): boolean {
  return Object.keys(o).length === 0;
}

export interface SessionOverridePatch {
  title?: string | null;
  project?: string | null;
  tags?: string[] | null;
  notes?: string | null;
  hidden?: boolean | null;
  reset?: boolean;
}

export async function saveSessionOverride(
  sessionId: string,
  patch: SessionOverridePatch
): Promise<SessionOverride | null> {
  const data = await loadTimeData();
  if (patch.reset === true) {
    delete data.sessionOverrides[sessionId];
    await persistTimeData(data);
    return null;
  }

  const cur: SessionOverride = { ...(data.sessionOverrides[sessionId] ?? {}) };
  if (patch.title !== undefined) {
    const v = typeof patch.title === "string" ? patch.title.trim() : "";
    if (v === "") delete cur.title;
    else cur.title = v;
  }
  if (patch.project !== undefined) {
    const v = typeof patch.project === "string" ? patch.project.trim() : "";
    if (v === "") delete cur.project;
    else cur.project = v;
  }
  if (patch.tags !== undefined) {
    if (patch.tags === null) delete cur.tags;
    else {
      const normalized = normalizeTags(patch.tags) ?? [];
      if (normalized.length === 0) delete cur.tags;
      else {
        cur.tags = normalized;
        rememberTags(data, normalized);
      }
    }
  }
  if (patch.notes !== undefined) {
    const v = typeof patch.notes === "string" ? patch.notes.trim() : "";
    if (v === "") delete cur.notes;
    else cur.notes = v;
  }
  if (patch.hidden !== undefined) {
    if (patch.hidden === true) cur.hidden = true;
    else delete cur.hidden;
  }

  if (isEmptyObject(cur as Record<string, unknown>)) {
    delete data.sessionOverrides[sessionId];
    await persistTimeData(data);
    return null;
  }
  data.sessionOverrides[sessionId] = cur;
  await persistTimeData(data);
  return cur;
}

export interface EntryOverridePatch {
  title?: string | null;
  project?: string | null;
  tags?: string[] | null;
  notes?: string | null;
  startMs?: number | null;
  endMs?: number | null;
  hidden?: boolean | null;
  reset?: boolean;
}

export async function saveEntryOverride(
  entryId: string,
  patch: EntryOverridePatch
): Promise<EntryOverride | null> {
  const data = await loadTimeData();
  if (patch.reset === true) {
    delete data.entryOverrides[entryId];
    await persistTimeData(data);
    return null;
  }

  const cur: EntryOverride = { ...(data.entryOverrides[entryId] ?? {}) };
  if (patch.title !== undefined) {
    const v = typeof patch.title === "string" ? patch.title.trim() : "";
    if (v === "") delete cur.title;
    else cur.title = v;
  }
  if (patch.project !== undefined) {
    const v = typeof patch.project === "string" ? patch.project.trim() : "";
    if (v === "") delete cur.project;
    else cur.project = v;
  }
  if (patch.tags !== undefined) {
    if (patch.tags === null) delete cur.tags;
    else {
      const normalized = normalizeTags(patch.tags) ?? [];
      cur.tags = normalized;
      rememberTags(data, normalized);
    }
  }
  if (patch.notes !== undefined) {
    const v = typeof patch.notes === "string" ? patch.notes.trim() : "";
    if (v === "") delete cur.notes;
    else cur.notes = v;
  }
  if (patch.startMs !== undefined) {
    if (typeof patch.startMs === "number" && Number.isFinite(patch.startMs)) cur.startMs = Math.round(patch.startMs);
    else delete cur.startMs;
  }
  if (patch.endMs !== undefined) {
    if (typeof patch.endMs === "number" && Number.isFinite(patch.endMs)) cur.endMs = Math.round(patch.endMs);
    else delete cur.endMs;
  }
  if (cur.startMs !== undefined && cur.endMs !== undefined && cur.endMs <= cur.startMs) {
    throw new Error("endMs must be greater than startMs");
  }
  if (patch.hidden !== undefined) {
    if (patch.hidden === true) cur.hidden = true;
    else delete cur.hidden;
  }

  if (isEmptyObject(cur as Record<string, unknown>)) {
    delete data.entryOverrides[entryId];
    await persistTimeData(data);
    return null;
  }
  data.entryOverrides[entryId] = cur;
  await persistTimeData(data);
  return cur;
}

export interface ManualEntryInput {
  title?: unknown;
  project?: unknown;
  tags?: unknown;
  notes?: unknown;
  startMs?: unknown;
  endMs?: unknown;
}

export async function addManualEntry(input: ManualEntryInput): Promise<ManualTimeEntry> {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const project = typeof input.project === "string" ? input.project.trim() : "";
  const notes = typeof input.notes === "string" ? input.notes.trim() : "";
  const tags = normalizeTags(input.tags) ?? [];
  const startMs = typeof input.startMs === "number" ? Math.round(input.startMs) : NaN;
  const endMs = typeof input.endMs === "number" ? Math.round(input.endMs) : NaN;

  if (title === "") throw new Error("title required");
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new Error("valid startMs and endMs (endMs > startMs) required");
  }

  const entry: ManualTimeEntry = {
    id: `manual:${randomUUID().slice(0, 12)}`,
    title,
    project: project || "General",
    tags,
    notes,
    startMs,
    endMs,
    createdAt: new Date().toISOString(),
  };

  const data = await loadTimeData();
  data.manualEntries.push(entry);
  rememberTags(data, tags);
  await persistTimeData(data);
  return entry;
}

export async function updateManualEntry(id: string, input: ManualEntryInput): Promise<ManualTimeEntry | null> {
  const data = await loadTimeData();
  const entry = data.manualEntries.find((e) => e.id === id);
  if (entry === undefined) return null;

  if (typeof input.title === "string") {
    const t = input.title.trim();
    if (t !== "") entry.title = t;
  }
  if (typeof input.project === "string") {
    entry.project = input.project.trim() || "General";
  }
  if (typeof input.notes === "string") {
    entry.notes = input.notes.trim();
  }
  if (input.tags !== undefined) {
    const tags = normalizeTags(input.tags) ?? [];
    entry.tags = tags;
    rememberTags(data, tags);
  }
  const nextStart = typeof input.startMs === "number" && Number.isFinite(input.startMs) ? Math.round(input.startMs) : entry.startMs;
  const nextEnd = typeof input.endMs === "number" && Number.isFinite(input.endMs) ? Math.round(input.endMs) : entry.endMs;
  if (nextEnd <= nextStart) throw new Error("endMs must be greater than startMs");
  entry.startMs = nextStart;
  entry.endMs = nextEnd;

  await persistTimeData(data);
  return entry;
}

export async function deleteManualEntry(id: string): Promise<boolean> {
  const data = await loadTimeData();
  const before = data.manualEntries.length;
  data.manualEntries = data.manualEntries.filter((e) => e.id !== id);
  if (data.manualEntries.length === before) return false;
  await persistTimeData(data);
  return true;
}
