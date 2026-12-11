import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { getDetail, openLink, openSessionInApp, revealSessionFile } from "./api";
import { ago, clock, duration, shortModel, tokens, usd } from "./format";
import { PROVIDER_LABEL, ProviderIcon } from "./ProviderIcon";
import {
  firstLine,
  groupByProject,
  groupByStatus,
  lastAgentText,
  plain,
  projectHue,
  projectOf,
  runningSummary,
} from "./sessions";
import type { DetailResponse, FleetResponse, Session, TimelineEvent } from "./types";

const TAIL = 3;
const INSPECTOR_EVENTS = 28;
const BY_PROJECT = "agent-board.byProject";

function readByProject(): boolean {
  try {
    return localStorage.getItem(BY_PROJECT) === "1";
  } catch {
    return false;
  }
}

function saveByProject(on: boolean) {
  try {
    localStorage.setItem(BY_PROJECT, on ? "1" : "0");
  } catch {
    // Private windows may refuse storage; the toggle still works for this visit.
  }
}

function Project({ name }: { name: string }) {
  return (
    <span className="lproj" style={{ "--h": projectHue(name) } as CSSProperties}>
      <i />
      <span>{name}</span>
    </span>
  );
}

type Kind = "wait" | "work";

const kindOf = (s: Session): Kind => (s.liveStatus === "waiting_input" ? "wait" : "work");

function hint(s: Session, kind: Kind): string {
  const running = runningSummary(s);
  if (kind === "work" && running !== "") return `◆ ${running}`;
  return firstLine(plain(lastAgentText(s)));
}

function toolLine(e: TimelineEvent): string {
  const name = e.text.split("__").pop() ?? e.text;
  const arg = firstLine(e.meta);
  return arg === "" ? name : `${name} · ${arg}`;
}

const matches = (s: Session, q: string) =>
  [s.name, s.projectPath ?? "", s.gitBranch ?? "", s.model, s.preview].join(" ").toLowerCase().includes(q);

function Tail({ s }: { s: Session }) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  useEffect(() => {
    let live = true;
    getDetail(s.id).then(
      (d) => live && setEvents(d.timeline.filter((e) => e.kind !== "prompt").slice(-TAIL)),
      () => live && setEvents([])
    );
    return () => {
      live = false;
    };
  }, [s.id, s.lastActivity]);

  if (events === null) return <div className="ltail"><span className="lmuted">leyendo…</span></div>;
  return (
    <div className="ltail">
      {events.map((e, i) => (
        <div className={`lev ${e.kind}`} key={i}>
          <span className="at">{clock(e.at)}</span>
          <i />
          <span className="txt">{e.kind === "tool" ? toolLine(e) : plain(e.text)}</span>
        </div>
      ))}
    </div>
  );
}

interface SessionInspectorProps {
  s: Session | undefined;
  onDismiss: (s: Session) => void;
  onOpenInTime?: (s: Session) => void;
}

