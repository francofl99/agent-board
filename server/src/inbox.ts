import { promises as fs } from "node:fs";
import path from "node:path";
import {
  CONFIG_DIR,
  loadAppConfig,
  MANAGED_PROCESS_IDS,
  type ManagedProcessId,
  type RemoteHostConfig,
} from "./config.js";
import {
  isPrHandled,
  processInboxData,
  slackKeyOf,
  type HandledPr,
  type ProcessInboxData,
  type ThreadStatus,
} from "./mentions.js";
import { loadNotes, type Note, updateNote } from "./notes.js";
import { linkedPrFromItem, prRefOf, prUrlOf } from "./pr-review.js";
import {
  fetchRemoteProcessInboxData,
  proxyRemoteInboxDecision,
  pushRemoteWatchRefs,
} from "./remotes.js";
import { type Sent, targetOf } from "./slack.js";

// The inbox-triage routine writes the report; the board only ever writes decisions.
// Two files with one owner each, so a routine run and a click never race on the same file.
const REPORT_FILE = path.join(CONFIG_DIR, "inbox.json");
const DECISIONS_FILE = path.join(CONFIG_DIR, "inbox-decisions.json");

export type InboxSource = "pr" | "jira" | "slack" | "mail" | "alert" | "note";
export type InboxPriority = "red" | "orange" | "green" | "info";
export type InboxStatus = "pending" | "done" | "dismissed" | "snoozed";

export interface InboxAction {
  kind: string;
  label: string;
  target: string;
  text: string;
  hash: string;
}

export interface InboxItem {
  id: string;
  label: string;
  source: InboxSource;
  priority: InboxPriority;
  now: boolean;
  title: string;
  hint: string;
  where: string;
  who: string;
  since: string;
  url: string;
  fingerprint: string;
  summary: string;
  suggestion: string;
  findings: { severity: string; location: string; text: string }[];
  action: InboxAction | null;
  executed: { at: string; result: string } | null;
  // "autopilot" = a Jira issue labelled Claude; the routine says whether /jira-autopilot would take it.
  group?: "autopilot";
  autopilot?: { ready: boolean; reason: string };
  // Set by the routine on a note's item when the source shows it was handled.
  resolved?: boolean;
  // Set on items the Slack mention watcher produced: the state of their Claude analysis.
  mention?: {
    status: ThreadStatus;
    sessionId: string;
    startedAt: string;
    finishedAt: string;
    error: string;
    // PR items only: the server-checked gate for the one-click Approve.
    canApprove?: boolean;
    gateReasons?: string[];
    // Mirror task items only: can be posted to the autopilot.
    canPost?: boolean;
  };
  // Set when the item came from a managed process (and hostId/hostName when running on a remote node).
  processId?: ManagedProcessId;
  hostId?: string;
  hostName?: string;
}

export interface InboxReport {
  generatedAt: string | null;
  nextRunAt: string | null;
  sourcesDown: { source: string; error: string }[];
  notes: Partial<Record<InboxSource | "autopilot", string>>;
  items: InboxItem[];
}

export interface PrApproved {
  at: string;
  url: string;
  text: string;
}

export interface LinkedPr {
  repo: string;
  number: number;
  url: string;
  approved?: PrApproved;
}

export interface Decision {
  status: InboxStatus;
  fingerprint: string;
  at: string;
  snoozeUntil: string;
  // The proposal this approval answers: a regenerated proposal must not inherit it.
  approvedFor: string;
  approvedText: string;
  // A reply sent from the board; kept even if the item changes afterwards.
  sent?: Sent;
  // A PR approved directly on GitHub from the board; cleared if a new commit changes the fingerprint.
  prApproved?: PrApproved;
}

export interface InboxView extends InboxItem {
  status: InboxStatus;
  approved: boolean;
  approvedText: string;
  pinned: boolean;
  remindAt: string;
  noteText: string;
  canSend: boolean;
  canApprove: boolean;
  linkedPr?: LinkedPr | null;
  sent: Sent | null;
}

const NOTE_PREFIX = "note:";

const EMPTY_REPORT: InboxReport = { generatedAt: null, nextRunAt: null, sourcesDown: [], notes: {}, items: [] };

