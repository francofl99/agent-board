import { type FormEvent, type KeyboardEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getMentionLog, getMentions, retryMention, runMentions, saveMentionsConfig } from "./api";
import { ago, clock } from "./format";
import type { MentionRun, MentionsConfig, MentionsResponse, MentionThreadStatus } from "./types";

const POLL_MS = 5000;

const THREAD_STATUS: Record<MentionThreadStatus, string> = {
  queued: "En cola",
  running: "Analizando",
  done: "Analizado",
  failed: "Falló",
};

type SubTab = "config" | "activity";
type ThreadFilter = "all" | MentionThreadStatus;

interface Draft {
  intervalSec: string;
  maxConcurrent: string;
  maxBudgetUsd: string;
  maxDailyUsd: string;
  sessionTimeoutMin: string;
  fromHour: string;
  toHour: string;
  weekdaysOnly: boolean;
  ignoredChannels: string[];
  ignoredUsers: string[];
  extraInstructions: string;
  prReviewEnabled: boolean;
  issueReviewEnabled: boolean;
  issueIntervalMin: string;
}

interface FieldErrors {
  intervalSec?: string;
  maxConcurrent?: string;
  maxBudgetUsd?: string;
  maxDailyUsd?: string;
  sessionTimeoutMin?: string;
  fromHour?: string;
  toHour?: string;
  issueIntervalMin?: string;
}

