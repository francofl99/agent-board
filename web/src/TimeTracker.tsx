import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addManualTimeEntry,
  deleteManualTimeEntry,
  getTimeReport,
  saveTimeEntryOverride,
  saveTimeSessionOverride,
  syncCalendarNow,
  updateManualTimeEntry,
} from "./api";
import {
  ago,
  dayHeading,
  formatClockMs,
  formatDurationMs,
  localYmd,
  parseLocalYmd,
  shortModel,
  usd,
} from "./format";
import { PROVIDER_LABEL, ProviderIcon } from "./ProviderIcon";
import { projectHue } from "./sessions";
import { DailyChart, ProjectDonut } from "./TimeCharts";
import { EntryEditorModal, SessionEditorModal } from "./TimeEditors";
import type {
  EntryOverridePatch,
  ManualEntryInput,
  SessionOverridePatch,
  TimeEntry,
  TimeReport,
  TimeSessionSummary,
} from "./types";

type Preset = "today" | "yesterday" | "this_week" | "last_week" | "7d" | "30d" | "this_month" | "6m" | "custom";
type GroupMode = "day" | "session" | "project";

const GAP_OPTIONS = [5, 10, 15, 30, 60];

function shiftDays(ymd: string, delta: number): string {
  const d = parseLocalYmd(ymd);
  d.setDate(d.getDate() + delta);
  return localYmd(d);
}

function rangeForPreset(preset: Preset): { from: string; to: string } {
  const today = localYmd(new Date());
  if (preset === "today") return { from: today, to: today };
  if (preset === "yesterday") {
    const y = shiftDays(today, -1);
    return { from: y, to: y };
  }
  if (preset === "this_week") {
    const d = parseLocalYmd(today);
    const monOffset = (d.getDay() + 6) % 7;
    return { from: shiftDays(today, -monOffset), to: today };
  }
  if (preset === "last_week") {
    const d = parseLocalYmd(today);
    const monOffset = (d.getDay() + 6) % 7;
    const thisMon = shiftDays(today, -monOffset);
    return { from: shiftDays(thisMon, -7), to: shiftDays(thisMon, -1) };
  }
  if (preset === "this_month") {
    const now = new Date();
    const first = new Date(now.getFullYear(), now.getMonth(), 1);
    return { from: localYmd(first), to: today };
  }
  if (preset === "30d") {
    return { from: shiftDays(today, -29), to: today };
  }
  if (preset === "6m") {
    return { from: shiftDays(today, -179), to: today };
  }
  return { from: shiftDays(today, -6), to: today };
}

function daysBetween(from: string, to: string): number {
  const a = parseLocalYmd(from).getTime();
  const b = parseLocalYmd(to).getTime();
  return Math.max(1, Math.round((b - a) / 86_400_000) + 1);
}

function DayRibbon({ date, entries }: { date: string; entries: TimeEntry[] }) {
  const dayStart = parseLocalYmd(date).getTime();
  const dayLen = 86_400_000;
  return (
    <div className="tm-ribbon" title="Distribución horaria del día (00:00 – 24:00)" aria-hidden="true">
      {entries
        .filter((e) => !e.hidden)
        .map((e) => {
          const left = Math.max(0, Math.min(100, ((e.startMs - dayStart) / dayLen) * 100));
          const right = Math.max(left + 0.5, Math.min(100, ((e.endMs - dayStart) / dayLen) * 100));
          return (
            <span
              key={e.id}
              className="tm-ribbon-seg"
              style={
                {
                  left: `${left}%`,
                  width: `${Math.max(0.7, right - left)}%`,
                  "--h": projectHue(e.project),
                } as CSSProperties
              }
            />
          );
        })}
    </div>
  );
}

function ProjectPill({ name, onClick }: { name: string; onClick?: () => void }) {
  if (onClick) {
    return (
      <button
        type="button"
        className="tm-proj-pill"
        style={{ "--h": projectHue(name) } as CSSProperties}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        title={`Filtrar por ${name}`}
      >
        <i />
        <span>{name}</span>
      </button>
    );
  }
  return (
    <span className="tm-proj-pill" style={{ "--h": projectHue(name) } as CSSProperties}>
      <i />
      <span>{name}</span>
    </span>
  );
}

