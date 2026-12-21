import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getProcesses,
  getProcessThreadLog,
  retryProcessThread,
  runProcess,
  saveProcessConfig,
  switchProcessHost,
} from "./api";
import { ago, clock } from "./format";
import type {
  HubHostInfo,
  HubProcessesOverview,
  HubProcessView,
  ManagedProcessId,
  MentionRun,
  MentionsConfig,
  MentionThreadStatus,
  ProcessScheduleConfig,
} from "./types";

const POLL_MS = 5000;

const THREAD_STATUS: Record<MentionThreadStatus, string> = {
  queued: "En cola",
  running: "Analizando",
  done: "Analizado",
  failed: "Falló",
};

const DAY_BUTTONS: { day: number; short: string; name: string }[] = [
  { day: 1, short: "L", name: "Lunes" },
  { day: 2, short: "M", name: "Martes" },
  { day: 3, short: "X", name: "Miércoles" },
  { day: 4, short: "J", name: "Jueves" },
  { day: 5, short: "V", name: "Viernes" },
  { day: 6, short: "S", name: "Sábado" },
  { day: 0, short: "D", name: "Domingo" },
];

const WEEKDAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

type SubTab = "config" | "activity";
type ThreadFilter = "all" | MentionThreadStatus;

interface ProcessDraft {
  intervalVal: string; // minutes for mirror/mail, seconds for slack/prs/notes
  fromHour: string;
  toHour: string;
  days: number[];
  maxConcurrent: string;
  maxBudgetUsd: string;
  maxDailyUsd: string;
  sessionTimeoutMin: string;
  cwd: string;
  claudeBin: string;
  ignoredChannels: string[];
  ignoredUsers: string[];
  includeDms: boolean;
  extraInstructions: string;
  prRepoOwner: string;
  prBaseBranch: string;
  prMaxLinksPerMessage: string;
  prReviewRequestedEnabled: boolean;
  prMaxReviewsPerTick: string;
  prReviewSkill: string;
  issueQuery: string;
  mirrorBin: string;
  mirrorUpdatesEnabled: boolean;
  mirrorDueWindowDays: string;
  mailLookbackDays: string;
  mailIgnoredSenders: string[];
}

interface FieldErrors {
  intervalVal?: string;
  fromHour?: string;
  toHour?: string;
  days?: string;
  maxConcurrent?: string;
  maxBudgetUsd?: string;
  maxDailyUsd?: string;
  sessionTimeoutMin?: string;
  prMaxLinksPerMessage?: string;
  prMaxReviewsPerTick?: string;
  mirrorDueWindowDays?: string;
  mailLookbackDays?: string;
}

const usesMinutes = (id: ManagedProcessId) => id === "mirror" || id === "mail";

const NO_AUTOFILL = {
  autoComplete: "off",
  spellCheck: false,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
} as const;

function parseNumeric(raw: string): number {
  const cleaned = raw.trim().replace(/^\$/, "").replace(/\s+/g, "").replace(",", ".");
  if (cleaned === "") return Number.NaN;
  return Number(cleaned);
}

function roundUsd(n: number): number {
  return Math.round(n * 100) / 100;
}

function formatUsd(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

function formatHour(h: number): string {
  return `${String(h).padStart(2, "0")}:00`;
}

function formatDays(days: number[]): string {
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length === 7) return "todos los días";
  if (sorted.length === 5 && WEEKDAYS.every((d, i) => sorted[i] === d)) return "lun a vie";
  if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) return "fines de semana";
  const order = [1, 2, 3, 4, 5, 6, 0];
  const labels: Record<number, string> = { 1: "lun", 2: "mar", 3: "mié", 4: "jue", 5: "vie", 6: "sáb", 0: "dom" };
  return order.filter((d) => sorted.includes(d)).map((d) => labels[d]).join(", ");
}

