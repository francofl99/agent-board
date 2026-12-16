import { type CSSProperties, useMemo, useState } from "react";
import { compactDay, dayHeading, formatDurationMs, localYmd, parseLocalYmd, shortDay, usd } from "./format";
import { PROVIDER_LABEL, ProviderIcon } from "./ProviderIcon";
import { projectHue } from "./sessions";
import type {
  DailyBucket,
  ProjectBreakdown,
  ProviderBreakdown,
  TagBreakdown,
  TimeEntry,
  TimeProvider,
} from "./types";

function niceMaxMs(maxMs: number): number {
  const mins = maxMs / 60_000;
  if (mins <= 30) return 30 * 60_000;
  if (mins <= 60) return 60 * 60_000;
  if (mins <= 120) return 120 * 60_000;
  const hrs = maxMs / 3_600_000;
  if (hrs <= 4) return 4 * 3_600_000;
  if (hrs <= 6) return 6 * 3_600_000;
  if (hrs <= 8) return 8 * 3_600_000;
  if (hrs <= 12) return 12 * 3_600_000;
  return Math.ceil(hrs / 4) * 4 * 3_600_000;
}

function mergeIntervalsMs(intervals: [number, number][]): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [s, e] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [ns, ne] = sorted[i];
    if (ns <= e) {
      if (ne > e) e = ne;
    } else {
      total += Math.max(0, e - s);
      s = ns;
      e = ne;
    }
  }
  return total + Math.max(0, e - s);
}

interface BarBucket {
  key: string;
  label: string;
  fullLabel: string;
  totalMs: number;
  wallClockMs: number;
  byProject: Record<string, number>;
  clickable: boolean;
}

function buildHourlyBuckets(dateYmd: string, entries: TimeEntry[]): BarBucket[] {
  const dayStart = parseLocalYmd(dateYmd).getTime();
  const buckets = Array.from({ length: 24 }, (_, h) => ({
    h,
    totalMs: 0,
    intervals: [] as [number, number][],
    byProject: {} as Record<string, number>,
  }));

  for (const e of entries) {
    if (e.hidden) continue;
    const s = Math.max(e.startMs, dayStart);
    const end = Math.min(e.endMs, dayStart + 86_400_000);
    if (end <= s) continue;
    let cur = s;
    while (cur < end) {
      const h = Math.floor((cur - dayStart) / 3_600_000);
      if (h < 0 || h >= 24) break;
      const nextH = dayStart + (h + 1) * 3_600_000;
      const segEnd = Math.min(end, nextH);
      const dur = segEnd - cur;
      if (dur > 0) {
        buckets[h].totalMs += dur;
        buckets[h].intervals.push([cur, segEnd]);
        buckets[h].byProject[e.project] = (buckets[h].byProject[e.project] ?? 0) + dur;
      }
      cur = segEnd;
    }
  }

  let firstActive = buckets.findIndex((b) => b.totalMs > 0);
  let lastActive = 23;
  while (lastActive >= 0 && buckets[lastActive].totalMs === 0) lastActive--;

  let fromH = 9;
  let toH = 18;
  if (firstActive !== -1) {
    fromH = Math.max(0, Math.min(firstActive - 1, 9));
    toH = Math.min(23, Math.max(lastActive + 1, fromH + 7));
    if (firstActive > 10) fromH = Math.max(0, firstActive - 1);
    if (toH - fromH < 7) {
      fromH = Math.max(0, toH - 7);
      toH = Math.min(23, fromH + 7);
    }
  }

  return buckets.slice(fromH, toH + 1).map((b) => ({
    key: `${dateYmd}T${String(b.h).padStart(2, "0")}`,
    label: `${String(b.h).padStart(2, "0")}h`,
    fullLabel: `${dayHeading(dateYmd)} · ${String(b.h).padStart(2, "0")}:00–${String((b.h + 1) % 24).padStart(2, "0")}:00`,
    totalMs: b.totalMs,
    wallClockMs: mergeIntervalsMs(b.intervals),
    byProject: b.byProject,
    clickable: false,
  }));
}