function SessionInspector({ s, onDismiss, onOpenInTime }: SessionInspectorProps) {
  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState("");

  useEffect(() => {
    if (!s) {
      setDetail(null);
      return;
    }
    let live = true;
    setLoading(true);
    setFeedback("");
    getDetail(s.id).then(
      (d) => {
        if (!live) return;
        setDetail(d);
        setLoading(false);
      },
      () => {
        if (!live) return;
        setDetail(null);
        setLoading(false);
      }
    );
    return () => {
      live = false;
    };
  }, [s?.id, s?.lastActivity]);

  if (!s) {
    return (
      <aside className="md-detail empty">
        <div className="md-empty">
          <b>Seleccioná una sesión</b>
          <span>Acá vas a ver su timeline en vivo, archivos tocados, costo y acciones rápidas.</span>
        </div>
      </aside>
    );
  }

  const kind = kindOf(s);
  const running = runningSummary(s);
  const timeline = (detail?.timeline ?? []).slice(-INSPECTOR_EVENTS).reverse();
  const primaryOption = detail?.openOptions.find((o) => o.target === detail.defaultTarget) ?? detail?.openOptions[0];

  const handleOpen = async (target?: string) => {
    setFeedback("");
    try {
      await openSessionInApp(s.id, target);
      setFeedback("Sesión abierta");
    } catch (e) {
      setFeedback((e as Error).message);
    }
  };

  const handleReveal = async () => {
    try {
      await revealSessionFile(s.id);
    } catch {
      /* ignore */
    }
  };

  const totalTokens = s.tokensIn + s.tokensOut + s.cacheReadTokens + s.cacheWriteTokens;

  return (
    <aside className="md-detail" aria-label="Detalle de sesión">
      <div className="md-det-head">
        <div className="md-det-top">
          <span className={`md-pill ${kind}`}>
            {kind === "wait" ? "Te espera" : "Trabajando"} · hace {ago(s.lastActivity)}
          </span>
          <span className={`tm-prov-pill ${s.provider}`}>
            <ProviderIcon provider={s.provider} size={11} />
            <span>{PROVIDER_LABEL[s.provider] ?? s.provider}</span>
          </span>
          <span className="grow" />
          <span className="mono md-det-cost">
            {[shortModel(s.model), usd(s.costUsd)].filter((v) => v !== "" && v !== "—").join(" · ")}
          </span>
        </div>

        <h2 className="md-det-title">{s.name}</h2>

        <div className="md-det-meta mono">
          <Project name={projectOf(s)} />
          {s.gitBranch && <span className="lbranch">{s.gitBranch}</span>}
          <span>duración {duration(s.startedAt, s.lastActivity)}</span>
          {totalTokens > 0 && <span>{tokens(totalTokens)} tok</span>}
        </div>

        {running !== "" && <div className="md-det-run mono">◆ {running}</div>}

        <div className="md-det-acts">
          {primaryOption && (
            <button type="button" className="primary" onClick={() => handleOpen(primaryOption.target)}>
              {primaryOption.label}
            </button>
          )}
          {onOpenInTime && (
            <button type="button" onClick={() => onOpenInTime(s)}>
              Ver en Tiempos
            </button>
          )}
          <button type="button" onClick={() => onDismiss(s)}>
            Dar por cerrada <kbd>x</kbd>
          </button>
          <button type="button" className="ghost" onClick={handleReveal} title="Mostrar transcript en Finder">
            Archivo
          </button>
        </div>
        {feedback !== "" && <div className="md-det-fb mono">{feedback}</div>}
      </div>

      <div className="md-det-body">
        {(detail?.prs.length ?? 0) > 0 && (
          <section className="md-sec">
            <h4>Pull requests</h4>
            <div className="md-chips">
              {detail!.prs.map((url) => {
                const m = url.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
                return (
                  <a
                    key={url}
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="md-chip"
                    onClick={(e) => {
                      e.preventDefault();
                      openLink(url).catch(() => window.open(url, "_blank", "noreferrer"));
                    }}
                  >
                    {m ? `${m[1].split("/")[1]}#${m[2]}` : url} ↗
                  </a>
                );
              })}
            </div>
          </section>
        )}

        {(detail?.files.length ?? 0) > 0 && (
          <section className="md-sec">
            <h4>Archivos recientes</h4>
            <div className="md-chips">
              {detail!.files.slice(0, 8).map((f) => (
                <span key={f} className="md-chip mono" title={f}>
                  {f.split("/").slice(-2).join("/")}
                </span>
              ))}
            </div>
          </section>
        )}

        <section className="md-sec">
          <h4>
            Actividad reciente{" "}
            {detail ? <span className="mono dim">({detail.totalEvents} eventos)</span> : null}
          </h4>
          {loading && timeline.length === 0 ? (
            <span className="lmuted">Leyendo transcript…</span>
          ) : timeline.length === 0 ? (
            <span className="lmuted">Sin eventos registrados todavía.</span>
          ) : (
            <div className="ltail inspector">
              {timeline.map((e, i) => (
                <div className={`lev ${e.kind}`} key={i}>
                  <span className="at">{clock(e.at)}</span>
                  <i />
                  <span className="txt">{e.kind === "tool" ? toolLine(e) : plain(e.text)}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}

interface RowProps {
  s: Session;
  n: number;
  selected: boolean;
  open: boolean;
  compact: boolean;
  byProject: boolean;
  onSelect: () => void;
  onDismiss: () => void;
}

function Row({ s, n, selected, open, compact, byProject, onSelect, onDismiss }: RowProps) {
  const kind = kindOf(s);
  return (
    <div className={`lrow ${kind}${selected ? " sel" : ""}${open && compact ? " open" : ""}`} data-row={s.id}>
      <div className="lline" onClick={onSelect}>
        <span className="lkey">{n}</span>
        <span className="lstate">
          {kind === "work" ? (
            <span className="ldots">
              <i />
              <i />
              <i />
            </span>
          ) : (
            <i className="ldot" />
          )}
        </span>
        <span className="lname">
          <span className={`lprov ${s.provider}`} title={PROVIDER_LABEL[s.provider] ?? s.provider}>
            <ProviderIcon provider={s.provider} size={11} />
          </span>
          <span className="nm">{s.name}</span>
        </span>
        <span className="lhint">{hint(s, kind)}</span>
        <span className="lwhere">
          {!byProject && <Project name={projectOf(s)} />}
          {s.gitBranch && <span className="lbranch">{s.gitBranch}</span>}
        </span>
        <span className="ltime">{ago(s.lastActivity)}</span>
      </div>
      {compact && open && (
        <div className="lbody">
          <Tail s={s} />
          <div className="lside">
            <button onClick={onDismiss}>
              Dar por cerrada <kbd>x</kbd>
            </button>
            <span className="lmeta">
              {[shortModel(s.model), usd(s.costUsd)].filter((v) => v !== "" && v !== "—").join(" · ")}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

interface Props {
  data: FleetResponse | null;
  error: string;
  onDismiss: (s: Session, dismissed: boolean) => void;
  onOpenInTime?: (s: Session) => void;
  active?: boolean;
  compact?: boolean;
}

export function List({ data, error, onDismiss, onOpenInTime, active = true, compact = false }: Props) {
  const [filter, setFilter] = useState("");
  const [selId, setSelId] = useState<string | null>(null);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [byProject, setByProject] = useState(readByProject);
  const search = useRef<HTMLInputElement>(null);

  const sessions = data?.sessions ?? [];
  const all = useMemo(() => groupByStatus(sessions), [sessions]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q === "" ? all : groupByStatus(sessions.filter((s) => matches(s, q)));
  }, [all, sessions, filter]);
  const projects = useMemo(() => (byProject ? groupByProject(shown) : []), [byProject, shown]);
  const flat = byProject
    ? projects.flatMap((p) => [...p.waiting, ...p.working])
    : [...shown.waiting, ...shown.working];
  const sel = flat.find((s) => s.id === selId) ?? flat[0];

  const toggleByProject = () =>
    setByProject((on) => {
      saveByProject(!on);
      return !on;
    });

  const selectRow = (id: string) => {
    setSelId(id);
    if (compact) setOpened((o) => ({ ...o, [id]: !o[id] }));
  };

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement).tagName === "INPUT";
      if (e.key === "Escape") {
        if (typing) search.current?.blur();
        else setFilter("");
        return;
      }
      if (typing) return;
      const i = sel === undefined ? -1 : flat.indexOf(sel);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const next = flat[Math.max(0, Math.min(flat.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
        if (next !== undefined) {
          setSelId(next.id);
          document.querySelector(`[data-row="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === " " && sel !== undefined) selectRow(sel.id);
      else if (e.key === "x" && sel !== undefined) onDismiss(sel, true);
      else if (e.key === "/") search.current?.focus();
      else if (e.key === "p") toggleByProject();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const stale = data !== null && Date.now() - new Date(data.scannedAt).getTime() > 30_000;
  const groups: [string, Kind, Session[]][] = [
    ["Te esperan", "wait", shown.waiting],
    ["Trabajando", "work", shown.working],
  ];
  const row = (s: Session) => (
    <Row
      key={s.id}
      s={s}
      n={flat.indexOf(s) + 1}
      selected={s.id === sel?.id}
      open={opened[s.id] === true}
      compact={compact}
      byProject={byProject}
      onSelect={() => selectRow(s.id)}
      onDismiss={() => onDismiss(s, true)}
    />
  );

  const listBody = (
    <div className={`lcontent${compact ? "" : " full"}`}>
      {data !== null && sessions.length === 0 ? (
        <div className="lempty">
          <b>No se detectaron sesiones</b>
          <span>Agent Board sólo lee archivos locales. Rutas escaneadas:</span>
          {data.paths.map((p) => (
            <span className="mono" key={p.path}>
              {p.path} · {p.found} archivos
            </span>
          ))}
        </div>
      ) : flat.length === 0 && filter !== "" ? (
        <div className="lempty">
          <b>Ninguna sesión coincide con “{filter}”</b>
          <button onClick={() => setFilter("")}>Limpiar búsqueda</button>
        </div>
      ) : flat.length === 0 ? (
        <div className="lempty">
          <b>{data === null ? "Escaneando…" : "Ningún agente activo"}</b>
          {data !== null && <span>Cuando una sesión trabaje o te espere, aparece acá.</span>}
        </div>
      ) : byProject ? (
        projects.map((p) => (
          <section className="lgroup" key={p.name}>
            <div className="lgrouphead proj">
              <Project name={p.name} />
              {p.waiting.length > 0 && <span className="n wait">{p.waiting.length} te esperan</span>}
              {p.working.length > 0 && <span className="n work">{p.working.length} trabajando</span>}
              <span className="rule" />
            </div>
            {p.waiting.map(row)}
            {p.working.map(row)}
          </section>
        ))
      ) : (
        groups
          .filter(([, , rows]) => rows.length > 0)
          .map(([label, kind, rows]) => (
            <section className="lgroup" key={kind}>
              <div className={`lgrouphead ${kind}`}>
                <span className="nm">{label}</span>
                <span className="n">{rows.length}</span>
                <span className="rule" />
              </div>
              {rows.map(row)}
            </section>
          ))
      )}
    </div>
  );

  return (
    <div className="list">
      <div className="lhead">
        <b className="lbrand">Sesiones</b>
        <span className="lcount wait">
          <b>{all.waiting.length}</b>
          <span>te esperan{all.waiting.length > 0 ? ` · ${ago(all.waiting[0].lastActivity)}` : ""}</span>
        </span>
        <span className="lcount work">
          <b>{all.working.length}</b>
          <span>trabajando</span>
        </span>
        <span className="grow" />
        <label className="lsearch">
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.4" />
            <line x1="15.5" y1="15.5" x2="21" y2="21" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
          <input ref={search} value={filter} placeholder="Buscar" onChange={(e) => setFilter(e.target.value)} />
          <kbd>/</kbd>
        </label>
        <button
          className={`lbyproj${byProject ? " on" : ""}`}
          onClick={toggleByProject}
          aria-pressed={byProject}
          title="Agrupar por proyecto (p)"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.2h8.8A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            />
          </svg>
          <span>Por proyecto</span>
        </button>
        <span className="lscan mono" title={data === null ? "" : `último escaneo ${data.scannedAt}`}>
          <i className={stale || error !== "" ? "stale" : ""} />
          {data === null ? "escaneando…" : `hace ${ago(data.scannedAt)}`}
        </span>
      </div>

      {compact ? (
        <div className="lscroll">{listBody}</div>
      ) : (
        <div className="md-split">
          <div className="md-list">{listBody}</div>
          <SessionInspector
            s={sel}
            onDismiss={(sess) => onDismiss(sess, true)}
            onOpenInTime={onOpenInTime}
          />
        </div>
      )}

      <div className="lfoot">
        <span className="lnote mono">{error !== "" ? `sin backend — ${error}` : ""}</span>
        <span>
          <b>↑↓</b> seleccionar
        </span>
        <span>
          <b>x</b> dar por cerrada
        </span>
        <span>
          <b>/</b> buscar
        </span>
        <span>
          <b>p</b> por proyecto
        </span>
        <span>
          <b>[</b> barra lateral
        </span>
        <span className="lnote" />
      </div>
    </div>
  );
}