async function readJson<T>(file: string, fallback: T): Promise<T> {
  const raw = await fs.readFile(file, "utf8").catch(() => "");
  if (raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function loadReport(): Promise<InboxReport> {
  const r = await readJson<Partial<InboxReport>>(REPORT_FILE, {});
  return { ...EMPTY_REPORT, ...r, items: Array.isArray(r.items) ? r.items : [] };
}

// The watcher's analysis of a thread replaces the routine's item for the same thread.
function threadOf(item: InboxItem): string {
  const t = item.source === "slack" ? targetOf(item.url) : null;
  return t === null ? "" : `${t.channel}:${t.threadTs}`;
}

const PROCESS_SOURCE_LABEL: Record<ManagedProcessId, string> = {
  slack: "Slack",
  prs: "PRs",
  mirror: "Mirror",
  mail: "Mail",
  notes: "Notas",
};

// Track the last inbox.json / notes snapshot pushed as watchRefs to each remote host so we don't spam POSTs.
const lastPushedWatchKey = new Map<string, string>();

function pushNotesWatchRefs(remote: RemoteHostConfig, notes: Note[]): Promise<void> {
  const open = notes.filter((n) => n.status === "open");
  const sig = `${remote.id}:notes:${open.map((n) => `${n.id}:${n.text}:${n.url}:${n.remindAt}`).join("|")}`;
  if (lastPushedWatchKey.get(`${remote.id}:notes`) === sig) return Promise.resolve();
  lastPushedWatchKey.set(`${remote.id}:notes`, sig);
  return pushRemoteWatchRefs(remote, { notes: open }).catch(() => {
    lastPushedWatchKey.delete(`${remote.id}:notes`);
  });
}

export async function syncNotesToRemoteHost(notes?: Note[]): Promise<void> {
  const [appCfg, allNotes] = await Promise.all([
    loadAppConfig(),
    notes !== undefined ? Promise.resolve(notes) : loadNotes(),
  ]);
  const hostId = appCfg.processes.hosts.notes || "local";
  if (hostId === "" || hostId === "local") return;
  const remote = appCfg.remotes.find((r) => r.id === hostId && r.enabled);
  if (!remote) return;
  await pushNotesWatchRefs(remote, allNotes);
}

function syncWatchRefsToRemote(
  remote: RemoteHostConfig,
  procId: ManagedProcessId,
  report: InboxReport,
  notes: Note[]
): void {
  if (procId !== "slack" && procId !== "prs" && procId !== "notes") return;
  if (procId === "notes") {
    void pushNotesWatchRefs(remote, notes);
    return;
  }
  const sig = `${remote.id}:${procId}:${report.generatedAt ?? ""}:${report.items.length}`;
  if (lastPushedWatchKey.get(`${remote.id}:${procId}`) === sig) return;
  lastPushedWatchKey.set(`${remote.id}:${procId}`, sig);
  if (procId === "slack") {
    const slackUrls = report.items
      .filter((i) => i.source === "slack" && !i.id.startsWith("note:") && i.url !== "")
      .map((i) => i.url);
    void pushRemoteWatchRefs(remote, { slackUrls }).catch(() => {
      lastPushedWatchKey.delete(`${remote.id}:${procId}`);
    });
  } else {
    const prRefs = report.items
      .filter((i) => i.source === "pr" && !i.id.startsWith("note:") && i.url !== "")
      .map((i) => ({ url: i.url, fingerprint: i.fingerprint }));
    void pushRemoteWatchRefs(remote, { prRefs }).catch(() => {
      lastPushedWatchKey.delete(`${remote.id}:${procId}`);
    });
  }
}

interface FederatedInboxData {
  report: InboxReport;
  items: InboxItem[];
  remoteDecisions: Record<string, Decision>;
  autopilotNote: string | null;
  sourcesDown: { source: string; error: string }[];
}

async function fetchProcessSlice(
  procId: ManagedProcessId,
  hostId: string,
  remotes: RemoteHostConfig[],
  report: InboxReport,
  notes: Note[]
): Promise<{
  data: (ProcessInboxData & { decisions?: Record<string, unknown> }) | null;
  hostId?: string;
  hostName?: string;
  error?: { source: string; error: string };
}> {
  if (hostId === "" || hostId === "local") {
    const data = await processInboxData(procId).catch(() => null);
    return { data };
  }
  const remote = remotes.find((r) => r.id === hostId && r.enabled);
  if (!remote) {
    return {
      data: null,
      error: {
        source: `${PROCESS_SOURCE_LABEL[procId]} (${hostId})`,
        error: "Servidor remoto deshabilitado o eliminado",
      },
    };
  }
  syncWatchRefsToRemote(remote, procId, report, notes);
  try {
    const data = await fetchRemoteProcessInboxData(remote, procId);
    return { data, hostId: remote.id, hostName: remote.name };
  } catch (e) {
    return {
      data: null,
      error: {
        source: `${PROCESS_SOURCE_LABEL[procId]} (${remote.name})`,
        error: (e as Error).message,
      },
    };
  }
}

async function loadFederated(): Promise<FederatedInboxData> {
  const [cfg, report, notes] = await Promise.all([loadAppConfig(), loadReport(), loadNotes()]);
  const slices = await Promise.all(
    MANAGED_PROCESS_IDS.map((id) =>
      fetchProcessSlice(id, cfg.processes.hosts[id] || "local", cfg.remotes, report, notes)
    )
  );

  const byId = new Map(MANAGED_PROCESS_IDS.map((id, i) => [id, slices[i]]));
  const mentions: InboxItem[] = [];
  const remoteDecisions: Record<string, Decision> = {};
  const extraDown: { source: string; error: string }[] = [];
  let labelIndex = 1;

  for (const id of MANAGED_PROCESS_IDS) {
    const slice = byId.get(id)!;
    if (slice.error) extraDown.push(slice.error);
    if (!slice.data) continue;
    if (slice.hostId && slice.data.decisions) {
      Object.assign(remoteDecisions, sanitizeDecisionMap(slice.data.decisions));
    }
    for (const item of slice.data.items) {
      mentions.push({
        ...item,
        label: `C${labelIndex++}`,
        processId: id,
        ...(slice.hostId ? { hostId: slice.hostId, hostName: slice.hostName } : {}),
      });
    }
  }

  const handled = new Set<string>(byId.get("slack")?.data?.handled ?? []);
  const resolvedPrs: Record<string, HandledPr> = byId.get("prs")?.data?.handledPrs ?? {};
  const note = byId.get("mirror")?.data?.autopilotNote ?? null;

  // The board analyses the sprint itself; the routine's label-based autopilot list would contradict it.
  const boardAutopilot = note !== null;
  const covered = new Set(mentions.map(threadOf).filter((k) => k !== ""));
  const ids = new Set(mentions.map((m) => m.id));
  const answered = (i: InboxItem) => {
    const k = i.source === "slack" ? slackKeyOf(i.url) : null;
    return k !== null && handled.has(k.key);
  };
  const settledPr = (i: InboxItem) => i.source === "pr" && isPrHandled(i.url, i.fingerprint, resolvedPrs);
  const rest = report.items.filter(
    (i) =>
      (i.id.startsWith("note:") && !ids.has(i.id)) ||
      (!i.id.startsWith("note:") &&
        !(i.group !== "autopilot" && i.priority === "info") &&
        !ids.has(i.id) &&
        !covered.has(threadOf(i)) &&
        !answered(i) &&
        !settledPr(i) &&
        !(boardAutopilot && i.group === "autopilot"))
  );

  return {
    report,
    items: [...rest, ...mentions],
    remoteDecisions,
    autopilotNote: note,
    sourcesDown: [...report.sourcesDown, ...extraDown],
  };
}

export async function loadItems(): Promise<InboxItem[]> {
  return (await loadFederated()).items;
}

export const loadDecisions = () => readJson<Record<string, Decision>>(DECISIONS_FILE, {});

// A decision holds only while the item is the one it was taken on: new commits or a new
// reply change the fingerprint and bring the item back.
function statusOf(item: InboxItem, d: Decision | undefined, now: number): InboxStatus {
  if (d === undefined || d.fingerprint !== item.fingerprint) return "pending";
  if (d.status === "snoozed" && Date.parse(d.snoozeUntil) <= now) return "pending";
  return d.status;
}

function approvalOf(item: InboxItem, d: Decision | undefined) {
  const approved =
    d !== undefined &&
    d.fingerprint === item.fingerprint &&
    item.action !== null &&
    d.approvedFor === item.action.hash &&
    item.executed === null;
  return { approved, approvedText: approved ? d.approvedText : "" };
}

function sendingOf(item: InboxItem, d: Decision | undefined) {
  return { canSend: item.source === "slack" && targetOf(item.url) !== null, sent: d?.sent ?? null };
}

function prApprovalOf(item: InboxItem, d: Decision | undefined) {
  const executed =
    item.executed ??
    (item.source === "pr" && d?.prApproved !== undefined && d.fingerprint === item.fingerprint
      ? { at: d.prApproved.at, result: `Aprobado en ${d.prApproved.url}` }
      : null);
  let linkedPr: LinkedPr | null = null;
  if (item.source === "slack" && targetOf(item.url) !== null) {
    const ref = linkedPrFromItem(item);
    if (ref !== null) {
      const url = prUrlOf(ref);
      const approved =
        d?.prApproved !== undefined &&
        d.fingerprint === item.fingerprint &&
        d.prApproved.url.toLowerCase() === url.toLowerCase()
          ? d.prApproved
          : undefined;
      linkedPr = { repo: ref.repo, number: ref.number, url, ...(approved ? { approved } : {}) };
    }
  }
  return {
    canApprove: item.source === "pr" && prRefOf(item.url) !== null,
    linkedPr,
    executed,
  };
}

const NOTE_STATUS: Record<Note["status"], InboxStatus> = { open: "pending", done: "done", dismissed: "dismissed" };

// Until the routine picks a note up, the board shows it as you wrote it; once it does, its
// item in inbox.json replaces that, so the summary and the proposed reply show up too.
function noteView(note: Note, label: string, enriched: InboxItem | undefined, d: Decision | undefined): InboxView {
  const base: InboxItem = enriched ?? {
    id: NOTE_PREFIX + note.id,
    label,
    source: note.source,
    priority: "orange",
    now: false,
    title: note.text !== "" ? note.text : note.url,
    hint: note.url !== "" ? note.url : "Nota propia",
    where: note.ref,
    who: "",
    since: note.createdAt,
    url: note.url,
    fingerprint: note.createdAt,
    summary: "",
    suggestion: "",
    findings: [],
    action: null,
    executed: null,
  };
  const status = note.status === "open" && enriched?.resolved === true ? "done" : NOTE_STATUS[note.status];
  return {
    ...base,
    label,
    ...approvalOf(base, d),
    ...sendingOf(base, d),
    ...prApprovalOf(base, d),
    status,
    pinned: true,
    remindAt: note.remindAt,
    noteText: note.text,
  };
}

function closedToday(note: Note): boolean {
  return note.status === "open" || new Date(note.closedAt).toDateString() === new Date().toDateString();
}

const VALID_INBOX_STATUSES = new Set<InboxStatus>(["pending", "done", "dismissed", "snoozed"]);

function isValidDecision(value: unknown): value is Decision {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Partial<Decision>;
  return (
    typeof d.status === "string" &&
    VALID_INBOX_STATUSES.has(d.status as InboxStatus) &&
    typeof d.fingerprint === "string" &&
    typeof d.at === "string"
  );
}

export function sanitizeDecisionMap(rawMap: Record<string, unknown>): Record<string, Decision> {
  const out: Record<string, Decision> = {};
  for (const [id, raw] of Object.entries(rawMap)) {
    if (!id || !isValidDecision(raw)) continue;
    out[id] = {
      status: raw.status,
      fingerprint: raw.fingerprint,
      at: raw.at,
      snoozeUntil: typeof raw.snoozeUntil === "string" ? raw.snoozeUntil : "",
      approvedFor: typeof raw.approvedFor === "string" ? raw.approvedFor : "",
      approvedText: typeof raw.approvedText === "string" ? raw.approvedText : "",
      ...(raw.sent !== undefined ? { sent: raw.sent } : {}),
      ...(raw.prApproved !== undefined ? { prApproved: raw.prApproved } : {}),
    };
  }
  return out;
}

export function pickDecisionsForItems(
  all: Record<string, Decision>,
  items: Pick<InboxItem, "id">[]
): Record<string, Decision> {
  const out: Record<string, Decision> = {};
  for (const item of items) {
    const d = all[item.id];
    if (d !== undefined) out[item.id] = d;
  }
  return out;
}

export async function decisionsForItems(items: Pick<InboxItem, "id">[]): Promise<Record<string, Decision>> {
  const all = await loadDecisions();
  return pickDecisionsForItems(all, items);
}

export async function decisionsForProcess(id: ManagedProcessId): Promise<Record<string, Decision>> {
  const data = await processInboxData(id).catch(() => null);
  if (!data) return {};
  return decisionsForItems(data.items);
}

export async function importProcessDecisions(incoming: Record<string, unknown>): Promise<void> {
  const clean = sanitizeDecisionMap(incoming);
  if (Object.keys(clean).length === 0) return;
  const all = await loadDecisions();
  Object.assign(all, clean);
  await writeDecisions(all);
}

// The host running the process owns the truth for its items' decisions.
export function resolveDecisionForItem(
  item: Pick<InboxItem, "id" | "hostId">,
  localDecisions: Record<string, Decision>,
  remoteDecisions: Record<string, Decision>
): Decision | undefined {
  return item.hostId ? remoteDecisions[item.id] : localDecisions[item.id];
}

export async function inboxView(): Promise<{ report: Omit<InboxReport, "items">; items: InboxView[] }> {
  const [fed, localDecisions, notes] = await Promise.all([
    loadFederated(),
    loadDecisions(),
    loadNotes(),
  ]);
  const { items: _routineItems, ...report } = fed.report;
  const items = fed.items;
  const now = Date.now();
  const enriched = new Map(items.filter((i) => i.id.startsWith(NOTE_PREFIX)).map((i) => [i.id, i]));
  const pinned = notes
    .filter(closedToday)
    .map((note, n) =>
      noteView(note, `N${n + 1}`, enriched.get(NOTE_PREFIX + note.id), localDecisions[NOTE_PREFIX + note.id])
    );
  const regular = items
    .filter((i) => !i.id.startsWith(NOTE_PREFIX))
    .map((item) => {
      const d = resolveDecisionForItem(item, localDecisions, fed.remoteDecisions);
      return {
        ...item,
        ...approvalOf(item, d),
        ...sendingOf(item, d),
        ...prApprovalOf(item, d),
        status: statusOf(item, d, now),
        pinned: false,
        remindAt: "",
        noteText: "",
      };
    });
  const shown = {
    ...report,
    sourcesDown: fed.sourcesDown,
    notes: fed.autopilotNote === null ? report.notes : { ...report.notes, autopilot: fed.autopilotNote },
  };
  return { report: shown, items: [...pinned, ...regular] };
}

function tomorrowMorning(): string {
  const t = new Date();
  t.setDate(t.getDate() + 1);
  t.setHours(9, 0, 0, 0);
  return t.toISOString();
}

export interface DecisionPatch {
  status?: InboxStatus;
  approve?: boolean;
  text?: string;
}

const NOTE_PATCH: Record<InboxStatus, "open" | "done" | "dismissed"> = {
  pending: "open",
  done: "done",
  dismissed: "dismissed",
  snoozed: "open",
};

export interface RemoteDecisionWrite {
  patch?: DecisionPatch;
  fingerprint?: string;
  sent?: Sent;
  prApproved?: PrApproved;
  keepPending?: boolean;
}

async function resolveOwnerRemote(hostId: string | undefined): Promise<RemoteHostConfig | null> {
  if (!hostId || hostId === "local") return null;
  const appCfg = await loadAppConfig();
  return appCfg.remotes.find((r) => r.id === hostId && r.enabled) ?? null;
}

export async function applyLocalDecision(
  id: string,
  req: RemoteDecisionWrite
): Promise<Decision | null> {
  const localItems = await loadItems();
  const item = localItems.find((i) => i.id === id);
  const fingerprint = item?.fingerprint ?? req.fingerprint ?? "";
  if (item === undefined && fingerprint === "") return null;

  const all = await loadDecisions();
  const prev = all[id];
  const base: Decision =
    prev !== undefined && prev.fingerprint === fingerprint
      ? prev
      : { status: "pending", fingerprint, at: "", snoozeUntil: "", approvedFor: "", approvedText: "" };
  const next: Decision = { ...base, fingerprint, at: new Date().toISOString() };
  const patch = req.patch;
  if (patch?.status !== undefined) {
    next.status = patch.status;
    next.snoozeUntil = patch.status === "snoozed" ? tomorrowMorning() : "";
  }
  if (patch?.approve !== undefined && item?.action !== null && item?.action !== undefined) {
    next.approvedFor = patch.approve ? item.action.hash : "";
    next.approvedText = patch.approve ? (patch.text ?? item.action.text) : "";
  }
  if (req.sent !== undefined) {
    next.status = "done";
    next.at = req.sent.at || next.at;
    next.sent = req.sent;
  }
  if (req.prApproved !== undefined) {
    if (!req.keepPending) next.status = "done";
    next.at = req.prApproved.at || next.at;
    next.prApproved = req.prApproved;
  }
  all[id] = next;
  await writeDecisions(all);
  return next;
}

export async function saveDecision(id: string, patch: DecisionPatch): Promise<unknown> {
  if (id.startsWith(NOTE_PREFIX) && patch.status !== undefined) {
    const updated = await updateNote(id.slice(NOTE_PREFIX.length), {
      status: NOTE_PATCH[patch.status],
      ...(patch.status === "snoozed" ? { remindAt: tomorrowMorning() } : {}),
    });
    if (updated !== null) void syncNotesToRemoteHost().catch(() => {});
    return updated;
  }
  const item = (await loadItems()).find((i) => i.id === id);
  if (item === undefined) return null;

  // Route the write directly to the host running this item's process (single source of truth).
  const remote = await resolveOwnerRemote(item.hostId);
  if (remote !== null) {
    return proxyRemoteInboxDecision<Decision>(remote, id, {
      patch,
      fingerprint: item.fingerprint,
    });
  }

  return applyLocalDecision(id, { patch, fingerprint: item.fingerprint });
}

async function writeDecisions(all: Record<string, Decision>): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = DECISIONS_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(all, null, 2) + "\n");
  await fs.rename(tmp, DECISIONS_FILE);
}