function errorText(e: unknown): string {
  const raw = (e as Error).message.replace(/^\d+ /, "");
  try {
    return (JSON.parse(raw) as { error?: string }).error ?? raw;
  } catch {
    return raw;
  }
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

function draftFromConfig(cfg: MentionsConfig): Draft {
  return {
    intervalSec: String(cfg.intervalSec),
    maxConcurrent: String(cfg.maxConcurrent),
    maxBudgetUsd: String(cfg.maxBudgetUsd),
    maxDailyUsd: String(cfg.maxDailyUsd),
    sessionTimeoutMin: String(cfg.sessionTimeoutMin),
    fromHour: String(cfg.fromHour),
    toHour: String(cfg.toHour),
    weekdaysOnly: cfg.weekdaysOnly,
    ignoredChannels: [...cfg.ignoredChannels],
    ignoredUsers: [...cfg.ignoredUsers],
    extraInstructions: cfg.extraInstructions,
    prReviewEnabled: cfg.prReviewEnabled,
    issueReviewEnabled: cfg.issueReviewEnabled,
    issueIntervalMin: String(cfg.issueIntervalMin),
  };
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

function sameStringList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function validateDraft(d: Draft): { errors: FieldErrors; parsed: Partial<MentionsConfig> | null } {
  const errors: FieldErrors = {};

  const intervalSec = parseNumeric(d.intervalSec);
  if (!Number.isFinite(intervalSec) || intervalSec < 15) errors.intervalSec = "Mínimo 15 seg";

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

  const fromHour = parseNumeric(d.fromHour);
  if (!Number.isFinite(fromHour) || !Number.isInteger(fromHour) || fromHour < 0 || fromHour > 23) {
    errors.fromHour = "0 a 23";
  }

  const toHour = parseNumeric(d.toHour);
  if (!Number.isFinite(toHour) || !Number.isInteger(toHour) || toHour < 1 || toHour > 24) {
    errors.toHour = "1 a 24";
  }

  if (errors.fromHour === undefined && errors.toHour === undefined && fromHour >= toHour) {
    errors.toHour = "Debe ser mayor a «Desde»";
  }

  const issueIntervalMin = parseNumeric(d.issueIntervalMin);
  if (!Number.isFinite(issueIntervalMin) || issueIntervalMin < 5) errors.issueIntervalMin = "Mínimo 5 min";

  if (Object.keys(errors).length > 0) return { errors, parsed: null };

  return {
    errors,
    parsed: {
      intervalSec: Math.round(intervalSec),
      maxConcurrent: Math.round(maxConcurrent),
      maxBudgetUsd: roundUsd(maxBudgetUsd),
      maxDailyUsd: roundUsd(maxDailyUsd),
      sessionTimeoutMin: Math.round(sessionTimeoutMin),
      fromHour: Math.round(fromHour),
      toHour: Math.round(toHour),
      weekdaysOnly: d.weekdaysOnly,
      ignoredChannels: d.ignoredChannels,
      ignoredUsers: d.ignoredUsers,
      extraInstructions: d.extraInstructions,
      prReviewEnabled: d.prReviewEnabled,
      issueReviewEnabled: d.issueReviewEnabled,
      issueIntervalMin: Math.round(issueIntervalMin),
    },
  };
}

function isDraftDirty(d: Draft, cfg: MentionsConfig, pendingChannels: string, pendingUsers: string): boolean {
  if (pendingChannels.trim() !== "" || pendingUsers.trim() !== "") return true;
  const n = (raw: string, cur: number, usd = false) => {
    const val = parseNumeric(raw);
    if (!Number.isFinite(val)) return true;
    return (usd ? roundUsd(val) : Math.round(val)) !== cur;
  };
  return (
    n(d.intervalSec, cfg.intervalSec) ||
    n(d.maxConcurrent, cfg.maxConcurrent) ||
    n(d.maxBudgetUsd, cfg.maxBudgetUsd, true) ||
    n(d.maxDailyUsd, cfg.maxDailyUsd, true) ||
    n(d.sessionTimeoutMin, cfg.sessionTimeoutMin) ||
    n(d.fromHour, cfg.fromHour) ||
    n(d.toHour, cfg.toHour) ||
    n(d.issueIntervalMin, cfg.issueIntervalMin) ||
    d.weekdaysOnly !== cfg.weekdaysOnly ||
    d.prReviewEnabled !== cfg.prReviewEnabled ||
    d.issueReviewEnabled !== cfg.issueReviewEnabled ||
    d.extraInstructions !== cfg.extraInstructions ||
    !sameStringList(d.ignoredChannels, cfg.ignoredChannels) ||
    !sameStringList(d.ignoredUsers, cfg.ignoredUsers)
  );
}

const NO_AUTOFILL = {
  autoComplete: "off",
  spellCheck: false,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
} as const;

function MetricInput({
  id,
  label,
  hint,
  value,
  onChange,
  prefix,
  suffix,
  decimal = false,
  error,
  inputRef,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  onChange: (v: string) => void;
  prefix?: string;
  suffix?: string;
  decimal?: boolean;
  error?: string;
  inputRef?: RefObject<HTMLInputElement>;
}) {
  return (
    <div className={`mn-f${error ? " invalid" : ""}`}>
      <label htmlFor={id} className="mn-flabel">
        {label}
      </label>
      <div className="mn-inputbox">
        {prefix && <span className="mn-affix pre">{prefix}</span>}
        <input
          ref={inputRef}
          id={id}
          name={id}
          type="text"
          inputMode={decimal ? "decimal" : "numeric"}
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

function Switch({
  checked,
  onChange,
  id,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  id?: string;
  ariaLabel?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      className={`mn-switch${checked ? " on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="mn-switch-thumb" />
    </button>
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

  const remove = (idx: number) => {
    onChange(items.filter((_, i) => i !== idx));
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
                  onClick={() => remove(idx)}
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

export function MentionsPanel() {
  const [data, setData] = useState<MentionsResponse | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pendingChannels, setPendingChannels] = useState("");
  const [pendingUsers, setPendingUsers] = useState("");
  const [subTab, setSubTab] = useState<SubTab>("config");
  const [threadFilter, setThreadFilter] = useState<ThreadFilter>("all");

  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [log, setLog] = useState<{ key: string; text: string } | null>(null);

  const reqSeqRef = useRef(0);
  const dirtyRef = useRef(false);
  const dailyInputRef = useRef<HTMLInputElement | null>(null);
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
    getMentions()
      .then((d) => {
        if (seq !== reqSeqRef.current) return;
        setData(d);
        setError("");
        setDraft((cur) => {
          if (cur === null || !dirtyRef.current) return draftFromConfig(d.config);
          return cur;
        });
      })
      .catch((e) => {
        if (seq !== reqSeqRef.current) return;
        setError(errorText(e));
      });
  }, []);

  useEffect(() => {
    load();
    const t = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(t);
  }, [load]);

  const dirty = useMemo(() => {
    if (data === null || draft === null) return false;
    return isDraftDirty(draft, data.config, pendingChannels, pendingUsers);
  }, [data, draft, pendingChannels, pendingUsers]);

  dirtyRef.current = dirty;

  const validation = useMemo(() => {
    if (draft === null) return { errors: {} as FieldErrors, parsed: null };
    return validateDraft(draft);
  }, [draft]);

  const handleSave = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      if (data === null || draft === null || saving) return;

      const nextDraft: Draft = {
        ...draft,
        ignoredChannels: mergeTags(draft.ignoredChannels, pendingChannels),
        ignoredUsers: mergeTags(draft.ignoredUsers, pendingUsers),
      };
      setDraft(nextDraft);
      setPendingChannels("");
      setPendingUsers("");

      const check = validateDraft(nextDraft);
      if (check.parsed === null) {
        setError("Revisá los campos marcados antes de guardar.");
        return;
      }

      setSaving(true);
      setError("");
      try {
        // Bump sequence so an in-flight GET poll cannot overwrite this authoritative save.
        reqSeqRef.current++;
        const saved = await saveMentionsConfig(check.parsed);
        setData((prev) => (prev === null ? prev : { ...prev, config: saved, paused: !saved.enabled }));
        setDraft(draftFromConfig(saved));
        flashFeedback("Cambios guardados");
        load();
      } catch (err) {
        setError(errorText(err));
      } finally {
        setSaving(false);
      }
    },
    [data, draft, saving, pendingChannels, pendingUsers, flashFeedback, load]
  );

  // Cmd+S / Ctrl+S saves unsaved changes while on Configuración.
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

  const handleDiscard = () => {
    if (data === null) return;
    setDraft(draftFromConfig(data.config));
    setPendingChannels("");
    setPendingUsers("");
    setError("");
  };

  const toggleEnabled = async () => {
    if (data === null || toggling) return;
    setToggling(true);
    setError("");
    try {
      reqSeqRef.current++;
      const saved = await saveMentionsConfig({ enabled: !data.config.enabled });
      setData((prev) => (prev === null ? prev : { ...prev, config: saved, paused: !saved.enabled }));
      flashFeedback(saved.enabled ? "Watcher activado" : "Watcher en pausa");
      load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setToggling(false);
    }
  };

  const runNow = async () => {
    setBusy(true);
    setError("");
    try {
      await runMentions();
      flashFeedback("Corrida completada");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      load();
    }
  };

  const showLog = async (key: string) => {
    if (log?.key === key) {
      setLog(null);
      return;
    }
    try {
      const { log: text } = await getMentionLog(key);
      setLog({ key, text: text === "" ? "(sin log todavía)" : text });
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (data === null || draft === null) {
    return (
      <div className="set-section">
        <div className="set-head">
          <h2>Menciones de Slack</h2>
          <p className="sub">{error !== "" ? `No se pudo leer el estado: ${error}` : "Cargando configuración…"}</p>
        </div>
      </div>
    );
  }

  const cfg = data.config;
  const lastRun = data.runs.find((r) => r.trigger !== "session");
  const lastAt = data.lastTickAt !== "" ? data.lastTickAt : lastRun?.at ?? "";
  const stateKind = !data.configured
    ? "err"
    : data.paused
      ? "off"
      : !data.inHours
        ? "warn"
        : "on";
  const stateLabel = !data.configured
    ? "Sin token de Slack"
    : data.paused
      ? "Pausado"
      : !data.inHours
        ? "Fuera de horario"
        : "Automático";

  const capHit = cfg.maxDailyUsd > 0 && data.spentToday >= cfg.maxDailyUsd;
  const spendPct = cfg.maxDailyUsd > 0 ? Math.min(100, (data.spentToday / cfg.maxDailyUsd) * 100) : 0;
  const repoShort = cfg.cwd.split("/").filter(Boolean).pop() ?? cfg.cwd;

  const parsedBudget = parseNumeric(draft.maxBudgetUsd);
  const parsedDaily = parseNumeric(draft.maxDailyUsd);
  const budgetExceedsDaily =
    Number.isFinite(parsedBudget) && Number.isFinite(parsedDaily) && parsedDaily > 0 && parsedBudget > parsedDaily;

  const parsedInterval = parseNumeric(draft.intervalSec);
  const parsedFrom = parseNumeric(draft.fromHour);
  const parsedTo = parseNumeric(draft.toHour);
  const scheduleSummary =
    Number.isFinite(parsedInterval) && Number.isFinite(parsedFrom) && Number.isFinite(parsedTo) && parsedFrom < parsedTo
      ? `Corre cada ${Math.round(parsedInterval)}s · ${draft.weekdaysOnly ? "lun a vie" : "todos los días"} de ${formatHour(Math.round(parsedFrom))} a ${formatHour(Math.round(parsedTo))}`
      : "";

  const threadCounts: Record<ThreadFilter, number> = {
    all: data.threads.length,
    queued: data.threads.filter((t) => t.status === "queued").length,
    running: data.threads.filter((t) => t.status === "running").length,
    failed: data.threads.filter((t) => t.status === "failed").length,
    done: data.threads.filter((t) => t.status === "done").length,
  };
  const visibleThreads = (
    threadFilter === "all" ? data.threads : data.threads.filter((t) => t.status === threadFilter)
  ).slice(0, 25);

  const patchDraft = <K extends keyof Draft>(key: K, val: Draft[K]) => {
    setDraft((prev) => (prev === null ? prev : { ...prev, [key]: val }));
  };

  return (
    <div className="mentions">
      {/* Hero Status Card */}
      <div className="set-card mn-hero">
        <div className="mn-hero-top">
          <div className="mn-hero-title">
            <div className="mn-hero-heading">
              <h2>Menciones de Slack</h2>
              <span className={`mn-pill ${stateKind}`}>
                <i />
                {stateLabel}
              </span>
            </div>
            <p className="sub">
              Cada mención lanza un análisis de Claude de solo lectura en{" "}
              <span className="mono mn-repo" title={cfg.cwd}>
                {repoShort}
              </span>{" "}
              y deja la respuesta propuesta en la Bandeja. Nada se manda solo.
            </p>
          </div>
          <div className="mn-hero-acts">
            <button type="button" className="mn-btn" onClick={runNow} disabled={busy || data.ticking || !data.configured}>
              {busy || data.ticking ? "Corriendo…" : "Correr ahora"}
            </button>
            <button
              type="button"
              className={`mn-btn${cfg.enabled ? "" : " primary"}`}
              onClick={toggleEnabled}
              disabled={toggling}
            >
              {toggling ? "…" : cfg.enabled ? "Pausar" : "Activar"}
            </button>
          </div>
        </div>

        {/* 4 live KPI cells */}
        <div className="mn-kpis">
          <div className={`mn-kpi${capHit ? " warn" : ""}`}>
            <span className="mn-kpi-lbl">Gasto hoy</span>
            <div className="mn-kpi-val mono">
              <strong>${data.spentToday.toFixed(2)}</strong>
              <span>de {formatUsd(cfg.maxDailyUsd)}</span>
            </div>
            <div className="mn-meter" aria-hidden="true">
              <div className={`mn-meter-fill${capHit ? " full" : spendPct >= 80 ? " high" : ""}`} style={{ width: `${spendPct}%` }} />
            </div>
          </div>

          <div className="mn-kpi">
            <span className="mn-kpi-lbl">Cola de análisis</span>
            <div className="mn-kpi-val mono">
              <strong>{data.running}</strong>
              <span>en curso · {data.queued} en cola</span>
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
                {data.paused ? "Pausado" : !data.inHours ? "Fuera de horario" : data.nextTickAt !== "" ? clock(data.nextTickAt) : "—"}
              </strong>
            </div>
          </div>
        </div>

        {capHit && (
          <div className="mn-banner warn">
            <div className="mn-banner-text">
              <strong>Tope diario alcanzado ({formatUsd(cfg.maxDailyUsd)}).</strong>{" "}
              {data.queued > 0
                ? `Hay ${data.queued} análisis esperando en cola. Subí el «Tope diario» para continuar hoy.`
                : "No se lanzarán nuevos análisis hasta mañana o hasta subir el tope diario."}
            </div>
            {subTab !== "config" ? (
              <button
                type="button"
                className="mini-btn"
                onClick={() => {
                  setSubTab("config");
                  window.setTimeout(() => dailyInputRef.current?.focus(), 40);
                }}
              >
                Ajustar tope
              </button>
            ) : (
              <button type="button" className="mini-btn" onClick={() => dailyInputRef.current?.focus()}>
                Ir al tope diario
              </button>
            )}
          </div>
        )}

        {!data.configured && (
          <div className="mn-banner err">
            Falta el token de Slack del board. Necesita el scope <span className="mono">search:read</span> además de{" "}
            <span className="mono">chat:write</span>.
          </div>
        )}

        {error !== "" && <div className="mn-banner err">{error}</div>}
      </div>

      {/* Sub-navigation: Configuración vs Actividad */}
      <div className="mn-subtabs" role="tablist" aria-label="Secciones de menciones">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "config"}
          className={`mn-subtab${subTab === "config" ? " on" : ""}`}
          onClick={() => setSubTab("config")}
        >
          <span>Configuración</span>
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
          {(data.queued > 0 || data.running > 0 || threadCounts.failed > 0) && (
            <span className={`mn-subtab-badge mono${threadCounts.failed > 0 ? " err" : ""}`}>
              {data.running > 0 ? `${data.running} activos` : data.queued > 0 ? `${data.queued} en cola` : `${threadCounts.failed} fallos`}
            </span>
          )}
        </button>
        <span className="grow" />
        {feedback !== "" && <span className="mn-saved-pill">{feedback}</span>}
      </div>

      {subTab === "config" ? (
        <form className="mn-form" onSubmit={handleSave} noValidate>
          {/* Card 1: Presupuesto y límites */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Presupuesto y límites</h3>
              <p>Controlá cuánto puede gastar cada sesión individual y el máximo total del día.</p>
            </div>
            <div className="mn-grid2">
              <MetricInput
                id="mn-budget-session"
                label="Tope por sesión"
                hint="Máximo que puede gastar Claude en un solo análisis (mín. $0.10)."
                value={draft.maxBudgetUsd}
                onChange={(v) => patchDraft("maxBudgetUsd", v)}
                prefix="$"
                suffix="USD"
                decimal
                error={validation.errors.maxBudgetUsd}
              />
              <MetricInput
                id="mn-budget-daily"
                label="Tope diario"
                hint="Gasto total máximo por día; al superarlo, la cola pausa hasta mañana."
                value={draft.maxDailyUsd}
                onChange={(v) => patchDraft("maxDailyUsd", v)}
                prefix="$"
                suffix="USD"
                decimal
                error={validation.errors.maxDailyUsd}
                inputRef={dailyInputRef}
              />
            </div>

            {budgetExceedsDaily && (
              <div className="mn-inline-warn">
                El tope por sesión ({formatUsd(roundUsd(parsedBudget))}) es mayor que el tope diario ({formatUsd(roundUsd(parsedDaily))}). Una sola sesión podría agotar el cupo del día.
              </div>
            )}

            <div className="mn-grid2">
              <MetricInput
                id="mn-concurrent"
                label="Sesiones en paralelo"
                hint="Cantidad máxima de análisis simultáneos (1 a 20)."
                value={draft.maxConcurrent}
                onChange={(v) => patchDraft("maxConcurrent", v)}
                suffix="sesiones"
                error={validation.errors.maxConcurrent}
              />
              <MetricInput
                id="mn-timeout"
                label="Timeout por sesión"
                hint="Corta el análisis si supera este tiempo."
                value={draft.sessionTimeoutMin}
                onChange={(v) => patchDraft("sessionTimeoutMin", v)}
                suffix="min"
                error={validation.errors.sessionTimeoutMin}
              />
            </div>
          </section>

          {/* Card 2: Frecuencia y horario */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Frecuencia y horario</h3>
              <p>Cuándo el watcher busca menciones nuevas automáticamente.</p>
            </div>
            <div className="mn-grid3">
              <MetricInput
                id="mn-interval"
                label="Revisar cada"
                hint="Mínimo 15 segundos."
                value={draft.intervalSec}
                onChange={(v) => patchDraft("intervalSec", v)}
                suffix="seg"
                error={validation.errors.intervalSec}
              />
              <MetricInput
                id="mn-from-hour"
                label="Desde"
                hint="Hora local (0–23)."
                value={draft.fromHour}
                onChange={(v) => patchDraft("fromHour", v)}
                suffix="hs"
                error={validation.errors.fromHour}
              />
              <MetricInput
                id="mn-to-hour"
                label="Hasta"
                hint="Hora local (1–24)."
                value={draft.toHour}
                onChange={(v) => patchDraft("toHour", v)}
                suffix="hs"
                error={validation.errors.toHour}
              />
            </div>

            <div className="mn-toggle-row compact">
              <div className="mn-toggle-copy">
                <label htmlFor="mn-weekdays" className="mn-toggle-title">
                  Solo días hábiles
                </label>
                <span className="mn-fhint">No corre automáticamente sábados ni domingos.</span>
              </div>
              <Switch
                id="mn-weekdays"
                checked={draft.weekdaysOnly}
                onChange={(v) => patchDraft("weekdaysOnly", v)}
                ariaLabel="Solo días hábiles"
              />
            </div>

            {scheduleSummary !== "" && <div className="mn-sched-pill mono">{scheduleSummary}</div>}
          </section>

          {/* Card 3: Filtros e indicaciones */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Filtros e indicaciones</h3>
              <p>Descartá ruido de canales o bots y agregá contexto extra para Claude.</p>
            </div>

            <TagListEditor
              id="mn-ignored-channels"
              label="Canales ignorados"
              hint="Nombre o ID de Slack. Presioná Enter o coma para agregar; podés pegar varios separados por coma."
              placeholder="Ej: notifications, C01234567"
              prefix="#"
              items={draft.ignoredChannels}
              pending={pendingChannels}
              onPendingChange={setPendingChannels}
              onChange={(next) => patchDraft("ignoredChannels", next)}
            />

            <TagListEditor
              id="mn-ignored-users"
              label="Autores ignorados (apps que escriben como usuario)"
              hint="ID o nombre de usuario en Slack cuyos mensajes se descartan como bots."
              placeholder="Ej: U04HWVD9UQ6, github"
              items={draft.ignoredUsers}
              pending={pendingUsers}
              onPendingChange={setPendingUsers}
              onChange={(next) => patchDraft("ignoredUsers", next)}
            />

            <div className="mn-f">
              <label htmlFor="mn-extra" className="mn-flabel">
                Indicaciones extra para el análisis
              </label>
              <textarea
                id="mn-extra"
                name="mn-extra"
                className="mn-textarea"
                rows={3}
                value={draft.extraInstructions}
                onChange={(e) => patchDraft("extraInstructions", e.target.value)}
                placeholder="Contexto o reglas extra que Claude debe tener en cuenta al analizar menciones…"
                {...NO_AUTOFILL}
              />
            </div>
          </section>

          {/* Card 4: Automatizaciones adicionales */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Otras fuentes automáticas</h3>
              <p>Usan el mismo watcher, presupuesto y cola de sesiones.</p>
            </div>

            <div className="mn-toggle-row">
              <div className="mn-toggle-copy">
                <label htmlFor="mn-pr-review" className="mn-toggle-title">
                  PRs que te pasan por DM <span className="mn-chip mono">{cfg.prRepoOwner}</span>
                </label>
                <span className="mn-fhint">
                  Revisa con tu checklist cada PR recibido por privado. Al apretar <b>Aprobar en GitHub</b>, confirma CI verde, sin conflictos, sin hallazgos P0/P1 y el mismo head revisado.
                </span>
              </div>
              <Switch
                id="mn-pr-review"
                checked={draft.prReviewEnabled}
                onChange={(v) => patchDraft("prReviewEnabled", v)}
                ariaLabel="Revisar los PRs que me pasan por DM"
              />
            </div>

            <div className="mn-divider" />

            <div className="mn-toggle-row">
              <div className="mn-toggle-copy">
                <label htmlFor="mn-issue-review" className="mn-toggle-title">
                  Autopilot · tareas del sprint en Mirror
                </label>
                <span className="mn-fhint">
                  Analiza tus tareas sin iniciar del sprint activo para detectar candidatas. <b>Mandar al autopilot</b> en Bandeja es tu único click de escritura en Mirror.
                </span>
              </div>
              <Switch
                id="mn-issue-review"
                checked={draft.issueReviewEnabled}
                onChange={(v) => patchDraft("issueReviewEnabled", v)}
                ariaLabel="Analizar las tareas del sprint"
              />
            </div>

            {draft.issueReviewEnabled && (
              <div className="mn-subbox">
                <div className="mn-grid2">
                  <MetricInput
                    id="mn-issue-interval"
                    label="Revisar sprint cada"
                    hint="Mínimo 5 minutos."
                    value={draft.issueIntervalMin}
                    onChange={(v) => patchDraft("issueIntervalMin", v)}
                    suffix="min"
                    error={validation.errors.issueIntervalMin}
                  />
                </div>
                <div className="mn-query mono" title={cfg.issueQuery}>
                  {cfg.issueQuery}
                </div>
              </div>
            )}
          </section>

          {/* Sticky Save Bar */}
          <div className={`mn-savebar${dirty ? " dirty" : ""}`}>
            <div className="mn-savebar-status">
              {dirty ? (
                <>
                  <i className="mn-dirty-dot" />
                  <span>Tenés cambios sin guardar</span>
                </>
              ) : feedback !== "" ? (
                <span className="mn-saved-inline">{feedback}</span>
              ) : (
                <span className="mn-fhint">Todos los cambios están guardados.</span>
              )}
            </div>
            <div className="mn-savebar-acts">
              {dirty && (
                <button type="button" className="mn-btn ghost" onClick={handleDiscard} disabled={saving}>
                  Descartar
                </button>
              )}
              <button
                type="submit"
                className={`mn-btn${dirty ? " primary" : ""}`}
                disabled={!dirty || saving || validation.parsed === null}
              >
                {saving ? "Guardando…" : "Guardar cambios"}
                {dirty && <kbd>⌘S</kbd>}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="mn-activity">
          {/* Hilos */}
          <section className="set-card">
            <div className="mn-act-head">
              <div>
                <h3>Hilos recientes</h3>
                <p>Últimas menciones, PRs y tareas procesadas por el watcher.</p>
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
              <div className="mn-empty">No hay hilos para mostrar en este filtro.</div>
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
                      <button type="button" className="ghost" onClick={() => showLog(t.key)}>
                        {log?.key === t.key ? "Ocultar log" : "Log"}
                      </button>
                      {(t.status === "done" || t.status === "failed") && (
                        <button type="button" className="ghost" onClick={() => retryMention(t.key).then(load)}>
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

          {/* Corridas */}
          <section className="set-card">
            <div className="set-card-head">
              <h3>Historial de corridas</h3>
              <p>Hacé click en una corrida con movimientos para ver qué se encoló o descartó.</p>
            </div>
            <div className="rows">
              {data.runs.length === 0 && <div className="mn-empty">Sin corridas todavía.</div>}
              {data.runs.map((r, n) => {
                const id = `${r.at}-${n}`;
                const detail = r.skipped.length + r.queued.length + r.updated.length + r.launched.length > 0;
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