interface EntryRowProps {
  e: TimeEntry;
  showDate?: boolean;
  showProject?: boolean;
  onEdit: (e: TimeEntry) => void;
  onToggleHidden: (e: TimeEntry) => void;
  onFilterProject: (p: string) => void;
  onFilterTag: (t: string) => void;
}

function EntryRow({
  e,
  showDate = false,
  showProject = true,
  onEdit,
  onToggleHidden,
  onFilterProject,
  onFilterTag,
}: EntryRowProps) {
  return (
    <div className={`tm-entry${e.live ? " live" : ""}${e.hidden ? " hidden" : ""}`}>
      <span className={`lprov ${e.provider}`} title={PROVIDER_LABEL[e.provider] ?? e.provider}>
        <ProviderIcon provider={e.provider} size={11} />
      </span>

      <div className="tm-entry-main" onClick={() => onEdit(e)}>
        <div className="tm-entry-title-row">
          {e.live && <i className="tm-live-dot" title="Sesión activa ahora" />}
          <span className="tm-entry-title">{e.title}</span>
          {e.hostName && (
            <span className="lhost-pill mono" title={`Servidor remoto: ${e.hostName}`}>
              {e.hostName}
            </span>
          )}
          {e.edited && <span className="tm-badge">editada</span>}
          {e.kind === "manual" && <span className="tm-badge manual">manual</span>}
          {e.hidden && <span className="tm-badge muted">oculta</span>}
          {e.tags.map((t) => (
            <button
              key={t}
              type="button"
              className="tm-tag-chip"
              onClick={(ev) => {
                ev.stopPropagation();
                onFilterTag(t);
              }}
            >
              #{t}
            </button>
          ))}
        </div>
        {(e.notes !== "" || e.gitBranch) && (
          <div className="tm-entry-sub">
            {e.gitBranch && <span className="mono tm-branch">{e.gitBranch}</span>}
            {e.notes !== "" && <span className="tm-notes">{e.notes}</span>}
          </div>
        )}
      </div>

      <div className="tm-entry-where">
        {showProject && <ProjectPill name={e.project} onClick={() => onFilterProject(e.project)} />}
      </div>

      <div className="tm-entry-span mono">
        {showDate && <span className="tm-entry-date">{dayHeading(e.date)}</span>}
        <span>
          {formatClockMs(e.startMs)} – {e.live ? "ahora" : formatClockMs(e.endMs)}
        </span>
      </div>

      <div className="tm-entry-dur mono">{formatDurationMs(e.durationMs)}</div>

      <div className="tm-entry-acts">
        <button type="button" onClick={() => onEdit(e)} title="Editar entrada" aria-label="Editar">
          <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        {e.kind === "auto" && (
          <button
            type="button"
            onClick={() => onToggleHidden(e)}
            title={e.hidden ? "Mostrar en reportes" : "Ocultar del reporte"}
            aria-label={e.hidden ? "Mostrar" : "Ocultar"}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
              {e.hidden ? (
                <path
                  d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                />
              ) : (
                <path
                  d="M3 3l18 18M10.6 10.6a2.8 2.8 0 0 0 3.8 3.8M9.9 5.2A10.7 10.7 0 0 1 12 5c6.2 0 10 7 10 7a17 17 0 0 1-3.3 4.3M6.5 6.6A17 17 0 0 0 2 12s3.8 7 10 7a10.4 10.4 0 0 0 4.3-.9"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              )}
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

interface Props {
  initialProject?: string;
  initialQuery?: string;
  onConsumeInitial?: () => void;
}

export function TimeTracker({ initialProject = "", initialQuery = "", onConsumeInitial }: Props) {
  const initial = useMemo(() => rangeForPreset("7d"), []);
  const [preset, setPreset] = useState<Preset>("7d");
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [gap, setGap] = useState(15);
  const [project, setProject] = useState(initialProject);
  const [provider, setProvider] = useState("");
  const [tag, setTag] = useState("");
  const [query, setQuery] = useState(initialQuery);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [groupMode, setGroupMode] = useState<GroupMode>("day");
  const [openSessions, setOpenSessions] = useState<Record<string, boolean>>({});

  const [report, setReport] = useState<TimeReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [creatingManual, setCreatingManual] = useState(false);
  const [editingEntry, setEditingEntry] = useState<TimeEntry | null>(null);
  const [editingSession, setEditingSession] = useState<TimeSessionSummary | null>(null);
  const [syncingCal, setSyncingCal] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialProject !== "" || initialQuery !== "") {
      if (initialProject !== "") setProject(initialProject);
      if (initialQuery !== "") setQuery(initialQuery);
      onConsumeInitial?.();
    }
  }, [initialProject, initialQuery, onConsumeInitial]);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await getTimeReport({
          from,
          to,
          gap,
          project: project || undefined,
          provider: provider || undefined,
          tag: tag || undefined,
          q: query.trim() || undefined,
          includeHidden,
        });
        setReport(res);
        setError("");
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [from, to, gap, project, provider, tag, query, includeHidden]
  );

  useEffect(() => {
    const t = window.setTimeout(() => load(false), query === "" ? 0 : 180);
    return () => window.clearTimeout(t);
  }, [load, query]);

  useEffect(() => {
    const id = window.setInterval(() => load(true), 15_000);
    return () => window.clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (selectedDay && (selectedDay < from || selectedDay > to)) setSelectedDay(null);
  }, [from, to, selectedDay]);

  const applyPreset = (p: Preset) => {
    const r = rangeForPreset(p);
    setPreset(p);
    setFrom(r.from);
    setTo(r.to);
    setSelectedDay(null);
  };

  const stepPeriod = (dir: -1 | 1) => {
    const span = daysBetween(from, to);
    const today = localYmd(new Date());
    const maxDays = report?.meta.maxRangeDays ?? report?.meta.windowDays ?? 30;
    const minDay = shiftDays(today, -(maxDays - 1));
    let nextFrom = shiftDays(from, dir * span);
    let nextTo = shiftDays(to, dir * span);
    if (nextTo > today) {
      nextTo = today;
      nextFrom = shiftDays(today, -(span - 1));
    }
    if (nextFrom < minDay) {
      nextFrom = minDay;
      nextTo = shiftDays(minDay, span - 1);
      if (nextTo > today) nextTo = today;
    }
    setPreset("custom");
    setFrom(nextFrom);
    setTo(nextTo);
    setSelectedDay(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (creatingManual || editingEntry !== null || editingSession !== null) return;
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";
      if (e.key === "Escape") {
        if (typing) searchRef.current?.blur();
        else if (query !== "") setQuery("");
        else if (selectedDay !== null) setSelectedDay(null);
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "n") {
        e.preventDefault();
        setCreatingManual(true);
      } else if (e.key === "1") setGroupMode("day");
      else if (e.key === "2") setGroupMode("session");
      else if (e.key === "3") setGroupMode("project");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [creatingManual, editingEntry, editingSession, query, selectedDay]);

  const handleCreateManual = async (input: ManualEntryInput) => {
    await addManualTimeEntry(input);
    await load(true);
  };

  const handleUpdateManual = async (id: string, input: ManualEntryInput) => {
    await updateManualTimeEntry(id, input);
    await load(true);
  };

  const handleDeleteManual = async (id: string) => {
    await deleteManualTimeEntry(id);
    await load(true);
  };

  const handleSaveEntryOverride = async (entryId: string, patch: EntryOverridePatch) => {
    await saveTimeEntryOverride(entryId, patch);
    await load(true);
  };

  const handleSaveSessionOverride = async (sessionId: string, patch: SessionOverridePatch) => {
    await saveTimeSessionOverride(sessionId, patch);
    await load(true);
  };

  const handleToggleEntryHidden = async (e: TimeEntry) => {
    await saveTimeEntryOverride(e.id, { hidden: !e.hidden });
    await load(true);
  };

  const handleSyncCalendar = async () => {
    if (syncingCal) return;
    setSyncingCal(true);
    try {
      await syncCalendarNow(false);
      await load(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncingCal(false);
    }
  };

  const filteredEntries = useMemo(() => {
    const list = report?.entries ?? [];
    if (!selectedDay) return list;
    return list.filter((e) => e.date === selectedDay);
  }, [report, selectedDay]);

  const filteredSessions = useMemo(() => {
    const list = report?.sessions ?? [];
    if (!selectedDay) return list;
    return list
      .map((s) => {
        const entries = s.entries.filter((e) => e.date === selectedDay);
        if (entries.length === 0) return null;
        return {
          ...s,
          entries,
          blockCount: entries.length,
          totalMs: entries.filter((e) => !e.hidden).reduce((acc, e) => acc + e.durationMs, 0),
        };
      })
      .filter((s): s is TimeSessionSummary => s !== null);
  }, [report, selectedDay]);

  const entriesByDay = useMemo(() => {
    const map = new Map<string, TimeEntry[]>();
    for (const e of filteredEntries) {
      const list = map.get(e.date) ?? [];
      list.push(e);
      map.set(e.date, list);
    }
    const dailyLookup = new Map((report?.daily ?? []).map((d) => [d.date, d]));
    return [...map.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, entries]) => ({
        date,
        entries,
        totalMs:
          dailyLookup.get(date)?.totalMs ?? entries.filter((e) => !e.hidden).reduce((a, e) => a + e.durationMs, 0),
        wallClockMs: dailyLookup.get(date)?.wallClockMs ?? 0,
      }));
  }, [filteredEntries, report]);

  const entriesByProject = useMemo(() => {
    const map = new Map<string, TimeEntry[]>();
    for (const e of filteredEntries) {
      const list = map.get(e.project) ?? [];
      list.push(e);
      map.set(e.project, list);
    }
    const projLookup = new Map((report?.byProject ?? []).map((p) => [p.project, p]));
    return [...map.entries()]
      .map(([proj, entries]) => ({
        project: proj,
        entries,
        totalMs: entries.filter((e) => !e.hidden).reduce((a, e) => a + e.durationMs, 0),
        wallClockMs: projLookup.get(proj)?.wallClockMs ?? 0,
        share: projLookup.get(proj)?.share ?? 0,
        costUsd: entries.filter((e) => !e.hidden).reduce((a, e) => a + e.costUsd, 0),
      }))
      .sort((a, b) => b.totalMs - a.totalMs);
  }, [filteredEntries, report]);

  const summary = report?.summary;
  const avgRealPerDay = summary && summary.activeDays > 0 ? summary.wallClockMs / summary.activeDays : 0;
  const avgTotalPerDay = summary && summary.activeDays > 0 ? summary.totalMs / summary.activeDays : 0;
  const hasFilters = project !== "" || provider !== "" || tag !== "" || query !== "" || selectedDay !== null;
  const today = localYmd(new Date());
  const maxRangeDays = report?.meta.maxRangeDays ?? report?.meta.windowDays ?? 30;
  const minDate = shiftDays(today, -(maxRangeDays - 1));
  const cal = report?.meta.calendar;
  const projectOrder = useMemo(() => (report?.byProject ?? []).map((p) => p.project), [report]);

  const clearFilters = () => {
    setProject("");
    setProvider("");
    setTag("");
    setQuery("");
    setSelectedDay(null);
  };

  return (
    <div className="list tm-view">
      {/* Unified compact top bar */}
      <div className="lhead tm-head">
        <div className="tm-presets" role="group" aria-label="Rango de fechas">
          {(
            [
              ["today", "Hoy"],
              ["yesterday", "Ayer"],
              ["this_week", "Semana"],
              ["last_week", "Sem. pas."],
              ["7d", "7d"],
              ["this_month", "Mes"],
              ["30d", "30d"],
              ...(cal?.connected ? ([["6m", "6m"]] as [Preset, string][]) : []),
            ] as [Preset, string][]
          ).map(([id, lbl]) => (
            <button key={id} type="button" className={preset === id ? "on" : ""} onClick={() => applyPreset(id)}>
              {lbl}
            </button>
          ))}
        </div>

        <div className="tm-date-nav">
          <button type="button" className="tm-step" onClick={() => stepPeriod(-1)} title="Período anterior">
            ‹
          </button>
          <input
            type="date"
            value={from}
            min={minDate}
            max={to}
            onChange={(e) => {
              if (e.target.value) {
                setPreset("custom");
                setFrom(e.target.value);
              }
            }}
            aria-label="Desde"
          />
          <span className="tm-dash">–</span>
          <input
            type="date"
            value={to}
            min={from}
            max={today}
            onChange={(e) => {
              if (e.target.value) {
                setPreset("custom");
                setTo(e.target.value);
              }
            }}
            aria-label="Hasta"
          />
          <button
            type="button"
            className="tm-step"
            disabled={to >= today}
            onClick={() => stepPeriod(1)}
            title="Período siguiente"
          >
            ›
          </button>
        </div>

        <span className="grow" />

        <label className="lsearch">
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.4" />
            <line x1="15.5" y1="15.5" x2="21" y2="21" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
          <input ref={searchRef} value={query} placeholder="Buscar sesión, rama, tag…" onChange={(e) => setQuery(e.target.value)} />
          <kbd>/</kbd>
        </label>

        <button type="button" className="tm-add-btn" onClick={() => setCreatingManual(true)} title="Agregar entrada manual (n)">
          <span>+ Manual</span>
          <kbd>n</kbd>
        </button>
      </div>

      {/* Slim secondary filter strip */}
      <div className="tm-subbar">
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Proyecto">
          <option value="">Todos los proyectos</option>
          {(report?.facets.projects ?? []).map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>

        <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Proveedor">
          <option value="">Todos los orígenes</option>
          <option value="claude">Claude Code</option>
          <option value="antigravity">Antigravity</option>
          <option value="codex">Codex</option>
          <option value="calendar">Google Meet</option>
          <option value="manual">Manual</option>
        </select>

        {(report?.facets.tags.length ?? 0) > 0 && (
          <select value={tag} onChange={(e) => setTag(e.target.value)} aria-label="Tag">
            <option value="">Todos los tags</option>
            {(report?.facets.tags ?? []).map((t) => (
              <option key={t} value={t}>
                #{t}
              </option>
            ))}
          </select>
        )}

        <label className="tm-gap-select" title="Inactividad mínima para separar una sesión en dos bloques">
          <span>Pausa</span>
          <select value={gap} onChange={(e) => setGap(Number(e.target.value))}>
            {GAP_OPTIONS.map((g) => (
              <option key={g} value={g}>
                {g}m
              </option>
            ))}
          </select>
        </label>

        {summary && (summary.hiddenCount > 0 || includeHidden) && (
          <button
            type="button"
            className={`tm-pill-toggle${includeHidden ? " on" : ""}`}
            onClick={() => setIncludeHidden((v) => !v)}
          >
            Ocultas ({summary.hiddenCount})
          </button>
        )}

        {selectedDay && (
          <button type="button" className="tm-pill-toggle on" onClick={() => setSelectedDay(null)}>
            Día: {dayHeading(selectedDay)} ×
          </button>
        )}

        {hasFilters && (
          <button type="button" className="tm-clear" onClick={clearFilters}>
            Limpiar filtros
          </button>
        )}

        <span className="grow" />

        {cal?.connected && (
          <button
            type="button"
            className={`tm-cal-btn${cal.error ? " err" : ""}`}
            onClick={handleSyncCalendar}
            disabled={syncingCal || cal.syncing}
            title={
              cal.error
                ? `Google Calendar (${cal.accountEmail || "conectado"}): ${cal.error} — click para reintentar`
                : `Google Calendar (${cal.accountEmail || "conectado"}) · ${cal.eventCount} meets${cal.lastSyncAt ? ` · sync hace ${ago(cal.lastSyncAt)}` : ""} — click para sincronizar ahora`
            }
          >
            <ProviderIcon provider="calendar" size={11} />
            <span>{syncingCal || cal.syncing ? "Sincronizando…" : cal.error ? "Calendar !" : "Meets"}</span>
          </button>
        )}
        {summary && summary.activeNowCount > 0 && (
          <span className="lcount work">
            <b>{summary.activeNowCount}</b>
            <span>trackeando</span>
          </span>
        )}
        {loading && report !== null && <span className="tm-syncing mono">actualizando…</span>}
      </div>

      {error !== "" && (
        <div style={{ padding: "10px 20px 0" }}>
          <div className="iwarn">No se pudo cargar el reporte de tiempos: {error}</div>
        </div>
      )}

      {report === null && loading ? (
        <div className="lscroll">
          <div className="lcontent full">
            <div className="lempty">
              <b>Analizando sesiones de los últimos 30 días…</b>
              <span>La primera vez indexa los transcripts locales en caché; después es instantáneo.</span>
            </div>
          </div>
        </div>
      ) : report !== null ? (
        /* Full-bleed Master-Detail Split: Left KPIs + Entries | Right Sticky Analytics */
        <div className="tm-split">
          {/* LEFT: Primary Work Area */}
          <div className="tm-main-col">
            <div className="tm-kpis">
              <div className="tm-kpi">
                <span className="tm-kpi-lbl">Sesiones</span>
                <b className="tm-kpi-val mono">{formatDurationMs(report.summary.totalMs)}</b>
                <span className="tm-kpi-sub mono">
                  {report.summary.sessionCount} ses. · {report.summary.entryCount} bloques
                </span>
              </div>

              <div className="tm-kpi ok">
                <span className="tm-kpi-lbl">Tiempo real</span>
                <b className="tm-kpi-val mono">{formatDurationMs(report.summary.wallClockMs)}</b>
                <span className="tm-kpi-sub mono">
                  {report.summary.overlapMs > 60_000
                    ? `${report.summary.parallelism.toFixed(1)}× paralelo · ${formatDurationMs(report.summary.overlapMs)} solap.`
                    : "Sin solapamientos"}
                </span>
              </div>

              <div className="tm-kpi">
                <span className="tm-kpi-lbl">Prom. diario</span>
                <b className="tm-kpi-val mono">{formatDurationMs(avgRealPerDay)}</b>
                <span className="tm-kpi-sub mono">
                  {report.summary.activeDays}d · {formatDurationMs(avgTotalPerDay)} ses.
                </span>
              </div>

              <div className="tm-kpi">
                <span className="tm-kpi-lbl">Costo est.</span>
                <b className="tm-kpi-val mono">{usd(report.summary.totalCostUsd)}</b>
                <span className="tm-kpi-sub mono">
                  {report.summary.projectCount} proy. · {report.meta.windowDays}d
                </span>
              </div>
            </div>

            <div className="tm-log-head">
              <div className="tm-seg" role="group" aria-label="Agrupación de entradas">
                <button className={groupMode === "day" ? "on" : ""} onClick={() => setGroupMode("day")}>
                  Por día <kbd>1</kbd>
                </button>
                <button className={groupMode === "session" ? "on" : ""} onClick={() => setGroupMode("session")}>
                  Por sesión <kbd>2</kbd>
                </button>
                <button className={groupMode === "project" ? "on" : ""} onClick={() => setGroupMode("project")}>
                  Por proyecto <kbd>3</kbd>
                </button>
              </div>
              <span className="tm-log-count mono">
                {filteredEntries.length} {filteredEntries.length === 1 ? "entrada" : "entradas"}
                {selectedDay ? ` · ${dayHeading(selectedDay)}` : ""}
              </span>
            </div>

            {filteredEntries.length === 0 ? (
              <div className="lempty">
                <b>Sin registros de tiempo en esta selección</b>
                <span>Probá ampliar el rango de fechas, limpiar los filtros o cargar una entrada manual.</span>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                  {hasFilters && <button onClick={clearFilters}>Limpiar filtros</button>}
                  <button onClick={() => setCreatingManual(true)}>+ Entrada manual</button>
                </div>
              </div>
            ) : groupMode === "day" ? (
              <div className="tm-groups">
                {entriesByDay.map((day) => (
                  <section key={day.date} className="tm-day-group">
                    <div className="tm-day-head">
                      <b className="tm-day-title">{dayHeading(day.date)}</b>
                      <DayRibbon date={day.date} entries={day.entries} />
                      <span className="tm-day-totals mono">
                        {day.wallClockMs > 0 && day.wallClockMs < day.totalMs && (
                          <span className="real" title="Tiempo real sin solapamientos">
                            real {formatDurationMs(day.wallClockMs)}
                          </span>
                        )}
                        <b>{formatDurationMs(day.totalMs)}</b>
                      </span>
                    </div>
                    <div className="tm-entry-list">
                      {day.entries.map((e) => (
                        <EntryRow
                          key={e.id}
                          e={e}
                          onEdit={setEditingEntry}
                          onToggleHidden={handleToggleEntryHidden}
                          onFilterProject={setProject}
                          onFilterTag={setTag}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            ) : groupMode === "session" ? (
              <div className="tm-groups">
                {filteredSessions.map((s) => {
                  const isOpen = openSessions[s.sessionId] === true;
                  return (
                    <section key={s.sessionId} className={`tm-sess-card${s.hidden ? " hidden" : ""}${isOpen ? " open" : ""}`}>
                      <div
                        className="tm-sess-head"
                        onClick={() => setOpenSessions((o) => ({ ...o, [s.sessionId]: !o[s.sessionId] }))}
                      >
                        <span className={`tm-chev${isOpen ? " open" : ""}`} aria-hidden="true">
                          ▸
                        </span>
                        <span className={`lprov ${s.provider}`} title={PROVIDER_LABEL[s.provider] ?? s.provider}>
                          <ProviderIcon provider={s.provider} size={11} />
                        </span>
                        <div className="tm-entry-main">
                          <div className="tm-entry-title-row">
                            {s.live && <i className="tm-live-dot" title="Sesión activa ahora" />}
                            <span className="tm-entry-title">{s.title}</span>
                            {s.hostName && (
                              <span className="lhost-pill mono" title={`Servidor remoto: ${s.hostName}`}>
                                {s.hostName}
                              </span>
                            )}
                            {s.edited && <span className="tm-badge">editada</span>}
                            {s.hidden && <span className="tm-badge muted">oculta</span>}
                            {s.tags.map((t) => (
                              <button
                                key={t}
                                type="button"
                                className="tm-tag-chip"
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  setTag(t);
                                }}
                              >
                                #{t}
                              </button>
                            ))}
                          </div>
                          <div className="tm-entry-sub mono">
                            <span>
                              {s.blockCount} {s.blockCount === 1 ? "bloque" : "bloques"}
                            </span>
                            {s.gitBranch && <span className="tm-branch">{s.gitBranch}</span>}
                            {s.model && <span>{shortModel(s.model)}</span>}
                            {s.costUsd > 0 && <span>{usd(s.costUsd)}</span>}
                            {s.notes && <span className="tm-notes">{s.notes}</span>}
                          </div>
                        </div>
                        <ProjectPill name={s.project} onClick={() => setProject(s.project)} />
                        <span className="tm-entry-dur mono">{formatDurationMs(s.totalMs)}</span>
                        <div className="tm-entry-acts" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => setEditingSession(s)}
                            title="Editar sesión (nombre, proyecto, tags, ocultar)"
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
                              <path
                                d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </button>
                        </div>
                      </div>

                      {isOpen && (
                        <div className="tm-sess-blocks">
                          {s.entries.map((e) => (
                            <EntryRow
                              key={e.id}
                              e={e}
                              showDate
                              showProject={false}
                              onEdit={setEditingEntry}
                              onToggleHidden={handleToggleEntryHidden}
                              onFilterProject={setProject}
                              onFilterTag={setTag}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  );
                })}
                {filteredEntries.some((e) => e.provider === "calendar" && e.sessionId === null) && (
                  <section className="tm-day-group">
                    <div className="tm-day-head">
                      <b className="tm-day-title">Reuniones puntuales</b>
                      <span className="grow" />
                      <span className="tm-day-totals mono">
                        <b>
                          {formatDurationMs(
                            filteredEntries
                              .filter((e) => e.provider === "calendar" && e.sessionId === null && !e.hidden)
                              .reduce((a, e) => a + e.durationMs, 0)
                          )}
                        </b>
                      </span>
                    </div>
                    <div className="tm-entry-list">
                      {filteredEntries
                        .filter((e) => e.provider === "calendar" && e.sessionId === null)
                        .map((e) => (
                          <EntryRow
                            key={e.id}
                            e={e}
                            showDate
                            onEdit={setEditingEntry}
                            onToggleHidden={handleToggleEntryHidden}
                            onFilterProject={setProject}
                            onFilterTag={setTag}
                          />
                        ))}
                    </div>
                  </section>
                )}
                {filteredEntries.some((e) => e.kind === "manual") && (
                  <section className="tm-day-group">
                    <div className="tm-day-head">
                      <b className="tm-day-title">Entradas manuales</b>
                      <span className="grow" />
                      <span className="tm-day-totals mono">
                        <b>
                          {formatDurationMs(
                            filteredEntries
                              .filter((e) => e.kind === "manual")
                              .reduce((a, e) => a + e.durationMs, 0)
                          )}
                        </b>
                      </span>
                    </div>
                    <div className="tm-entry-list">
                      {filteredEntries
                        .filter((e) => e.kind === "manual")
                        .map((e) => (
                          <EntryRow
                            key={e.id}
                            e={e}
                            showDate
                            onEdit={setEditingEntry}
                            onToggleHidden={handleToggleEntryHidden}
                            onFilterProject={setProject}
                            onFilterTag={setTag}
                          />
                        ))}
                    </div>
                  </section>
                )}
              </div>
            ) : (
              <div className="tm-groups">
                {entriesByProject.map((pg) => (
                  <section key={pg.project} className="tm-day-group">
                    <div className="tm-day-head">
                      <ProjectPill name={pg.project} />
                      <span className="tm-proj-head-meta mono">
                        {pg.entries.length} {pg.entries.length === 1 ? "bloque" : "bloques"}
                        {pg.costUsd > 0 ? ` · ${usd(pg.costUsd)}` : ""}
                      </span>
                      <span className="grow" />
                      <span className="tm-day-totals mono">
                        {pg.wallClockMs > 0 && pg.wallClockMs < pg.totalMs && (
                          <span className="real">real {formatDurationMs(pg.wallClockMs)}</span>
                        )}
                        <b>{formatDurationMs(pg.totalMs)}</b>
                      </span>
                    </div>
                    <div className="tm-entry-list">
                      {pg.entries.map((e) => (
                        <EntryRow
                          key={e.id}
                          e={e}
                          showDate
                          showProject={false}
                          onEdit={setEditingEntry}
                          onToggleHidden={handleToggleEntryHidden}
                          onFilterProject={setProject}
                          onFilterTag={setTag}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>

          {/* RIGHT: Sticky Analytics Inspector */}
          <aside className="tm-side-col" aria-label="Analítica de tiempos">
            <DailyChart
              daily={report.daily}
              entries={report.entries}
              projectOrder={projectOrder}
              selectedDay={selectedDay}
              onSelectDay={setSelectedDay}
            />
            <ProjectDonut
              byProject={report.byProject}
              byProvider={report.byProvider}
              byTag={report.byTag}
              totalMs={report.summary.totalMs}
              wallClockMs={report.summary.wallClockMs}
              selectedProject={project}
              selectedProvider={provider}
              selectedTag={tag}
              onSelectProject={setProject}
              onSelectProvider={setProvider}
              onSelectTag={setTag}
            />
          </aside>
        </div>
      ) : null}

      <div className="lfoot">
        <span className="lnote mono">
          {error !== ""
            ? `error — ${error}`
            : report
              ? `actualizado hace ${ago(report.meta.scannedAt)} · ${report.meta.cachedFiles} archivos en caché${report.meta.calendar?.connected ? ` · ${report.meta.calendar.eventCount} meets` : ""}`
              : ""}
        </span>
        <span>
          <b>n</b> entrada manual
        </span>
        <span>
          <b>1/2/3</b> agrupar
        </span>
        <span>
          <b>/</b> buscar
        </span>
        <span>
          <b>[</b> barra lateral
        </span>
        <span className="lnote" />
      </div>

      {(creatingManual || editingEntry !== null) && (
        <EntryEditorModal
          mode={creatingManual ? "create" : "edit"}
          entry={editingEntry ?? undefined}
          defaultDate={selectedDay ?? to}
          projects={report?.facets.projects ?? []}
          knownTags={report?.facets.tags ?? []}
          onClose={() => {
            setCreatingManual(false);
            setEditingEntry(null);
          }}
          onCreateManual={handleCreateManual}
          onUpdateManual={handleUpdateManual}
          onDeleteManual={handleDeleteManual}
          onSaveOverride={handleSaveEntryOverride}
        />
      )}

      {editingSession !== null && (
        <SessionEditorModal
          session={editingSession}
          projects={report?.facets.projects ?? []}
          knownTags={report?.facets.tags ?? []}
          onClose={() => setEditingSession(null)}
          onSave={handleSaveSessionOverride}
        />
      )}
    </div>
  );
}