export async function findItem(id: string): Promise<InboxView | undefined> {
  return (await inboxView()).items.find((i) => i.id === id);
}

// Sending is the answer, so the item closes with it; the routine sees `sent` and stops asking.
export async function recordSent(item: InboxView, sent: Sent): Promise<void> {
  const remote = await resolveOwnerRemote(item.hostId);
  if (remote !== null) {
    await proxyRemoteInboxDecision(remote, item.id, {
      patch: { status: "done" },
      fingerprint: item.fingerprint,
      sent,
    });
    return;
  }
  await applyLocalDecision(item.id, {
    patch: { status: "done" },
    fingerprint: item.fingerprint,
    sent,
  });
}

// Approving a PR directly on GitHub closes it for the current fingerprint; a new commit brings it back.
// When approving a PR linked from a Slack item (`keepPending: true`), we record the approval without
// closing the Slack item so the user's Slack reply still goes out (or can be retried if Slack fails).
export async function recordPrApproved(
  item: InboxView,
  prApproved: PrApproved,
  opts: { keepPending?: boolean } = {}
): Promise<void> {
  const keepPending = opts.keepPending === true;
  const remote = await resolveOwnerRemote(item.hostId);
  if (remote !== null) {
    await proxyRemoteInboxDecision(remote, item.id, {
      ...(keepPending ? {} : { patch: { status: "done" } }),
      fingerprint: item.fingerprint,
      prApproved,
      ...(keepPending ? { keepPending: true } : {}),
    });
    return;
  }
  await applyLocalDecision(item.id, {
    ...(keepPending ? {} : { patch: { status: "done" } }),
    fingerprint: item.fingerprint,
    prApproved,
    ...(keepPending ? { keepPending: true } : {}),
  });
}
