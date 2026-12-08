import os from "node:os";
import path from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { MERGE_LABELS } from "./prs.js";
import type { OpenPr, PrRole } from "./prs.js";
import type { SummaryConfig } from "./summarizer.js";
import type { Provider, RawSession, SessionStatus } from "./types.js";

const NOTION_VERSION = "2022-06-28";
const API = "https://api.notion.com/v1";
const CONFIG_PATH = path.join(os.homedir(), ".agent-board", "notion.json");

export interface NotionConfig {
  token: string;
  databaseId: string; // target DB; may be "" and auto-created on first run
  prDatabaseId: string; // "My PRs" DB; may be "" and auto-created on first PR sync
  reviewDatabaseId: string; // "PRs to review" DB; same auto-create behavior
  parentPageId: string; // where to create the DB when databaseId is empty ("" => auto-discover)
  intervalMs: number;
  sinceDays: number | null; // keep sessions touched within N days (null => no limit)
  onlyActive: boolean; // keep only sessions currently flagged active
  providers: Provider[] | null; // keep only these providers (null => all)
  summary: SummaryConfig | null; // AI summarizer; null => feature disabled
}

const ALL_PROVIDERS: Provider[] = ["claude", "codex", "antigravity", "opencode"];

function parseProviders(raw: unknown): Provider[] | null {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string" && raw !== ""
      ? raw.split(",")
      : null;
  if (list === null) return null;
  const valid = list
    .map((p) => String(p).trim().toLowerCase())
    .filter((p): p is Provider => (ALL_PROVIDERS as string[]).includes(p));
  return valid.length > 0 ? valid : null;
}

// Summarizer config from env (wins) then the file's `summary` object. Off unless a URL is set.
function parseSummary(fromFile: { summary?: Partial<SummaryConfig> }): SummaryConfig | null {
  const f = fromFile.summary ?? {};
  const url = process.env.SUMMARY_API_URL ?? f.url ?? "";
  if (url === "") return null;
  return {
    url,
    model: process.env.SUMMARY_MODEL ?? f.model ?? "",
    apiKey: process.env.SUMMARY_API_KEY ?? f.apiKey ?? "",
    timeoutMs: Number(process.env.SUMMARY_TIMEOUT_MS ?? f.timeoutMs ?? 20000),
  };
}

// Config resolution: env vars win, then ~/.agent-board/notion.json.
export function loadConfig(): NotionConfig {
  let fromFile: Partial<NotionConfig> = {};
  try {
    fromFile = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    /* no file is fine */
  }
  const token = process.env.NOTION_TOKEN ?? fromFile.token ?? "";
  const databaseId = process.env.NOTION_DATABASE_ID ?? fromFile.databaseId ?? "";
  const prDatabaseId = process.env.NOTION_PR_DATABASE_ID ?? fromFile.prDatabaseId ?? "";
  const reviewDatabaseId = process.env.NOTION_REVIEW_DATABASE_ID ?? fromFile.reviewDatabaseId ?? "";
  const parentPageId = process.env.NOTION_PARENT_PAGE_ID ?? fromFile.parentPageId ?? "";
  const intervalMs = Number(process.env.SYNC_INTERVAL_MS ?? fromFile.intervalMs ?? 30000);
  const rawSince = process.env.SYNC_SINCE_DAYS ?? fromFile.sinceDays ?? null;
  const sinceDays = rawSince === null || rawSince === "" ? null : Number(rawSince) || null;
  const onlyActive = (process.env.SYNC_ONLY_ACTIVE ?? String(fromFile.onlyActive ?? "")) === "true";
  const providers = parseProviders(process.env.SYNC_PROVIDERS ?? (fromFile as any).providers ?? null);
  const summary = parseSummary(fromFile as any);
  if (token === "") {
    throw new Error(
      "Missing Notion token. Set NOTION_TOKEN (env) or add \"token\" to " +
        "~/.agent-board/notion.json. The database is created automatically on first run."
    );
  }
  return {
    token,
    databaseId,
    prDatabaseId,
    reviewDatabaseId,
    parentPageId,
    intervalMs,
    sinceDays,
    onlyActive,
    providers,
    summary,
  };
}