function buildWeeklyBuckets(daily: DailyBucket[]): BarBucket[] {
  const weeks = new Map<
    string,
    { start: string; end: string; totalMs: number; wallClockMs: number; byProject: Record<string, number> }
  >();
  for (const d of daily) {
    const dt = parseLocalYmd(d.date);
    const monOffset = (dt.getDay() + 6) % 7;
    dt.setDate(dt.getDate() - monOffset);
    const key = localYmd(dt);
    let w = weeks.get(key);
    if (!w) {
      w = { start: d.date, end: d.date, totalMs: 0, wallClockMs: 0, byProject: {} };
      weeks.set(key, w);
    }
    w.end = d.date;
    w.totalMs += d.totalMs;
    w.wallClockMs += d.wallClockMs;
    for (const [proj, ms] of Object.entries(d.byProject)) {
      w.byProject[proj] = (w.byProject[proj] ?? 0) + ms;
    }
  }
  return [...weeks.entries()].map(([key, w]) => ({
    key,
    label: compactDay(w.start),
    fullLabel: `Semana ${compactDay(w.start)} – ${compactDay(w.end)}`,
    totalMs: w.totalMs,
    wallClockMs: w.wallClockMs,
    byProject: w.byProject,
    clickable: false,
  }));
}

interface DailyChartProps {
  daily: DailyBucket[];
  entries: TimeEntry[];
  projectOrder: string[];
  selectedDay: string | null;
  onSelectDay: (date: string | null) => void;
}