function formatInterval(sec: number): string {
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60} min`;
  return `${sec}s`;
}

function sameNumList(a: number[], b: number[]): boolean {
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function sameStringList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function mergeTags(existing: string[], raw: string): string[] {
  const parts = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return existing;
  const out = [...existing];
  const seen = new Set(existing.map((s) => s.toLowerCase()));
  for (const p of parts) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function runLine(r: MentionRun): string {
  if (r.trigger === "session") {
    const f = r.finished[0];
    return f === undefined ? "sesión terminada" : `sesión ${f.key} → ${f.status}${f.error ? ` (${f.error})` : ""}`;
  }
  if (r.error !== "") return `error: ${r.error}`;
  const parts = [`${r.found} nuevas`];
  if (r.queued.length > 0) parts.push(`${r.queued.length} en cola`);
  if (r.updated.length > 0) parts.push(`${r.updated.length} actualizadas`);
  if (r.skipped.length > 0) parts.push(`${r.skipped.length} descartadas`);
  if (r.launched.length > 0) parts.push(`${r.launched.length} sesiones lanzadas`);
  return parts.join(" · ");
}

function stateOf(p: HubProcessView): { kind: "on" | "warn" | "err" | "off"; label: string } {
  if (!p.hostOnline) return { kind: "err", label: "Nodo offline" };
  if (!p.configured) return { kind: "err", label: "Falta config" };
  if (p.ticking || p.running > 0) return { kind: "on", label: p.ticking ? "Corriendo…" : `Analizando (${p.running})` };
  if (p.paused) return { kind: "off", label: "Pausado" };
  if (!p.inSchedule) return { kind: "warn", label: "Fuera de horario" };
  return { kind: "on", label: "Automático" };
}

function draftFromProcess(p: HubProcessView): ProcessDraft {
  const c = p.config;
  const s = p.schedule;
  return {
    intervalVal: usesMinutes(p.id) ? String(Math.max(1, Math.round(s.intervalSec / 60))) : String(s.intervalSec),
    fromHour: String(s.fromHour),
    toHour: String(s.toHour),
    days: [...s.days],
    maxConcurrent: String(c.maxConcurrent),
    maxBudgetUsd: String(c.maxBudgetUsd),
    maxDailyUsd: String(c.maxDailyUsd),
    sessionTimeoutMin: String(c.sessionTimeoutMin),
    cwd: c.cwd,
    claudeBin: c.claudeBin,
    ignoredChannels: [...c.ignoredChannels],
    ignoredUsers: [...c.ignoredUsers],
    includeDms: c.includeDms !== false,
    extraInstructions: c.extraInstructions,
    prRepoOwner: c.prRepoOwner,
    prBaseBranch: c.prBaseBranch ?? "master",
    prMaxLinksPerMessage: String(c.prMaxLinksPerMessage),
    prReviewRequestedEnabled: c.prReviewRequestedEnabled !== false,
    prMaxReviewsPerTick: String(c.prMaxReviewsPerTick ?? 3),
    prReviewSkill: c.prReviewSkill,
    issueQuery: c.issueQuery,
    mirrorBin: c.mirrorBin,
    mirrorUpdatesEnabled: c.mirrorUpdatesEnabled !== false,
    mirrorDueWindowDays: String(c.mirrorDueWindowDays ?? 14),
    mailLookbackDays: String(c.mailLookbackDays ?? 3),
    mailIgnoredSenders: [...(c.mailIgnoredSenders ?? [])],
  };
}

function validateProcessDraft(
  id: ManagedProcessId,
  d: ProcessDraft
): {
  errors: FieldErrors;
  schedule: Partial<ProcessScheduleConfig> | null;
  mentions: Partial<MentionsConfig> | null;
} {
  const errors: FieldErrors = {};
  const intervalNum = parseNumeric(d.intervalVal);
  if (usesMinutes(id)) {
    if (!Number.isFinite(intervalNum) || intervalNum < 1) errors.intervalVal = "Mínimo 1 min";
  } else if (id === "notes") {
    if (!Number.isFinite(intervalNum) || intervalNum < 30) errors.intervalVal = "Mínimo 30 seg";
  } else {
    if (!Number.isFinite(intervalNum) || intervalNum < 15) errors.intervalVal = "Mínimo 15 seg";
  }

  const fromHour = parseNumeric(d.fromHour);
  if (!Number.isFinite(fromHour) || !Number.isInteger(fromHour) || fromHour < 0 || fromHour > 23) {
    errors.fromHour = "0 a 23";
  }
  const toHour = parseNumeric(d.toHour);
  if (!Number.isFinite(toHour) || !Number.isInteger(toHour) || toHour < 1 || toHour > 24) {
    errors.toHour = "1 a 24";
  }
  if (errors.fromHour === undefined && errors.toHour === undefined && fromHour >= toHour) {
    errors.toHour = "Mayor a «Desde»";
  }
  if (d.days.length === 0) errors.days = "Elegí al menos un día";

  const maxConcurrent = parseNumeric(d.maxConcurrent);
  if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 20) {
    errors.maxConcurrent = "Entre 1 y 20";
  }
  const maxBudgetUsd = parseNumeric(d.maxBudgetUsd);
  if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0.1) errors.maxBudgetUsd = "Mínimo $0.10";
  const maxDailyUsd = parseNumeric(d.maxDailyUsd);
  if (!Number.isFinite(maxDailyUsd) || maxDailyUsd < 0) errors.maxDailyUsd = "Debe ser ≥ 0";
  const sessionTimeoutMin = parseNumeric(d.sessionTimeoutMin);
  if (!Number.isFinite(sessionTimeoutMin) || sessionTimeoutMin < 1) errors.sessionTimeoutMin = "Mínimo 1 min";

  const prMaxLinks = parseNumeric(d.prMaxLinksPerMessage);
  const prMaxReviews = parseNumeric(d.prMaxReviewsPerTick);
  if (id === "prs") {
    if (!Number.isFinite(prMaxLinks) || prMaxLinks < 1) errors.prMaxLinksPerMessage = "Mínimo 1";
    if (!Number.isFinite(prMaxReviews) || prMaxReviews < 1 || prMaxReviews > 20) {
      errors.prMaxReviewsPerTick = "Entre 1 y 20";
    }
  }
  const mirrorDueDays = parseNumeric(d.mirrorDueWindowDays);
  if (id === "mirror" && (!Number.isFinite(mirrorDueDays) || mirrorDueDays < 1 || mirrorDueDays > 90)) {
    errors.mirrorDueWindowDays = "1 a 90 días";
  }
  const mailLookback = parseNumeric(d.mailLookbackDays);
  if (id === "mail" && (!Number.isFinite(mailLookback) || mailLookback < 1 || mailLookback > 14)) {
    errors.mailLookbackDays = "1 a 14 días";
  }

  if (Object.keys(errors).length > 0) return { errors, schedule: null, mentions: null };

  const intervalSec = usesMinutes(id) ? Math.round(intervalNum) * 60 : Math.round(intervalNum);
  const mentions: Partial<MentionsConfig> = {
    maxConcurrent: Math.round(maxConcurrent),
    maxBudgetUsd: roundUsd(maxBudgetUsd),
    maxDailyUsd: roundUsd(maxDailyUsd),
    sessionTimeoutMin: Math.round(sessionTimeoutMin),
    cwd: d.cwd.trim(),
    claudeBin: d.claudeBin.trim(),
    extraInstructions: d.extraInstructions,
    ...(id === "slack"
      ? {
          ignoredChannels: d.ignoredChannels,
          ignoredUsers: d.ignoredUsers,
          includeDms: d.includeDms,
        }
      : {}),
    ...(id === "prs"
      ? {
          prRepoOwner: d.prRepoOwner.trim(),
          prBaseBranch: d.prBaseBranch.trim(),
          prMaxLinksPerMessage: Math.round(prMaxLinks),
          prReviewRequestedEnabled: d.prReviewRequestedEnabled,
          prMaxReviewsPerTick: Math.round(prMaxReviews),
          prReviewSkill: d.prReviewSkill.trim(),
        }
      : {}),
    ...(id === "mirror"
      ? {
          issueQuery: d.issueQuery.trim(),
          mirrorBin: d.mirrorBin.trim(),
          mirrorUpdatesEnabled: d.mirrorUpdatesEnabled,
          mirrorDueWindowDays: Math.round(mirrorDueDays),
        }
      : {}),
    ...(id === "mail"
      ? {
          mailLookbackDays: Math.round(mailLookback),
          mailIgnoredSenders: d.mailIgnoredSenders,
        }
      : {}),
  };

  return {
    errors,
    schedule: {
      intervalSec,
      fromHour: Math.round(fromHour),
      toHour: Math.round(toHour),
      days: [...d.days].sort((a, b) => a - b),
    },
    mentions,
  };
}

function isProcessDraftDirty(
  p: HubProcessView,
  d: ProcessDraft,
  pendingChannels: string,
  pendingUsers: string,
  pendingSenders: string
): boolean {
  if (p.id === "slack" && (pendingChannels.trim() !== "" || pendingUsers.trim() !== "")) return true;
  if (p.id === "mail" && pendingSenders.trim() !== "") return true;
  const base = draftFromProcess(p);
  const numDiff = (a: string, b: string, usd = false) => {
    const na = parseNumeric(a);
    const nb = parseNumeric(b);
    if (!Number.isFinite(na)) return true;
    return (usd ? roundUsd(na) : Math.round(na)) !== (usd ? roundUsd(nb) : Math.round(nb));
  };
  return (
    numDiff(d.intervalVal, base.intervalVal) ||
    numDiff(d.fromHour, base.fromHour) ||
    numDiff(d.toHour, base.toHour) ||
    !sameNumList(d.days, base.days) ||
    numDiff(d.maxConcurrent, base.maxConcurrent) ||
    numDiff(d.maxBudgetUsd, base.maxBudgetUsd, true) ||
    numDiff(d.maxDailyUsd, base.maxDailyUsd, true) ||
    numDiff(d.sessionTimeoutMin, base.sessionTimeoutMin) ||
    d.cwd.trim() !== base.cwd.trim() ||
    d.claudeBin.trim() !== base.claudeBin.trim() ||
    d.extraInstructions !== base.extraInstructions ||
    (p.id === "slack" &&
      (d.includeDms !== base.includeDms ||
        !sameStringList(d.ignoredChannels, base.ignoredChannels) ||
        !sameStringList(d.ignoredUsers, base.ignoredUsers))) ||
    (p.id === "prs" &&
      (d.prRepoOwner.trim() !== base.prRepoOwner.trim() ||
        d.prBaseBranch.trim() !== base.prBaseBranch.trim() ||
        d.prReviewRequestedEnabled !== base.prReviewRequestedEnabled ||
        numDiff(d.prMaxReviewsPerTick, base.prMaxReviewsPerTick) ||
        numDiff(d.prMaxLinksPerMessage, base.prMaxLinksPerMessage) ||
        d.prReviewSkill.trim() !== base.prReviewSkill.trim())) ||
    (p.id === "mirror" &&
      (d.issueQuery.trim() !== base.issueQuery.trim() ||
        d.mirrorBin.trim() !== base.mirrorBin.trim() ||
        d.mirrorUpdatesEnabled !== base.mirrorUpdatesEnabled ||
        numDiff(d.mirrorDueWindowDays, base.mirrorDueWindowDays))) ||
    (p.id === "mail" &&
      (numDiff(d.mailLookbackDays, base.mailLookbackDays) ||
        !sameStringList(d.mailIgnoredSenders, base.mailIgnoredSenders)))
  );
}

function MetricInput({
  id,
  label,
  hint,
  value,
  onChange,
  prefix,
  suffix,
  decimal = false,
  textMode = false,
  error,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
  prefix?: string;
  suffix?: string;
  decimal?: boolean;
  textMode?: boolean;
  error?: string;
}) {
  return (
    <div className={`mn-f${error ? " invalid" : ""}`}>
      <label htmlFor={id} className="mn-flabel">
        {label}
      </label>
      <div className="mn-inputbox">
        {prefix && <span className="mn-affix pre">{prefix}</span>}
        <input
          id={id}
          name={id}
          type="text"
          inputMode={textMode ? "text" : decimal ? "decimal" : "numeric"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error !== undefined}
          {...NO_AUTOFILL}
        />
        {suffix && <span className="mn-affix suf">{suffix}</span>}
      </div>
      {error ? <span className="mn-ferr">{error}</span> : hint ? <span className="mn-fhint">{hint}</span> : null}
    </div>
  );
}

function TagListEditor({
  id,
  label,
  hint,
  placeholder,
  prefix,
  items,
  pending,
  onPendingChange,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  placeholder: string;
  prefix?: string;
  items: string[];
  pending: string;
  onPendingChange: (v: string) => void;
  onChange: (next: string[]) => void;
}) {
  const commitPending = () => {
    if (pending.trim() === "") return;
    onChange(mergeTags(items, pending));
    onPendingChange("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      if (pending.trim() !== "") {
        e.preventDefault();
        commitPending();
      }
    } else if (e.key === "Backspace" && pending === "" && items.length > 0) {
      onChange(items.slice(0, -1));
    }
  };

  return (
    <div className="mn-f">
      <label htmlFor={id} className="mn-flabel">
        {label}
      </label>
      <div className="mn-tags-box">
        {items.length > 0 && (
          <div className="mn-tags">
            {items.map((item, idx) => (
              <span key={`${item}-${idx}`} className="mn-tag mono">
                <span>
                  {prefix ?? ""}
                  {item}
                </span>
                <button
                  type="button"
                  className="mn-tag-x"
                  onClick={() => onChange(items.filter((_, i) => i !== idx))}
                  aria-label={`Quitar ${item}`}
                  title="Quitar"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="mn-tags-add">
          <input
            id={id}
            name={id}
            type="text"
            value={pending}
            placeholder={placeholder}
            onChange={(e) => {
              const val = e.target.value;
              if (val.includes(",")) {
                onChange(mergeTags(items, val));
                onPendingChange("");
              } else {
                onPendingChange(val);
              }
            }}
            onKeyDown={onKeyDown}
            onBlur={commitPending}
            {...NO_AUTOFILL}
          />
          {pending.trim() !== "" && (
            <button type="button" className="mini-btn" onMouseDown={(e) => e.preventDefault()} onClick={commitPending}>
              Agregar
            </button>
          )}
        </div>
      </div>
      <span className="mn-fhint">{hint}</span>
    </div>
  );
}

export function ProcessesPanel({ onOpenCredentials }: { onOpenCredentials?: () => void } = {}) {
  const [overview, setOverview] = useState<HubProcessesOverview | null>(null);
  const [selectedId, setSelectedId] = useState<ManagedProcessId>("slack");
  const [subTab, setSubTab] = useState<SubTab>("config");
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("all");
  const [draft, setDraft] = useState<ProcessDraft | null>(null);
  const [pendingChannels, setPendingChannels] = useState("");
  const [pendingUsers, setPendingUsers] = useState("");
  const [pendingSenders, setPendingSenders] = useState("");

  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyProc, setBusyProc] = useState<string>("");
  const [switchingTo, setSwitchingTo] = useState<string>("");
  const [switchBlocked, setSwitchBlocked] = useState<{
    hostId: string;
    hostName: string;
    error: string;
  } | null>(null);
  const [showPreflight, setShowPreflight] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [log, setLog] = useState<{ key: string; text: string } | null>(null);

  const reqSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const selectedIdRef = useRef<ManagedProcessId>(selectedId);
  selectedIdRef.current = selectedId;
  const feedbackTimerRef = useRef<number | null>(null);

  const flashFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setFeedback(""), 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  const load = useCallback(() => {
    const seq = ++reqSeqRef.current;
    getProcesses()
      .then((d) => {
        if (seq !== reqSeqRef.current) return;
        setOverview(d);
        setError("");
        const curProc = d.processes.find((p) => p.id === selectedIdRef.current) ?? d.processes[0];
        if (curProc) {
          setDraft((prev) => (prev === null || !dirtyRef.current ? draftFromProcess(curProc) : prev));
        }
      })
      .catch((e) => {
        if (seq !== reqSeqRef.current) return;
        setError((e as Error).message);
      });
  }, []);

  useEffect(() => {
    load();
    const t = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const selected = useMemo(
    () => overview?.processes.find((p) => p.id === selectedId) ?? overview?.processes[0] ?? null,
    [overview, selectedId]
  );

  const selectProcess = (id: ManagedProcessId) => {
    if (id === selectedId) return;
    setSelectedId(id);
    setPendingChannels("");
    setPendingUsers("");
    setPendingSenders("");
    setSwitchBlocked(null);
    setLog(null);
    setOpenRun(null);
    setError("");
    const nextProc = overview?.processes.find((p) => p.id === id);
    if (nextProc) setDraft(draftFromProcess(nextProc));
  };

  const dirty = useMemo(() => {
    if (!selected || !draft) return false;
    return isProcessDraftDirty(selected, draft, pendingChannels, pendingUsers, pendingSenders);
  }, [selected, draft, pendingChannels, pendingUsers, pendingSenders]);

  dirtyRef.current = dirty;

  const validation = useMemo(() => {
    if (!selected || !draft) return { errors: {} as FieldErrors, schedule: null, mentions: null };
    return validateProcessDraft(selected.id, draft);
  }, [selected, draft]);

  const handleSave = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      if (!selected || !draft || saving) return;

      const nextDraft: ProcessDraft = {
        ...draft,
        ignoredChannels: mergeTags(draft.ignoredChannels, pendingChannels),
        ignoredUsers: mergeTags(draft.ignoredUsers, pendingUsers),
        mailIgnoredSenders: mergeTags(draft.mailIgnoredSenders, pendingSenders),
      };
      setDraft(nextDraft);
      setPendingChannels("");
      setPendingUsers("");
      setPendingSenders("");

      const check = validateProcessDraft(selected.id, nextDraft);
      if (!check.schedule || !check.mentions) {
        setError("Revisá los campos marcados antes de guardar.");
        return;
      }

      setSaving(true);
      setError("");
      try {
        reqSeqRef.current++;
        await saveProcessConfig(selected.id, {
          schedule: check.schedule,
          mentions: check.mentions,
        });
        dirtyRef.current = false;
        flashFeedback(`Configuración de ${selected.shortName} guardada en ${selected.hostName}`);
        load();
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setSaving(false);
      }
    },
    [selected, draft, saving, pendingChannels, pendingUsers, pendingSenders, flashFeedback, load]
  );

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && subTab === "config" && dirty) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [subTab, dirty, handleSave]);

  const handleToggleEnabled = async (proc: HubProcessView) => {
    if (busyProc) return;
    setBusyProc(`toggle:${proc.id}`);
    setError("");
    try {
      reqSeqRef.current++;
      const next = !proc.schedule.enabled;
      await saveProcessConfig(proc.id, { schedule: { enabled: next } });
      flashFeedback(next ? `${proc.shortName} activado en ${proc.hostName}` : `${proc.shortName} en pausa`);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyProc("");
    }
  };

  const handleRunNow = async (proc: HubProcessView) => {
    if (busyProc) return;
    setBusyProc(`run:${proc.id}`);
    setError("");
    try {
      await runProcess(proc.id);
      flashFeedback(`Corrida manual de ${proc.shortName} completada`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyProc("");
      load();
    }
  };

  const handleSwitchHost = async (proc: HubProcessView, target: HubHostInfo, force = false) => {
    if (target.id === proc.hostId || switchingTo) return;
    setSwitchingTo(target.id);
    setSwitchBlocked(null);
    setError("");
    try {
      reqSeqRef.current++;
      const nextOverview = await switchProcessHost(proc.id, target.id, force);
      setOverview(nextOverview);
      const updated = nextOverview.processes.find((p) => p.id === proc.id);
      if (updated) {
        dirtyRef.current = false;
        setDraft(draftFromProcess(updated));
      }
      flashFeedback(`${proc.shortName} ahora corre en ${target.name}`);
    } catch (e) {
      const msg = (e as Error).message;
      if (!force && msg.includes("Faltan requisitos")) {
        setSwitchBlocked({ hostId: target.id, hostName: target.name, error: msg });
      } else {
        setError(msg);
      }
    } finally {
      setSwitchingTo("");
    }
  };

  const handleShowLog = async (proc: HubProcessView, key: string) => {
    if (log?.key === key) {
      setLog(null);
      return;
    }
    try {
      const { log: text } = await getProcessThreadLog(proc.id, key);
      setLog({ key, text: text === "" ? "(sin log todavía)" : text });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const toggleDay = (day: number) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const has = prev.days.includes(day);
      const next = has ? prev.days.filter((d) => d !== day) : [...prev.days, day].sort((a, b) => a - b);
      return { ...prev, days: next };
    });
  };

  if (overview === null || selected === null || draft === null) {
    return (
      <div className="set-section">
        <div className="set-head">
          <h2>Procesos de Bandeja</h2>
          <p className="sub">{error !== "" ? `No se pudo leer el estado: ${error}` : "Cargando procesos…"}</p>
        </div>
      </div>
    );
  }

  const selState = stateOf(selected);
  const lastRun = selected.runs.find((r) => r.trigger !== "session");
  const lastAt = selected.lastTickAt !== "" ? selected.lastTickAt : lastRun?.at ?? "";
  const capHit = selected.config.maxDailyUsd > 0 && selected.hostSpentToday >= selected.config.maxDailyUsd;
  const spendPct =
    selected.config.maxDailyUsd > 0
      ? Math.min(100, (selected.hostSpentToday / selected.config.maxDailyUsd) * 100)
      : 0;

  const preflightErrors = selected.preflight.checks.filter((c) => !c.ok && c.severity === "error");
  const preflightWarns = selected.preflight.checks.filter((c) => !c.ok && c.severity === "warn");

  const threadCounts: Record<ThreadFilter, number> = {
    all: selected.threads.length,
    queued: selected.threads.filter((t) => t.status === "queued").length,
    running: selected.threads.filter((t) => t.status === "running").length,
    failed: selected.threads.filter((t) => t.status === "failed").length,
    done: selected.threads.filter((t) => t.status === "done").length,
  };
  const visibleThreads = (
    threadFilter === "all" ? selected.threads : selected.threads.filter((t) => t.status === threadFilter)
  ).slice(0, 25);

  const patchDraft = <K extends keyof ProcessDraft>(key: K, val: ProcessDraft[K]) => {
    setDraft((prev) => (prev === null ? prev : { ...prev, [key]: val }));
  };

  const parsedInterval = parseNumeric(draft.intervalVal);
  const parsedFrom = parseNumeric(draft.fromHour);
  const parsedTo = parseNumeric(draft.toHour);
  const scheduleSummary =
    Number.isFinite(parsedInterval) &&
    Number.isFinite(parsedFrom) &&
    Number.isFinite(parsedTo) &&
    parsedFrom < parsedTo &&
    draft.days.length > 0
      ? `Corre cada ${usesMinutes(selected.id) ? `${Math.round(parsedInterval)} min` : `${Math.round(parsedInterval)}s`} · ${formatDays(draft.days)} de ${formatHour(Math.round(parsedFrom))} a ${formatHour(Math.round(parsedTo))}`
      : "";

  return (
    <div className="mentions">
      <div className="set-head">
        <div className="set-head-row">
          <h2>Procesos de Bandeja</h2>
          {feedback !== "" && <span className="mn-saved-pill">{feedback}</span>}
        </div>
        <p className="sub">
          Cada proceso corre con su propia frecuencia, horario y servidor dueño (Mac o Noxi). La Bandeja
          unifica todos los resultados automáticamente.
        </p>
      </div>

      {error !== "" && <div className="mn-banner err">{error}</div>}

      {/* Overview grid of all processes */}
      <div className="proc-grid">
        {overview.processes.map((proc) => {
          const st = stateOf(proc);
          const isSel = proc.id === selected.id;
          const pLast = proc.lastTickAt || proc.runs.find((r) => r.trigger !== "session")?.at || "";
          return (
            <div
              key={proc.id}
              className={`proc-card${isSel ? " on" : ""}`}
              onClick={() => selectProcess(proc.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  selectProcess(proc.id);
                }
              }}
            >
              <div className="proc-card-top">
                <div className="proc-card-title">
                  <strong>{proc.name}</strong>
                  <span className={`mn-pill ${st.kind}`}>
                    <i />
                    {st.label}
                  </span>
                </div>
                <span className={`proc-host-tag mono${proc.hostId !== "local" ? " remote" : ""}`}>
                  {proc.hostName}
                </span>
              </div>

              <div className="proc-card-meta mono">
                <span>
                  Cada {formatInterval(proc.schedule.intervalSec)} · {formatDays(proc.schedule.days)}{" "}
                  {formatHour(proc.schedule.fromHour)}–{formatHour(proc.schedule.toHour)}
                </span>
              </div>

              <div className="proc-card-foot">
                <span className="proc-card-stat mono">
                  {pLast ? `Última ${ago(pLast)}` : "Sin corridas"}
                  {proc.running > 0 ? ` · ${proc.running} activos` : ""}
                  {proc.queued > 0 ? ` · ${proc.queued} en cola` : ""}
                </span>
                <div className="proc-card-acts" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={Boolean(busyProc) || proc.ticking || !proc.hostOnline}
                    onClick={() => handleRunNow(proc)}
                  >
                    {busyProc === `run:${proc.id}` || proc.ticking ? "…" : "Correr"}
                  </button>
                  <button
                    type="button"
                    className={`mini-btn${proc.schedule.enabled ? "" : " primary"}`}
                    disabled={Boolean(busyProc) || !proc.hostOnline}
                    onClick={() => handleToggleEnabled(proc)}
                  >
                    {busyProc === `toggle:${proc.id}` ? "…" : proc.schedule.enabled ? "Pausar" : "Activar"}
                  </button>
                </div>
              </div>
            </div>
          );
        })}

        {overview.external.map((ext) => (
          <div key={ext.id} className="proc-card external">
            <div className="proc-card-top">
              <div className="proc-card-title">
                <strong>{ext.name}</strong>
                <span className="mn-pill off">
                  <i />
                  Externo
                </span>
              </div>
              <span className="proc-host-tag mono">{ext.hostName}</span>
            </div>
            <div className="proc-card-meta">
              <span>Rutina de Claude Desktop (escribe inbox.json · próxima iteración)</span>
            </div>
            <div className="proc-card-foot">
              <span className="proc-card-stat mono">
                {ext.generatedAt ? `Último reporte ${ago(ext.generatedAt)}` : "Sin reporte todavía"}
                {ext.itemCount > 0 ? ` · ${ext.itemCount} ítems` : ""}
                {ext.nextRunAt ? ` · Próx. ${clock(ext.nextRunAt)}` : ""}
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* Selected Process Detail Hero */}
      <div className="set-card mn-hero">
        <div className="mn-hero-top">
          <div className="mn-hero-title">
            <div className="mn-hero-heading">
              <h3>{selected.name}</h3>
              <span className={`mn-pill ${selState.kind}`}>
                <i />
                {selState.label}
              </span>
              <span className={`proc-host-tag mono${selected.hostId !== "local" ? " remote" : ""}`}>
                {selected.hostName}
              </span>
            </div>
            <p className="sub">{selected.description}</p>
          </div>
          <div className="mn-hero-acts">
            <button
              type="button"
              className="mn-btn"
              onClick={() => handleRunNow(selected)}
              disabled={Boolean(busyProc) || selected.ticking || !selected.hostOnline}
            >
              {busyProc === `run:${selected.id}` || selected.ticking ? "Corriendo…" : "Correr ahora"}
            </button>
            <button
              type="button"
              className={`mn-btn${selected.schedule.enabled ? "" : " primary"}`}
              onClick={() => handleToggleEnabled(selected)}
              disabled={Boolean(busyProc) || !selected.hostOnline}
            >
              {busyProc === `toggle:${selected.id}` ? "…" : selected.schedule.enabled ? "Pausar" : "Activar"}
            </button>
          </div>
        </div>

        {/* Host selector for this process */}
        <div className="proc-host-section">
          <div className="proc-host-head">
            <span className="mn-flabel">Dónde se ejecuta (fuente de verdad)</span>
            <button
              type="button"
              className="mini-btn"
              onClick={() => setShowPreflight((v) => !v)}
            >
              {showPreflight ? "Ocultar diagnóstico" : `Diagnóstico en ${selected.hostName}`}
              {preflightErrors.length > 0 && ` (${preflightErrors.length} faltantes)`}
            </button>
          </div>
          <div className="proc-host-picker">
            {overview.hosts.map((h) => {
              const active = h.id === selected.hostId;
              const pf = h.preflight?.[selected.id];
              const missing = pf ? pf.checks.filter((c) => !c.ok && c.severity === "error").length : 0;
              return (
                <button
                  key={h.id}
                  type="button"
                  className={`proc-host-opt${active ? " on" : ""}${!h.online ? " off" : ""}`}
                  disabled={active || !h.online || Boolean(switchingTo)}
                  onClick={() => handleSwitchHost(selected, h, false)}
                  title={
                    !h.online
                      ? h.error || "Servidor offline"
                      : missing > 0
                        ? `Faltan ${missing} requisitos en ${h.name}`
                        : `Mover ${selected.shortName} a ${h.name}`
                  }
                >
                  <i className={`proc-dot ${!h.online ? "err" : missing > 0 ? "warn" : "ok"}`} />
                  <span>{h.name}</span>
                  {switchingTo === h.id && <span className="mono proc-host-sub">moviendo…</span>}
                  {switchingTo !== h.id && !h.online && <span className="mono proc-host-sub">offline</span>}
                  {switchingTo !== h.id && h.online && missing > 0 && (
                    <span className="mono proc-host-sub">{missing} falt.</span>
                  )}
                </button>
              );
            })}
          </div>
          {overview.hosts.length === 1 && (
            <span className="mn-fhint">
              Agregá a Noxi en <b>Ajustes → Servidores remotos</b> para poder migrar este proceso allá.
            </span>
          )}
        </div>

        {switchBlocked && (
          <div className="mn-banner warn">
            <div className="mn-banner-text">
              <strong>No se movió a {switchBlocked.hostName}:</strong> {switchBlocked.error}
              {(() => {
                const targetHost = overview.hosts.find((h) => h.id === switchBlocked.hostId);
                const missing =
                  targetHost?.preflight?.[selected.id]?.checks.filter((c) => !c.ok) ?? [];
                if (missing.length === 0) return null;
                return (
                  <ul className="proc-pf-inline">
                    {missing.map((c) => (
                      <li key={c.id}>
                        <b>{c.label}:</b> {c.detail}
                      </li>
                    ))}
                  </ul>
                );
              })()}
            </div>
            <div className="mn-savebar-acts">
              {onOpenCredentials && (
                <button type="button" className="mini-btn primary" onClick={onOpenCredentials}>
                  Credenciales
                </button>
              )}
              <button type="button" className="mini-btn" onClick={() => setSwitchBlocked(null)}>
                Cancelar
              </button>
              <button
                type="button"
                className="mini-btn"
                disabled={Boolean(switchingTo)}
                onClick={() => {
                  const target = overview.hosts.find((h) => h.id === switchBlocked.hostId);
                  if (target) void handleSwitchHost(selected, target, true);
                }}
              >
                Mover igual
              </button>
            </div>
          </div>
        )}

        {(showPreflight || preflightErrors.length > 0) && selected.preflight.checks.length > 0 && (
          <div className="proc-preflight">
            {selected.preflight.checks.map((c) => (
              <div key={c.id} className={`proc-pf-row ${c.ok ? "ok" : c.severity}`}>
                <i />
                <strong>{c.label}</strong>
                <span className="mono">{c.detail}</span>
              </div>
            ))}
          </div>
        )}

        {!selected.hostOnline && selected.hostError && (
          <div className="mn-banner err">
            <div className="mn-banner-text">
              <strong>{selected.hostName} está offline:</strong> {selected.hostError}. Podés volver a
              moverlo a local desde el selector de arriba.
            </div>
          </div>
        )}

        {preflightErrors.length === 0 && preflightWarns.length > 0 && !showPreflight && (
          <div className="mn-banner warn">
            <div className="mn-banner-text">
              {preflightWarns.map((w) => `${w.label}: ${w.detail}`).join(" · ")}
            </div>
          </div>
        )}

        {/* 4 live KPI cells */}
        <div className="mn-kpis">
          <div className={`mn-kpi${capHit ? " warn" : ""}`}>
            <span className="mn-kpi-lbl">Gasto hoy ({selected.hostName})</span>
            <div className="mn-kpi-val mono">
              <strong>${selected.hostSpentToday.toFixed(2)}</strong>
              <span>de {formatUsd(selected.config.maxDailyUsd)}</span>
            </div>
            <div className="mn-meter" aria-hidden="true">
              <div
                className={`mn-meter-fill${capHit ? " full" : spendPct >= 80 ? " high" : ""}`}
                style={{ width: `${spendPct}%` }}
              />
            </div>
          </div>

          <div className="mn-kpi">
            <span className="mn-kpi-lbl">Cola ({selected.shortName})</span>
            <div className="mn-kpi-val mono">
              <strong>{selected.running}</strong>
              <span>en curso · {selected.queued} en cola</span>
            </div>
          </div>

          <div className="mn-kpi">
            <span className="mn-kpi-lbl">Última corrida</span>
            <div className="mn-kpi-val mono">
              <strong>{lastAt !== "" ? ago(lastAt) : "—"}</strong>
              {lastRun !== undefined && lastRun.error !== "" && <span className="mn-kpi-err">con error</span>}
            </div>
          </div>

          <div className="mn-kpi">
            <span className="mn-kpi-lbl">Próxima corrida</span>
            <div className="mn-kpi-val mono">
              <strong>
                {!selected.hostOnline
                  ? "Offline"
                  : selected.paused
                    ? "Pausado"
                    : !selected.inSchedule
                      ? "Fuera de horario"
                      : selected.nextTickAt !== ""
                        ? clock(selected.nextTickAt)
                        : "—"}
              </strong>
            </div>
          </div>
        </div>
      </div>

      {/* Sub-navigation: Configuración vs Actividad */}
      <div className="mn-subtabs" role="tablist" aria-label="Secciones del proceso">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "config"}
          className={`mn-subtab${subTab === "config" ? " on" : ""}`}
          onClick={() => setSubTab("config")}
        >
          <span>Programación y config</span>
          {dirty && <i className="mn-dirty-dot" title="Cambios sin guardar" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "activity"}
          className={`mn-subtab${subTab === "activity" ? " on" : ""}`}
          onClick={() => setSubTab("activity")}
        >
          <span>Actividad y logs</span>
          {(selected.queued > 0 || selected.running > 0 || threadCounts.failed > 0) && (
            <span className={`mn-subtab-badge mono${threadCounts.failed > 0 ? " err" : ""}`}>
              {selected.running > 0
                ? `${selected.running} activos`
                : selected.queued > 0
                  ? `${selected.queued} en cola`
                  : `${threadCounts.failed} fallos`}
            </span>
          )}
        </button>
      </div>

      {subTab === "config" ? (
        <form className="mn-form" onSubmit={handleSave} noValidate>
          {/* Card 1: Programación del proceso */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Frecuencia, horario y días ({selected.shortName})</h3>
              <p>Definí cada cuánto dispara este proceso y en qué ventana semanal corre automáticamente.</p>
            </div>
            <div className="mn-grid3">
              <MetricInput
                id="proc-interval"
                label="Revisar cada"
                hint={
                  usesMinutes(selected.id)
                    ? "Mínimo 1 minuto."
                    : selected.id === "notes"
                      ? "Mínimo 30 segundos."
                      : "Mínimo 15 segundos."
                }
                value={draft.intervalVal}
                onChange={(v) => patchDraft("intervalVal", v)}
                suffix={usesMinutes(selected.id) ? "min" : "seg"}
                error={validation.errors.intervalVal}
              />
              <MetricInput
                id="proc-from-hour"
                label="Desde"
                hint="Hora del servidor (0–23)."
                value={draft.fromHour}
                onChange={(v) => patchDraft("fromHour", v)}
                suffix="hs"
                error={validation.errors.fromHour}
              />
              <MetricInput
                id="proc-to-hour"
                label="Hasta"
                hint="Hora del servidor (1–24)."
                value={draft.toHour}
                onChange={(v) => patchDraft("toHour", v)}
                suffix="hs"
                error={validation.errors.toHour}
              />
            </div>

            <div className="mn-f">
              <div className="proc-days-head">
                <span className="mn-flabel">Días activos</span>
                <div className="proc-days-presets">
                  <button
                    type="button"
                    className={`mn-filter${sameNumList(draft.days, WEEKDAYS) ? " on" : ""}`}
                    onClick={() => patchDraft("days", [...WEEKDAYS])}
                  >
                    Lun–Vie
                  </button>
                  <button
                    type="button"
                    className={`mn-filter${sameNumList(draft.days, ALL_DAYS) ? " on" : ""}`}
                    onClick={() => patchDraft("days", [...ALL_DAYS])}
                  >
                    Todos
                  </button>
                </div>
              </div>
              <div className="proc-days">
                {DAY_BUTTONS.map((d) => {
                  const active = draft.days.includes(d.day);
                  return (
                    <button
                      key={d.day}
                      type="button"
                      className={`proc-day${active ? " on" : ""}`}
                      onClick={() => toggleDay(d.day)}
                      title={d.name}
                      aria-pressed={active}
                    >
                      {d.short}
                    </button>
                  );
                })}
              </div>
              {validation.errors.days && <span className="mn-ferr">{validation.errors.days}</span>}
            </div>

            {scheduleSummary !== "" && <div className="mn-sched-pill mono">{scheduleSummary}</div>}
          </section>

          {/* Card 2: Process-specific settings */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>
                {selected.id === "slack"
                  ? "Filtros de Slack e indicaciones"
                  : selected.id === "prs"
                    ? "Opciones de PRs y Reviews"
                    : selected.id === "mirror"
                      ? "Opciones de Mirror (Sprint y Novedades)"
                      : selected.id === "mail"
                        ? "Opciones de Gmail y Alertas"
                        : "Opciones de Notas (⌘⇧A)"}
              </h3>
              <p>Parámetros específicos de este proceso en {selected.hostName}.</p>
            </div>

            {selected.id === "slack" && (
              <>
                <div className="mn-toggle-row compact">
                  <div className="mn-toggle-copy">
                    <label htmlFor="proc-include-dms" className="mn-toggle-title">
                      Incluir mensajes privados (DMs)
                    </label>
                    <span className="mn-fhint">
                      Detecta mensajes directos aunque no te mencionen con @. Los DMs con links a PRs siguen yendo al proceso PRs.
                    </span>
                  </div>
                  <button
                    id="proc-include-dms"
                    type="button"
                    role="switch"
                    aria-checked={draft.includeDms}
                    aria-label="Incluir mensajes privados (DMs)"
                    className={`mn-switch${draft.includeDms ? " on" : ""}`}
                    onClick={() => patchDraft("includeDms", !draft.includeDms)}
                  >
                    <span className="mn-switch-thumb" />
                  </button>
                </div>
                <div className="mn-divider" />
                <TagListEditor
                  id="proc-ignored-channels"
                  label="Canales ignorados"
                  hint="Nombre o ID de Slack. Enter o coma para agregar."
                  placeholder="Ej: notifications, C01234567"
                  prefix="#"
                  items={draft.ignoredChannels}
                  pending={pendingChannels}
                  onPendingChange={setPendingChannels}
                  onChange={(next) => patchDraft("ignoredChannels", next)}
                />
                <TagListEditor
                  id="proc-ignored-users"
                  label="Autores ignorados (apps que escriben como usuario)"
                  hint="ID o nombre de usuario en Slack descartados como bots."
                  placeholder="Ej: U04HWVD9UQ6, github"
                  items={draft.ignoredUsers}
                  pending={pendingUsers}
                  onPendingChange={setPendingUsers}
                  onChange={(next) => patchDraft("ignoredUsers", next)}
                />
              </>
            )}

            {selected.id === "prs" && (
              <>
                <div className="mn-toggle-row compact">
                  <div className="mn-toggle-copy">
                    <label htmlFor="proc-pr-requested" className="mn-toggle-title">
                      Buscar PRs con review pedida en GitHub
                    </label>
                    <span className="mn-fhint">
                      Usa <span className="mono">review-requested=@me</span> y solo trae PRs listos
                      {draft.prBaseBranch.trim() !== "" ? (
                        <>
                          {" "}
                          hacia <span className="mono">{draft.prBaseBranch.trim()}</span>
                        </>
                      ) : null}{" "}
                      (no draft, CI verde y mergeable).
                    </span>
                  </div>
                  <button
                    id="proc-pr-requested"
                    type="button"
                    role="switch"
                    aria-checked={draft.prReviewRequestedEnabled}
                    aria-label="Buscar PRs con review pedida en GitHub"
                    className={`mn-switch${draft.prReviewRequestedEnabled ? " on" : ""}`}
                    onClick={() => patchDraft("prReviewRequestedEnabled", !draft.prReviewRequestedEnabled)}
                  >
                    <span className="mn-switch-thumb" />
                  </button>
                </div>
                <div className="mn-divider" />
                <div className="mn-grid2">
                  <MetricInput
                    id="proc-pr-owner"
                    label="Owner de GitHub"
                    hint="Solo se revisan PRs de repos bajo esta org/usuario."
                    value={draft.prRepoOwner}
                    onChange={(v) => patchDraft("prRepoOwner", v)}
                    textMode
                  />
                  <MetricInput
                    id="proc-pr-base"
                    label="Rama base"
                    hint="Solo PRs que apuntan a esta rama (ej. master; vacío = cualquiera)."
                    value={draft.prBaseBranch}
                    onChange={(v) => patchDraft("prBaseBranch", v)}
                    textMode
                  />
                </div>
                <div className="mn-grid2">
                  <MetricInput
                    id="proc-pr-maxreviews"
                    label="Máx. reviews por corrida"
                    hint="Prioriza los PRs listos más viejos (1–20)."
                    value={draft.prMaxReviewsPerTick}
                    onChange={(v) => patchDraft("prMaxReviewsPerTick", v)}
                    suffix="PRs"
                    error={validation.errors.prMaxReviewsPerTick}
                  />
                  <MetricInput
                    id="proc-pr-maxlinks"
                    label="Máx. PRs por DM"
                    hint="Más links que esto se ignora como digest."
                    value={draft.prMaxLinksPerMessage}
                    onChange={(v) => patchDraft("prMaxLinksPerMessage", v)}
                    suffix="PRs"
                    error={validation.errors.prMaxLinksPerMessage}
                  />
                </div>
                <MetricInput
                  id="proc-pr-skill"
                  label={`Ruta del skill pr-review (en ${selected.hostName})`}
                  hint="Checklist que sigue Claude al revisar un PR."
                  value={draft.prReviewSkill}
                  onChange={(v) => patchDraft("prReviewSkill", v)}
                  textMode
                />
              </>
            )}

            {selected.id === "mirror" && (
              <>
                <div className="mn-toggle-row compact">
                  <div className="mn-toggle-copy">
                    <label htmlFor="proc-mirror-updates" className="mn-toggle-title">
                      Incluir novedades y vencimientos
                    </label>
                    <span className="mn-fhint">
                      Escanea menciones, comentarios, asignaciones, cambios de estado y tareas próximas a vencer.
                    </span>
                  </div>
                  <button
                    id="proc-mirror-updates"
                    type="button"
                    role="switch"
                    aria-checked={draft.mirrorUpdatesEnabled}
                    aria-label="Incluir novedades y vencimientos"
                    className={`mn-switch${draft.mirrorUpdatesEnabled ? " on" : ""}`}
                    onClick={() => patchDraft("mirrorUpdatesEnabled", !draft.mirrorUpdatesEnabled)}
                  >
                    <span className="mn-switch-thumb" />
                  </button>
                </div>
                <div className="mn-divider" />
                <div className="mn-f">
                  <label htmlFor="proc-issue-query" className="mn-flabel">
                    Query LQL del sprint (Autopilot)
                  </label>
                  <textarea
                    id="proc-issue-query"
                    className="mn-textarea mono"
                    rows={2}
                    value={draft.issueQuery}
                    onChange={(e) => patchDraft("issueQuery", e.target.value)}
                    {...NO_AUTOFILL}
                  />
                </div>
                <div className="mn-grid2">
                  <MetricInput
                    id="proc-mirror-bin"
                    label={`Binario mirror (en ${selected.hostName})`}
                    value={draft.mirrorBin}
                    onChange={(v) => patchDraft("mirrorBin", v)}
                    textMode
                  />
                  <MetricInput
                    id="proc-mirror-due"
                    label="Ventana de vencimientos"
                    hint="Avisar tareas que vencen en los próximos N días."
                    value={draft.mirrorDueWindowDays}
                    onChange={(v) => patchDraft("mirrorDueWindowDays", v)}
                    suffix="días"
                    error={validation.errors.mirrorDueWindowDays}
                  />
                </div>
              </>
            )}

            {selected.id === "mail" && (
              <>
                <div className="mn-grid2">
                  <MetricInput
                    id="proc-mail-lookback"
                    label="Ventana de búsqueda"
                    hint="Cuántos días hacia atrás revisar en Gmail (1–14)."
                    value={draft.mailLookbackDays}
                    onChange={(v) => patchDraft("mailLookbackDays", v)}
                    suffix="días"
                    error={validation.errors.mailLookbackDays}
                  />
                </div>
                <TagListEditor
                  id="proc-mail-ignored"
                  label="Remitentes o dominios ignorados"
                  hint="Emails o dominios adicionales a descartar (GitHub, Mirror, Jira, Slack y newsletters ya se filtran solos)."
                  placeholder="Ej: noreply@ejemplo.com, banco.com"
                  items={draft.mailIgnoredSenders}
                  pending={pendingSenders}
                  onPendingChange={setPendingSenders}
                  onChange={(next) => patchDraft("mailIgnoredSenders", next)}
                />
              </>
            )}

            <div className="mn-f">
              <label htmlFor="proc-extra" className="mn-flabel">
                Indicaciones extra para Claude
              </label>
              <textarea
                id="proc-extra"
                className="mn-textarea"
                rows={3}
                value={draft.extraInstructions}
                onChange={(e) => patchDraft("extraInstructions", e.target.value)}
                placeholder="Contexto o reglas extra que Claude debe tener en cuenta…"
                {...NO_AUTOFILL}
              />
            </div>
          </section>

          {/* Card 3: Presupuesto, límites y rutas del host */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Límites y rutas en {selected.hostName}</h3>
              <p>El tope diario y concurrencia se comparten entre los procesos que corren en este mismo host.</p>
            </div>
            <div className="mn-grid2">
              <MetricInput
                id="proc-budget-session"
                label="Tope por sesión"
                value={draft.maxBudgetUsd}
                onChange={(v) => patchDraft("maxBudgetUsd", v)}
                prefix="$"
                suffix="USD"
                decimal
                error={validation.errors.maxBudgetUsd}
              />
              <MetricInput
                id="proc-budget-daily"
                label="Tope diario del host"
                value={draft.maxDailyUsd}
                onChange={(v) => patchDraft("maxDailyUsd", v)}
                prefix="$"
                suffix="USD"
                decimal
                error={validation.errors.maxDailyUsd}
              />
              <MetricInput
                id="proc-concurrent"
                label="Sesiones en paralelo"
                value={draft.maxConcurrent}
                onChange={(v) => patchDraft("maxConcurrent", v)}
                suffix="sesiones"
                error={validation.errors.maxConcurrent}
              />
              <MetricInput
                id="proc-timeout"
                label="Timeout por sesión"
                value={draft.sessionTimeoutMin}
                onChange={(v) => patchDraft("sessionTimeoutMin", v)}
                suffix="min"
                error={validation.errors.sessionTimeoutMin}
              />
            </div>
            <div className="mn-grid2">
              <MetricInput
                id="proc-cwd"
                label={`Directorio de trabajo / repo (en ${selected.hostName})`}
                value={draft.cwd}
                onChange={(v) => patchDraft("cwd", v)}
                textMode
              />
              <MetricInput
                id="proc-claude-bin"
                label={`Binario claude (en ${selected.hostName})`}
                value={draft.claudeBin}
                onChange={(v) => patchDraft("claudeBin", v)}
                textMode
              />
            </div>
          </section>

          {/* Sticky Save Bar */}
          <div className={`mn-savebar${dirty ? " dirty" : ""}`}>
            <div className="mn-savebar-status">
              {dirty ? (
                <>
                  <i className="mn-dirty-dot" />
                  <span>Cambios sin guardar ({selected.shortName} · {selected.hostName})</span>
                </>
              ) : feedback !== "" ? (
                <span className="mn-saved-inline">{feedback}</span>
              ) : (
                <span className="mn-fhint">Todos los cambios están guardados.</span>
              )}
            </div>
            <div className="mn-savebar-acts">
              {dirty && (
                <button
                  type="button"
                  className="mn-btn ghost"
                  onClick={() => {
                    setDraft(draftFromProcess(selected));
                    setPendingChannels("");
                    setPendingUsers("");
                    setPendingSenders("");
                    setError("");
                  }}
                  disabled={saving}
                >
                  Descartar
                </button>
              )}
              <button
                type="submit"
                className={`mn-btn${dirty ? " primary" : ""}`}
                disabled={!dirty || saving || !selected.hostOnline || validation.schedule === null}
              >
                {saving ? "Guardando…" : "Guardar cambios"}
                {dirty && <kbd>⌘S</kbd>}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="mn-activity">
          {/* Threads */}
          <section className="set-card">
            <div className="mn-act-head">
              <div>
                <h3>Elementos recientes ({selected.shortName})</h3>
                <p>Procesados en {selected.hostName}.</p>
              </div>
              <div className="mn-filters">
                {(["all", "queued", "running", "failed", "done"] as ThreadFilter[]).map((f) => {
                  const count = threadCounts[f];
                  if (f !== "all" && count === 0) return null;
                  const lbl = f === "all" ? "Todos" : THREAD_STATUS[f];
                  return (
                    <button
                      key={f}
                      type="button"
                      className={`mn-filter${threadFilter === f ? " on" : ""}`}
                      onClick={() => setThreadFilter(f)}
                    >
                      {lbl} <span className="mono">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {visibleThreads.length === 0 ? (
              <div className="mn-empty">Sin elementos recientes para {selected.shortName}.</div>
            ) : (
              <div className="rows">
                {visibleThreads.map((t) => (
                  <div key={t.key}>
                    <div className="r2 mn-row">
                      <span className={`mn-dot ${t.status}`} title={THREAD_STATUS[t.status]} />
                      <span className="mn-title" title={t.text}>
                        {t.result?.title ?? t.text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "@")}
                      </span>
                      <span className="n">
                        {t.who ? `${t.who} · ` : ""}
                        {ago(new Date(Number(t.mentionTs) * 1000).toISOString())}
                        {t.costUsd > 0 ? ` · $${t.costUsd.toFixed(2)}` : ""}
                      </span>
                      <button type="button" className="ghost" onClick={() => handleShowLog(selected, t.key)}>
                        {log?.key === t.key ? "Ocultar log" : "Log"}
                      </button>
                      {(t.status === "done" || t.status === "failed") && (
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => retryProcessThread(selected.id, t.key).then(load)}
                        >
                          Reanalizar
                        </button>
                      )}
                    </div>
                    {t.error !== "" && <div className="mn-err">{t.error}</div>}
                    {log?.key === t.key && <pre className="mn-log">{log.text}</pre>}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Runs */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Últimas corridas ({selected.shortName})</h3>
              <p>Hacé click en una corrida con movimientos para ver qué se encoló o descartó.</p>
            </div>
            <div className="rows">
              {selected.runs.length === 0 && <div className="mn-empty">Sin corridas todavía.</div>}
              {selected.runs.map((r, n) => {
                const id = `${r.at}-${n}`;
                const detail =
                  r.error !== "" || r.skipped.length + r.queued.length + r.updated.length + r.launched.length > 0;
                return (
                  <div key={id}>
                    <button
                      type="button"
                      className={`r2 mn-run${detail ? " clickable" : ""}`}
                      onClick={() => detail && setOpenRun(openRun === id ? null : id)}
                    >
                      <span className="mono">{clock(r.at)}</span>
                      <span className={`mn-trig ${r.trigger}`}>
                        {r.trigger === "manual" ? "manual" : r.trigger === "session" ? "sesión" : "auto"}
                      </span>
                      <span className={r.error !== "" ? "mn-errline" : ""}>{runLine(r)}</span>
                      <span className="n">{(r.durationMs / 1000).toFixed(1)}s</span>
                    </button>
                    {openRun === id && (
                      <pre className="mn-log">
                        {[
                          ...(r.error !== "" ? [`! error         ${r.error}`] : []),
                          ...r.queued.map((k) => `+ en cola       ${k}`),
                          ...r.updated.map((k) => `~ actualizada   ${k}`),
                          ...r.launched.map((k) => `▶ lanzada       ${k}`),
                          ...r.skipped.map((s) => `- descartada    ${s.key} · ${s.reason}`),
                        ].join("\n")}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