// Persist an auto-created id back to the config file for future runs.
function persistKey(key: string, value: string): void {
  let current: Record<string, unknown> = {};
  try {
    current = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    /* file may not exist when configured purely via env */
  }
  current[key] = value;
  writeFileSync(CONFIG_PATH, JSON.stringify(current, null, 2) + "\n");
}

export function persistDatabaseId(databaseId: string): void {
  persistKey("databaseId", databaseId);
}

export function persistPrDatabaseId(prDatabaseId: string): void {
  persistKey("prDatabaseId", prDatabaseId);
}

export function persistReviewDatabaseId(reviewDatabaseId: string): void {
  persistKey("reviewDatabaseId", reviewDatabaseId);
}

// Which sessions the sync should keep in Notion, per the configured filters.
export function shouldSync(s: RawSession, cfg: NotionConfig): boolean {
  if (cfg.providers !== null && !cfg.providers.includes(s.provider)) return false;
  if (cfg.onlyActive && !s.active) return false;
  if (cfg.sinceDays !== null) {
    const ageDays = (Date.now() - new Date(s.lastActivity).getTime()) / 86_400_000;
    if (ageDays > cfg.sinceDays) return false;
  }
  return true;
}

// --- Display mapping (backend-owned fields only) ---
// Selects keep plain names (Notion shows their color chip; the API can't rename an
// existing option, and Status may hold user-created options like Hold/Archive).
const STATUS_LABEL: Record<SessionStatus, string> = {
  working: "Trabajando",
  waiting_user: "Esperando respuesta",
  idle: "Inactiva",
};
// The Status values the sync owns. Anything else in the Status column is a
// user-created option (e.g. Hold / Archive) and is treated as a manual override.
const DERIVED_STATUSES = new Set<string>(Object.values(STATUS_LABEL));
const PROVIDER_LABEL: Record<Provider, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};
// Page icon (card avatar) per provider.
export const PAGE_ICON: Record<Provider, string> = {
  claude: "🟠",
  codex: "🟢",
  antigravity: "🟣",
  opencode: "🟡",
};

function projectName(s: RawSession): string {
  if (s.projectPath) return s.projectPath.split("/").pop() || s.projectPath;
  return s.projectSlug.split("-").filter(Boolean).pop() || s.projectSlug;
}

// Deep link that opens the session in the provider's app.
// Claude Desktop handles `claude://resume?session=<uuid>` (optional &folder=<cwd>).
// Codex/OpenCode have no known desktop deep link yet.
function deepLink(s: RawSession): string {
  if (s.provider === "claude") {
    const folder = s.projectPath ? `&folder=${encodeURIComponent(s.projectPath)}` : "";
    return `claude://resume?session=${s.id}${folder}`;
  }
  return "";
}

// Flat snapshot of the fields the backend owns, for diffing + writing.
const DIRECTION_LABEL: Record<string, string> = {
  user: "Enviado",
  assistant: "Recibido",
};

export interface Owned {
  name: string;
  provider: string;
  status: string;
  project: string;
  path: string;
  branch: string;
  messages: number;
  lastActivity: string;
  active: boolean;
  link: string;
  lastMessage: string;
  direction: string; // "Enviado" | "Recibido" | ""
  prUrls: string[];
  model: string;
  tokens: number;
}

export function ownedOf(s: RawSession): Owned {
  return {
    name: s.title || s.id,
    provider: PROVIDER_LABEL[s.provider],
    status: STATUS_LABEL[s.status],
    project: `📁 ${projectName(s)}`,
    path: s.projectPath ?? "",
    branch: s.gitBranch ? `🌿 ${s.gitBranch}` : "",
    messages: s.messageCount,
    lastActivity: s.lastActivity,
    active: s.active,
    link: deepLink(s),
    lastMessage: s.lastMessage ? `💬 ${s.lastMessage}` : "",
    direction: DIRECTION_LABEL[s.lastMessageRole] ?? "",
    prUrls: s.pullRequests,
    model: s.model ? `🧠 ${s.model}` : "",
    tokens: s.tokensOut,
  };
}