export function DailyChart({ daily, entries, projectOrder, selectedDay, onSelectDay }: DailyChartProps) {
  const [mode, setMode] = useState<"stacked" | "parallel">("stacked");
  const [hovered, setHovered] = useState<string | null>(null);

  const singleDate = selectedDay ?? (daily.length === 1 ? daily[0].date : null);
  const isHourly = singleDate !== null;
  const isWeekly = !isHourly && daily.length > 45;

  const buckets: BarBucket[] = useMemo(() => {
    if (singleDate !== null) {
      return buildHourlyBuckets(singleDate, entries);
    }
    if (daily.length > 45) {
      return buildWeeklyBuckets(daily);
    }
    return daily.map((d) => ({
      key: d.date,
      label: daily.length > 14 ? compactDay(d.date) : shortDay(d.date),
      fullLabel: dayHeading(d.date),
      totalMs: d.totalMs,
      wallClockMs: d.wallClockMs,
      byProject: d.byProject,
      clickable: true,
    }));
  }, [singleDate, entries, daily]);

  const maxRaw = useMemo(
    () => Math.max(0, ...buckets.map((d) => Math.max(d.totalMs, d.wallClockMs))),
    [buckets]
  );
  const scaleMax = niceMaxMs(maxRaw);
  const ticks = [1, 0.5, 0].map((f) => ({
    frac: f,
    label: f === 0 ? "0" : formatDurationMs(scaleMax * f),
  }));

  const hoveredItem = hovered ? buckets.find((d) => d.key === hovered) ?? null : null;
  const dense = buckets.length > 12;

  return (
    <section className="tm-card tm-chart-card">
      <div className="tm-card-head">
        <div>
          <h3>{isHourly ? "Actividad por hora" : isWeekly ? "Actividad semanal" : "Actividad diaria"}</h3>
          <span className="tm-card-sub">
            {isHourly
              ? dayHeading(singleDate!)
              : isWeekly
                ? "Agrupado por semana"
                : mode === "stacked"
                  ? "Click en un día para ver su detalle por hora"
                  : "Tiempo real sin solapar vs suma de sesiones"}
          </span>
        </div>
        <div className="tm-seg" role="group" aria-label="Modo del gráfico">
          <button className={mode === "stacked" ? "on" : ""} onClick={() => setMode("stacked")}>
            Proyectos
          </button>
          <button className={mode === "parallel" ? "on" : ""} onClick={() => setMode("parallel")}>
            Real/Par.
          </button>
        </div>
      </div>

      {hoveredItem && hoveredItem.totalMs > 0 ? (
        <div className="tm-tipbar">
          <b>{hoveredItem.fullLabel}</b>
          <span className="mono">{formatDurationMs(hoveredItem.totalMs)}</span>
          <span className="mono ok">real {formatDurationMs(hoveredItem.wallClockMs)}</span>
          {hoveredItem.wallClockMs > 0 && hoveredItem.totalMs > hoveredItem.wallClockMs && (
            <span className="mono acc">{(hoveredItem.totalMs / hoveredItem.wallClockMs).toFixed(1)}×</span>
          )}
        </div>
      ) : (
        <div className="tm-tipbar idle">
          <span>
            {isHourly
              ? "Pasá el cursor por cada hora para ver el desglose."
              : "Pasá el cursor para inspeccionar o hacé click en un día."}
          </span>
        </div>
      )}

      <div className="tm-bars-wrap">
        <div className="tm-yaxis" aria-hidden="true">
          {ticks.map((t) => (
            <span key={t.frac}>{t.label}</span>
          ))}
        </div>
        <div className="tm-plot">
          <div className="tm-gridlines" aria-hidden="true">
            {ticks.map((t) => (
              <div key={t.frac} className="tm-gridline" />
            ))}
          </div>
          <div className={`tm-bars${dense ? " dense" : ""}`}>
            {buckets.map((d, idx) => {
              const totalPct = scaleMax > 0 ? Math.min(100, (d.totalMs / scaleMax) * 100) : 0;
              const wallPct = scaleMax > 0 ? Math.min(100, (d.wallClockMs / scaleMax) * 100) : 0;
              const isSelected = !isHourly && selectedDay === d.key;
              const showLabel =
                !dense || idx === 0 || idx === buckets.length - 1 || idx % (buckets.length > 18 ? 4 : 2) === 0 || isSelected;
              const orderedProjects = Object.entries(d.byProject).sort(
                (a, b) => projectOrder.indexOf(a[0]) - projectOrder.indexOf(b[0]) || b[1] - a[1]
              );

              return (
                <button
                  key={d.key}
                  type="button"
                  className={`tm-bar-col${isSelected ? " sel" : ""}${d.totalMs === 0 ? " empty" : ""}${!d.clickable ? " static" : ""}`}
                  onMouseEnter={() => setHovered(d.key)}
                  onMouseLeave={() => setHovered((cur) => (cur === d.key ? null : cur))}
                  onClick={() => d.clickable && onSelectDay(isSelected ? null : d.key)}
                  title={`${d.fullLabel} · Sesiones ${formatDurationMs(d.totalMs)} · Real ${formatDurationMs(d.wallClockMs)}`}
                >
                  <div className="tm-bar-track">
                    {mode === "stacked" ? (
                      <div className="tm-bar-stack" style={{ height: `${totalPct}%` }}>
                        {orderedProjects.map(([proj, ms]) => (
                          <span
                            key={proj}
                            className="tm-bar-seg"
                            style={
                              {
                                height: d.totalMs > 0 ? `${(ms / d.totalMs) * 100}%` : "0%",
                                "--h": projectHue(proj),
                              } as CSSProperties
                            }
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="tm-bar-pair">
                        <span className="tm-bar-total" style={{ height: `${totalPct}%` }} />
                        <span className="tm-bar-wall" style={{ height: `${wallPct}%` }} />
                      </div>
                    )}
                  </div>
                  <span className="tm-bar-lbl">{showLabel ? d.label : ""}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {mode === "parallel" && (
        <div className="tm-legend-inline">
          <span>
            <i className="sw wall" /> Real (sin solapar)
          </span>
          <span>
            <i className="sw total" /> Suma de sesiones
          </span>
        </div>
      )}
    </section>
  );
}

interface ProjectDonutProps {
  byProject: ProjectBreakdown[];
  byProvider: ProviderBreakdown[];
  byTag: TagBreakdown[];
  totalMs: number;
  wallClockMs: number;
  selectedProject: string;
  selectedProvider: string;
  selectedTag: string;
  onSelectProject: (project: string) => void;
  onSelectProvider: (provider: string) => void;
  onSelectTag: (tag: string) => void;
}

export function ProjectDonut({
  byProject,
  byProvider,
  byTag,
  totalMs,
  wallClockMs,
  selectedProject,
  selectedProvider,
  selectedTag,
  onSelectProject,
  onSelectProvider,
  onSelectTag,
}: ProjectDonutProps) {
  const radius = 50;
  const stroke = 14;
  const circumference = 2 * Math.PI * radius;

  let offset = 0;
  const segments = byProject.map((p) => {
    const len = totalMs > 0 ? (p.totalMs / totalMs) * circumference : 0;
    const seg = { ...p, len, offset };
    offset += len;
    return seg;
  });

  return (
    <section className="tm-card tm-proj-card">
      <div className="tm-card-head">
        <div>
          <h3>Desglose por proyecto</h3>
          <span className="tm-card-sub">Click para filtrar las entradas</span>
        </div>
      </div>

      {byProject.length === 0 ? (
        <div className="tm-empty-mini">Sin actividad en este período.</div>
      ) : (
        <div className="tm-donut-layout">
          <div className="tm-donut-wrap">
            <svg viewBox="0 0 128 128" className="tm-donut" aria-hidden="true">
              <circle cx="64" cy="64" r={radius} fill="none" stroke="var(--bg3)" strokeWidth={stroke} />
              {segments.map((seg) => (
                <circle
                  key={seg.project}
                  cx="64"
                  cy="64"
                  r={radius}
                  fill="none"
                  stroke={`oklch(0.72 0.14 ${projectHue(seg.project)})`}
                  strokeWidth={selectedProject === seg.project ? stroke + 3 : stroke}
                  strokeDasharray={`${Math.max(0, seg.len - 1.5)} ${circumference}`}
                  strokeDashoffset={-seg.offset}
                  transform="rotate(-90 64 64)"
                  className="tm-donut-seg"
                  opacity={selectedProject && selectedProject !== seg.project ? 0.3 : 1}
                  onClick={() => onSelectProject(selectedProject === seg.project ? "" : seg.project)}
                />
              ))}
            </svg>
            <div className="tm-donut-center">
              <b className="mono">{formatDurationMs(totalMs)}</b>
              <span className="mono">real {formatDurationMs(wallClockMs)}</span>
            </div>
          </div>

          <div className="tm-proj-list">
            {byProject.slice(0, 8).map((p) => {
              const active = selectedProject === p.project;
              const pct = Math.round(p.share * 100);
              return (
                <button
                  key={p.project}
                  type="button"
                  className={`tm-proj-row${active ? " on" : ""}`}
                  style={{ "--h": projectHue(p.project) } as CSSProperties}
                  onClick={() => onSelectProject(active ? "" : p.project)}
                >
                  <span className="tm-proj-top">
                    <span className="tm-proj-nm">
                      <i />
                      <span>{p.project}</span>
                    </span>
                    <span className="tm-proj-vals mono">
                      <b>{formatDurationMs(p.totalMs)}</b>
                      <span className="pct">{pct}%</span>
                    </span>
                  </span>
                  <span className="tm-proj-bar">
                    <span style={{ width: `${Math.max(2, pct)}%` }} />
                  </span>
                  <span className="tm-proj-meta mono">
                    {p.wallClockMs < p.totalMs ? `real ${formatDurationMs(p.wallClockMs)} · ` : ""}
                    {p.sessionCount > 0 ? `${p.sessionCount} ses.` : `${p.entryCount} ent.`}
                    {p.costUsd > 0 ? ` · ${usd(p.costUsd)}` : ""}
                  </span>
                </button>
              );
            })}
            {byProject.length > 8 && (
              <div className="tm-more-note mono">+{byProject.length - 8} proyectos más</div>
            )}
          </div>
        </div>
      )}

      {byProvider.length > 0 && (
        <div className="tm-prov-strip">
          {byProvider.map((pr) => {
            const active = selectedProvider === pr.provider;
            return (
              <button
                key={pr.provider}
                type="button"
                className={`tm-prov-pill ${pr.provider}${active ? " on" : ""}`}
                onClick={() => onSelectProvider(active ? "" : pr.provider)}
                title={`${PROVIDER_LABEL[pr.provider] ?? pr.provider} · ${pr.entryCount} bloques`}
              >
                <ProviderIcon provider={pr.provider as TimeProvider} size={11} />
                <span>{PROVIDER_LABEL[pr.provider] ?? pr.provider}</span>
                <b className="mono">{formatDurationMs(pr.totalMs)}</b>
              </button>
            );
          })}
        </div>
      )}

      {byTag.length > 0 && (
        <div className="tm-prov-strip">
          {byTag.slice(0, 8).map((tg) => {
            const active = selectedTag.toLowerCase() === tg.tag.toLowerCase();
            return (
              <button
                key={tg.tag}
                type="button"
                className={`tm-prov-pill${active ? " on" : ""}`}
                onClick={() => onSelectTag(active ? "" : tg.tag)}
              >
                <span className="mono">#{tg.tag}</span>
                <b className="mono">{formatDurationMs(tg.totalMs)}</b>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