// "https://github.com/owner/repo/pull/123" -> "repo#123"
function prLabel(url: string): string {
  const m = url.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  return m ? `${m[1]}#${m[2]}` : url;
}

// Notion caps a rich_text array at 100 segments. Each PR uses up to 2 (link +
// separator) plus the leading icon, so bound the number of linked PRs well under that.
const MAX_PR_LINKS = 40;

// Rich text with one clickable "repo#123" link per PR, separated by " · ".
function prRichText(urls: string[]): { rich_text: unknown[] } {
  if (urls.length === 0) return { rich_text: [] };
  const shown = urls.slice(0, MAX_PR_LINKS);
  const parts: unknown[] = [{ text: { content: "🔀 " } }];
  shown.forEach((u, i) => {
    if (i > 0) parts.push({ text: { content: " · " } });
    parts.push({ text: { content: prLabel(u), link: { url: u } } });
  });
  if (urls.length > shown.length) {
    parts.push({ text: { content: ` +${urls.length - shown.length} más` } });
  }
  return { rich_text: parts };
}

function text(value: string) {
  return { rich_text: value === "" ? [] : [{ text: { content: value.slice(0, 2000) } }] };
}

// Notion properties payload for the backend-owned fields. "Grupo" is never
// written here — it belongs to the user's board organization.
function ownedToProps(o: Owned): Record<string, unknown> {
  return {
    Name: { title: [{ text: { content: o.name.slice(0, 2000) } }] },
    Provider: { select: { name: o.provider } },
    Status: { select: { name: o.status } },
    Project: text(o.project),
    Path: text(o.path),
    Branch: text(o.branch),
    Messages: { number: o.messages },
    "Last activity": { date: { start: o.lastActivity } },
    Active: { checkbox: o.active },
    Link: { url: o.link === "" ? null : o.link },
    "Último mensaje": text(o.lastMessage),
    "Dirección": { select: o.direction === "" ? null : { name: o.direction } },
    PRs: prRichText(o.prUrls),
    Modelo: text(o.model),
    Tokens: { number: o.tokens },
  };
}

// --- HTTP ---
const MAX_RETRIES = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Retries 429 (rate limit) and 5xx with backoff, honoring Retry-After when present.
async function api(cfg: NotionConfig, method: string, endpoint: string, body?: unknown) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) return res.json();

    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_RETRIES) {
      const detail = await res.text();
      throw new Error(`Notion ${method} ${endpoint} → ${res.status}: ${detail.slice(0, 300)}`);
    }
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = retryAfter > 0 ? retryAfter * 1000 : Math.min(500 * 2 ** attempt, 10_000);
    await sleep(waitMs);
  }
}

// --- Bootstrap: create the database from scratch ---

// Full schema, so a fresh install produces the same DB the sync expects.
const DB_SCHEMA = {
  Name: { title: {} },
  "Session ID": { rich_text: {} },
  Provider: {
    select: {
      options: [
        { name: "Claude", color: "orange" },
        { name: "Codex", color: "green" },
        { name: "Antigravity", color: "purple" },
        { name: "OpenCode", color: "yellow" },
      ],
    },
  },
  Status: {
    select: {
      options: [
        { name: "Trabajando", color: "yellow" },
        { name: "Esperando respuesta", color: "blue" },
        { name: "Inactiva", color: "gray" },
      ],
    },
  },
  Grupo: {
    select: {
      options: [
        { name: "En progreso", color: "blue" },
        { name: "Revisar", color: "purple" },
        { name: "Archivada", color: "gray" },
      ],
    },
  },
  Project: { rich_text: {} },
  Path: { rich_text: {} },
  Branch: { rich_text: {} },
  Messages: { number: {} },
  "Last activity": { date: {} },
  Active: { checkbox: {} },
  Link: { url: {} },
  "Último mensaje": { rich_text: {} },
  "Dirección": {
    select: {
      options: [
        { name: "Enviado", color: "blue" },
        { name: "Recibido", color: "green" },
      ],
    },
  },
  PRs: { rich_text: {} },
  Modelo: { rich_text: {} },
  Tokens: { number: {} },
};

// First accessible page shared with the integration — used as the DB parent
// when neither databaseId nor parentPageId is configured.
export async function findAccessiblePage(cfg: NotionConfig): Promise<string | null> {
  const res: any = await api(cfg, "POST", "/search", {
    filter: { property: "object", value: "page" },
    page_size: 50,
  });
  const pages = (res.results ?? []).filter((r: any) => r.object === "page");
  // Skip database rows: a row is trashed as soon as it falls out of the sync's filter,
  // which would drag a database created inside it into the trash too.
  const standalone = pages.find((p: any) => p.parent?.type !== "database_id");
  return standalone?.id ?? pages[0]?.id ?? null;
}

// Create the Agent Board database under the given parent page. Returns its id.
export async function createDatabase(cfg: NotionConfig, parentPageId: string): Promise<string> {
  const res: any = await api(cfg, "POST", "/databases", {
    parent: { type: "page_id", page_id: parentPageId },
    title: [{ type: "text", text: { content: "Agent Board" } }],
    icon: { type: "emoji", emoji: "🤖" },
    properties: DB_SCHEMA,
  });
  return res.id;
}

interface ExistingPage {
  pageId: string;
  owned: Partial<Owned>;
}

function readText(prop: any): string {
  const arr = prop?.rich_text ?? prop?.title ?? [];
  return arr.map((t: any) => t.plain_text ?? "").join("");
}

// Recover the PR URLs from the link hrefs of the rich-text segments.
function readPrUrls(prop: any): string[] {
  const arr = prop?.rich_text ?? [];
  return arr.map((t: any) => t.href ?? t.text?.link?.url).filter((u: unknown): u is string => !!u);
}

// Map every existing row by its Session ID so we can diff before writing.
export async function fetchExisting(cfg: NotionConfig): Promise<Map<string, ExistingPage>> {
  const out = new Map<string, ExistingPage>();
  let cursor: string | undefined;
  do {
    const page: any = await api(cfg, "POST", `/databases/${cfg.databaseId}/query`, {
      page_size: 100,
      start_cursor: cursor,
    });
    for (const row of page.results) {
      const p = row.properties;
      const sid = readText(p["Session ID"]);
      if (sid === "") continue;
      out.set(sid, {
        pageId: row.id,
        owned: {
          name: readText(p.Name),
          provider: p.Provider?.select?.name ?? "",
          status: p.Status?.select?.name ?? "",
          project: readText(p.Project),
          path: readText(p.Path),
          branch: readText(p.Branch),
          messages: p.Messages?.number ?? 0,
          lastActivity: p["Last activity"]?.date?.start ?? "",
          active: p.Active?.checkbox ?? false,
          link: p.Link?.url ?? "",
          lastMessage: readText(p["Último mensaje"]),
          direction: p["Dirección"]?.select?.name ?? "",
          prUrls: readPrUrls(p.PRs),
          model: readText(p.Modelo),
          tokens: p.Tokens?.number ?? 0,
        },
      });
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return out;
}

// Notion stores dates at minute precision and returns them as "YYYY-MM-DD HH:MM:00Z"
// (space separator, seconds zeroed). Normalize both sides to minute for comparison.
function dayMinute(s: string): string {
  const m = s.match(/(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return m ? `${m[1]}T${m[2]}` : s;
}

function ownedEquals(a: Partial<Owned>, b: Owned): boolean {
  return (
    a.name === b.name &&
    a.provider === b.provider &&
    a.status === b.status &&
    a.project === b.project &&
    (a.path ?? "") === b.path &&
    (a.branch ?? "") === b.branch &&
    (a.messages ?? 0) === b.messages &&
    dayMinute(a.lastActivity ?? "") === dayMinute(b.lastActivity) &&
    (a.active ?? false) === b.active &&
    (a.link ?? "") === b.link &&
    (a.lastMessage ?? "") === b.lastMessage &&
    (a.direction ?? "") === b.direction &&
    (a.prUrls ?? []).join("\n") === b.prUrls.slice(0, MAX_PR_LINKS).join("\n") &&
    (a.model ?? "") === b.model &&
    (a.tokens ?? 0) === b.tokens
  );
}

export async function createRow(cfg: NotionConfig, s: RawSession): Promise<string> {
  const o = ownedOf(s);
  const res: any = await api(cfg, "POST", "/pages", {
    parent: { database_id: cfg.databaseId },
    icon: { type: "emoji", emoji: PAGE_ICON[s.provider] },
    properties: { ...ownedToProps(o), "Session ID": text(s.syncKey) },
  });
  return res.id;
}

export async function updateRow(
  cfg: NotionConfig,
  pageId: string,
  owned: Owned,
  iconEmoji: string
): Promise<void> {
  await api(cfg, "PATCH", `/pages/${pageId}`, {
    icon: { type: "emoji", emoji: iconEmoji },
    properties: ownedToProps(owned),
  });
}

// Reconcile a live session against its existing row.
//
// Derived Status values (Trabajando/Esperando/Inactiva) always follow reality, so the
// working ↔ waiting toggle is never masked. A user-created Status (Hold, Archive, …)
// is a manual override: it's preserved until the session has new activity, then it
// re-derives. "New activity" is measured by message count — an exact integer, immune
// to the minute-granularity race that could otherwise freeze a same-minute transition.
export function reconcile(existing: Partial<Owned>, s: RawSession): { changed: boolean; owned: Owned } {
  const owned = ownedOf(s);
  const isOverride = existing.status !== undefined && !DERIVED_STATUSES.has(existing.status);
  const activityChanged = existing.messages !== owned.messages;
  if (isOverride && !activityChanged) owned.status = existing.status as string;
  return { changed: !ownedEquals(existing, owned), owned };
}

// Post a comment on a page. Requires the integration to have "Insert comments"
// capability; throws on 403 if it doesn't (caller decides how to handle).
export async function postComment(cfg: NotionConfig, pageId: string, body: string): Promise<void> {
  await api(cfg, "POST", "/comments", {
    parent: { page_id: pageId },
    rich_text: [{ text: { content: body.slice(0, 2000) } }],
  });
}

// Move a page to Notion's trash, freeing it from the workspace block count.
export async function archiveRow(cfg: NotionConfig, pageId: string): Promise<void> {
  await api(cfg, "PATCH", `/pages/${pageId}`, { archived: true });
}

// --- GitHub PRs: one database per role ("My PRs" / "PRs to review") ---

const PR_STATE_OPEN = "Open";
const PR_STATE_DRAFT = "Draft";
// The Estado values the sync owns. Anything else is a user-created option (e.g.
// "Revisando", "Bloqueado") and is treated as a manual override: the sync preserves it
// instead of forcing the row back to Open/Draft.
const PR_DERIVED_STATES = new Set<string>([PR_STATE_OPEN, PR_STATE_DRAFT]);

// Merge readiness, as reported by GitHub for the PR's required gates.
const MERGE_COLORS: Record<string, string> = {
  [MERGE_LABELS.ready]: "green",
  [MERGE_LABELS.reviewRequired]: "yellow",
  [MERGE_LABELS.checksRunning]: "yellow",
  [MERGE_LABELS.behind]: "orange",
  [MERGE_LABELS.unstable]: "orange",
  [MERGE_LABELS.conflicts]: "orange",
  [MERGE_LABELS.checksFailing]: "red",
  [MERGE_LABELS.changesRequested]: "red",
  [MERGE_LABELS.blocked]: "red",
  [MERGE_LABELS.draft]: "gray",
};

// Properties added after the first databases were created; patched in by ensurePrSchema.
const PR_LATE_SCHEMA = {
  Merge: {
    select: {
      options: Object.entries(MERGE_COLORS).map(([name, color]) => ({ name, color })),
    },
  },
  Checks: { rich_text: {} },
  Base: { rich_text: {} },
};

const PR_DB_SCHEMA = {
  Name: { title: {} },
  Repo: { rich_text: {} },
  PR: { number: {} },
  Estado: {
    select: {
      options: [
        { name: PR_STATE_OPEN, color: "green" },
        { name: PR_STATE_DRAFT, color: "gray" },
      ],
    },
  },
  Creado: { date: {} },
  Actualizado: { date: {} },
  Link: { url: {} },
  ...PR_LATE_SCHEMA,
};

// You tick Visto after reading a PR; the sync clears it as soon as GitHub reports a
// newer Actualizado than the one already on the row, so "Visto = true" always means
// "seen at its current state". Only meaningful for PRs waiting on your review.
const REVIEW_ONLY_SCHEMA = { Visto: { checkbox: {} } };

// Stacks are only meaningful across your own PRs, so the chain label lives on that DB.
const AUTHOR_ONLY_SCHEMA = { Stack: { rich_text: {} } };

// Each role gets its own database, so "mine to land" and "waiting on my review" never
// share a table. Titles, icons and the role-specific extra properties live here.
export const PR_DB_META: Record<PrRole, { title: string; icon: string; extra: object }> = {
  author: { title: "My PRs", icon: "🔀", extra: AUTHOR_ONLY_SCHEMA },
  reviewer: { title: "PRs to review", icon: "👀", extra: REVIEW_ONLY_SCHEMA },
};

// Create one of the PR databases under the given parent page. Returns its id.
export async function createPrDatabase(
  cfg: NotionConfig,
  parentPageId: string,
  role: PrRole
): Promise<string> {
  const meta = PR_DB_META[role];
  const res: any = await api(cfg, "POST", "/databases", {
    parent: { type: "page_id", page_id: parentPageId },
    title: [{ type: "text", text: { content: meta.title } }],
    icon: { type: "emoji", emoji: meta.icon },
    properties: { ...PR_DB_SCHEMA, ...meta.extra },
  });
  return res.id;
}

// Databases created before a property existed lack it, and a page write naming an
// unknown property is rejected. Patch the role's extras in once per process; Notion
// leaves an already-present property untouched.
const schemaPatched = new Set<string>();

export async function ensurePrSchema(
  cfg: NotionConfig,
  databaseId: string,
  role: PrRole
): Promise<void> {
  if (schemaPatched.has(databaseId)) return;
  await api(cfg, "PATCH", `/databases/${databaseId}`, {
    properties: { ...PR_LATE_SCHEMA, ...PR_DB_META[role].extra },
  });
  schemaPatched.add(databaseId);
}

interface PrOwned {
  name: string;
  repo: string;
  number: number;
  state: string;
  seen: boolean;
  stack: string;
  baseRef: string;
  merge: string;
  checks: string;
  createdAt: string;
  updatedAt: string;
  url: string;
}

function prOwnedOf(pr: OpenPr): PrOwned {
  return {
    name: pr.title || `${prLabel(pr.url)}`,
    repo: `📦 ${pr.repo}`,
    number: pr.number,
    state: pr.isDraft ? PR_STATE_DRAFT : PR_STATE_OPEN,
    seen: false,
    stack: pr.stack,
    baseRef: pr.baseRef === "" ? "" : `🌿 ${pr.baseRef}`,
    merge: pr.merge,
    checks: pr.checks,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    url: pr.url,
  };
}

function prOwnedToProps(o: PrOwned, role: PrRole): Record<string, unknown> {
  const props: Record<string, unknown> = {
    Name: { title: [{ text: { content: o.name.slice(0, 2000) } }] },
    Repo: text(o.repo),
    PR: { number: o.number },
    Estado: { select: { name: o.state } },
    Creado: o.createdAt === "" ? { date: null } : { date: { start: o.createdAt } },
    Actualizado: o.updatedAt === "" ? { date: null } : { date: { start: o.updatedAt } },
    Link: { url: o.url === "" ? null : o.url },
    Merge: { select: o.merge === "" ? null : { name: o.merge } },
    Checks: text(o.checks),
    Base: text(o.baseRef),
  };
  if (role === "reviewer") props.Visto = { checkbox: o.seen };
  if (role === "author") props.Stack = text(o.stack);
  return props;
}

interface ExistingPr {
  pageId: string;
  icon: string;
  owned: PrOwned;
}

// Map existing PR rows by URL (the stable unique key).
export async function fetchExistingPrs(
  cfg: NotionConfig,
  databaseId: string
): Promise<Map<string, ExistingPr>> {
  const out = new Map<string, ExistingPr>();
  let cursor: string | undefined;
  do {
    const page: any = await api(cfg, "POST", `/databases/${databaseId}/query`, {
      page_size: 100,
      start_cursor: cursor,
    });
    for (const row of page.results) {
      const p = row.properties;
      const url = p.Link?.url ?? "";
      if (url === "") continue;
      out.set(url, {
        pageId: row.id,
        icon: row.icon?.emoji ?? "",
        owned: {
          name: readText(p.Name),
          repo: readText(p.Repo),
          number: p.PR?.number ?? 0,
          state: p.Estado?.select?.name ?? "",
          seen: p.Visto?.checkbox ?? false,
          stack: readText(p.Stack),
          baseRef: readText(p.Base),
          merge: p.Merge?.select?.name ?? "",
          checks: readText(p.Checks),
          createdAt: p.Creado?.date?.start ?? "",
          updatedAt: p.Actualizado?.date?.start ?? "",
          url,
        },
      });
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return out;
}

function prOwnedEquals(a: PrOwned, b: PrOwned): boolean {
  return (
    a.name === b.name &&
    a.repo === b.repo &&
    a.number === b.number &&
    a.state === b.state &&
    a.seen === b.seen &&
    a.stack === b.stack &&
    a.baseRef === b.baseRef &&
    a.merge === b.merge &&
    a.checks === b.checks &&
    dayMinute(a.createdAt) === dayMinute(b.createdAt) &&
    dayMinute(a.updatedAt) === dayMinute(b.updatedAt) &&
    a.url === b.url
  );
}

function prIcon(pr: OpenPr, owned: PrOwned): string {
  if (pr.role === "reviewer") return owned.seen ? "✅" : PR_DB_META.reviewer.icon;
  return pr.isDraft ? "📝" : PR_DB_META.author.icon;
}

export async function upsertPr(
  cfg: NotionConfig,
  databaseId: string,
  pr: OpenPr,
  existing: ExistingPr | undefined
): Promise<"created" | "updated" | "skipped"> {
  const owned = prOwnedOf(pr);
  if (existing !== undefined) {
    // Preserve a manual Estado override (any option that isn't Open/Draft).
    if (!PR_DERIVED_STATES.has(existing.owned.state)) owned.state = existing.owned.state;
    // GitHub computes mergeability on demand and answers UNKNOWN when it hasn't yet, so
    // an empty label means "no answer this round" — keep the last real one rather than
    // blanking the column until the next poll resolves it.
    if (owned.merge === "") owned.merge = existing.owned.merge;
    // Visto stays ticked until GitHub reports activity newer than what the row already
    // recorded — a new commit, review or comment then puts the PR back in your queue.
    const touched = dayMinute(existing.owned.updatedAt) !== dayMinute(pr.updatedAt);
    owned.seen = existing.owned.seen && !touched;
  }
  const icon = prIcon(pr, owned);
  if (existing === undefined) {
    await api(cfg, "POST", "/pages", {
      parent: { database_id: databaseId },
      icon: { type: "emoji", emoji: icon },
      properties: prOwnedToProps(owned, pr.role),
    });
    return "created";
  }
  // The icon mirrors owned state, so a stale one is a diff worth writing: ticking Visto
  // by hand changes nothing else, and without this the row would keep the 👀 icon.
  if (prOwnedEquals(existing.owned, owned) && existing.icon === icon) return "skipped";
  await api(cfg, "PATCH", `/pages/${existing.pageId}`, {
    icon: { type: "emoji", emoji: icon },
    properties: prOwnedToProps(owned, pr.role),
  });
  return "updated";
}
