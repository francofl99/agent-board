import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import {
  attachDispatch,
  getDetail,
  killDispatch,
  openLink,
  openSessionInApp,
  respondToDispatchTrust,
  resumeSession,
  revealSessionFile,
} from "./api";
import { ago, clock, duration, shortModel, tokens, usd } from "./format";
import { MessageText } from "./MessageText";
import { PendingQuestionCard } from "./PendingQuestionCard";
import { PROVIDER_LABEL, ProviderIcon } from "./ProviderIcon";
import { QuickReply } from "./QuickReply";
import {
  displayTmuxName,
  firstLine,
  groupByProject,
  groupByStatus,
  isLive,
  lastAgentText,
  plain,
  projectHue,
  projectOf,
  readable,
  runningSummary,
} from "./sessions";
import type { DetailResponse, DispatchRecord, FleetResponse, Session, TimelineEvent } from "./types";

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

type Kind = "wait" | "work" | "ended";

const kindOf = (s: Session): Kind =>
  !isLive(s) ? "ended" : s.liveStatus === "waiting_input" ? "wait" : "work";

const canResumeInTmux = (s: Session): boolean =>
  s.provider === "claude" || s.provider === "codex" || s.provider === "antigravity";

function hint(s: Session, kind: Kind): string {
  const pq = s.pendingQuestion;
  const activeQ = pq?.questions[pq.activeIndex ?? 0];
  if (activeQ?.question) return `? ${firstLine(activeQ.question)}`;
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
  [s.name, s.projectPath ?? "", s.gitBranch ?? "", s.model, s.preview, s.hostName ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(q);

function Tail({ s }: { s: Session }) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  useEffect(() => {
    let live = true;
    getDetail(s.id).then(
      (d) => live && setEvents(d.timeline.filter((e) => e.kind === "assistant").slice(-TAIL)),
      () => live && setEvents([])
    );
    return () => {
      live = false;
    };
  }, [s.id, s.lastActivity, s.messageCount, s.liveStatus]);

  if (events === null) return <div className="ltail"><span className="lmuted">leyendo…</span></div>;
  if (events.length === 0) return <div className="ltail"><span className="lmuted">Sin mensajes del agente todavía.</span></div>;
  return (
    <div className="ltail">
      {events.map((e, i) => (
        <div className={`lev ${e.kind}`} key={i}>
          <span className="at">{clock(e.at)}</span>
          <i />
          <span className="txt">{readable(e.text)}</span>
        </div>
      ))}
    </div>
  );
}

interface SessionInspectorProps {
  s: Session | undefined;
  onDismiss: (s: Session) => void;
  onRefresh?: () => void;
  onOpenInTime?: (s: Session) => void;
}

function SessionInspector({ s, onDismiss, onRefresh, onOpenInTime }: SessionInspectorProps) {
  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [feedbackErr, setFeedbackErr] = useState(false);
  const [resuming, setResuming] = useState<"idle" | "normal" | "force">("idle");
  const [showTools, setShowTools] = useState(false);

  useEffect(() => {
    setShowTools(false);
    setResuming("idle");
  }, [s?.id]);

  useEffect(() => {
    if (!s) {
      setDetail(null);
      return;
    }
    let live = true;
    setLoading(true);
    setFeedback("");
    setFeedbackErr(false);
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
  }, [s?.id, s?.lastActivity, s?.messageCount, s?.liveStatus]);

  if (!s) {
    return (
      <aside className="md-detail empty">
        <div className="md-empty">
          <b>Seleccioná una sesión</b>
          <span>Acá vas a ver los mensajes del agente, archivos tocados, costo y acciones rápidas.</span>
        </div>
      </aside>
    );
  }

  const kind = kindOf(s);
  const running = runningSummary(s);
  const allEvents = detail?.timeline ?? [];
  const assistantEvents = allEvents.filter((e) => e.kind === "assistant");
  const toolCount = allEvents.filter((e) => e.kind === "tool").length;
  const latestWaitEvent = kind === "wait" ? assistantEvents[assistantEvents.length - 1] ?? null : null;
  const waitMessageRaw = kind === "wait" ? latestWaitEvent?.text ?? lastAgentText(s) : "";
  const waitMessageText = waitMessageRaw.trim();
  const handleOpenExternalUrl = (url: string) => {
    openLink(url).catch(() => window.open(url, "_blank", "noreferrer"));
  };

  const visibleEvents = showTools
    ? allEvents.slice(-INSPECTOR_EVENTS).reverse()
    : (latestWaitEvent ? assistantEvents.slice(0, -1) : assistantEvents)
        .slice(-INSPECTOR_EVENTS)
        .reverse();
  const primaryOption = detail?.openOptions.find((o) => o.target === detail.defaultTarget) ?? detail?.openOptions[0];

  const handleOpen = async (target?: string) => {
    setFeedback("");
    setFeedbackErr(false);
    try {
      await openSessionInApp(s.id, target);
      setFeedback("Sesión abierta");
    } catch (e) {
      setFeedbackErr(true);
      setFeedback((e as Error).message);
    }
  };

  const handleResume = async (force: boolean) => {
    if (resuming !== "idle") return;
    if (
      force &&
      !window.confirm(
        `¿Reactivar forzosamente «${s.name}»?\n\nSe cerrará cualquier proceso tmux anterior de esta sesión y se abrirá uno nuevo con --resume.`
      )
    ) {
      return;
    }
    setResuming(force ? "force" : "normal");
    setFeedback("");
    setFeedbackErr(false);
    try {
      const res = await resumeSession(s.id, { force });
      const tmuxLabel = displayTmuxName(res.dispatch.tmuxSession);
      if (force) {
        const killed = res.killedTmuxSessions?.length ?? 0;
        setFeedback(
          killed > 0
            ? `Sesión reactivada forzosamente en ${tmuxLabel} (${killed} tmux anterior cerrado)`
            : `Sesión reactivada forzosamente en ${tmuxLabel}`
        );
      } else {
        setFeedback(
          res.reused ? `Tmux activo reutilizado (${tmuxLabel})` : `Sesión reactivada en ${tmuxLabel}`
        );
      }
      onRefresh?.();
      window.setTimeout(() => onRefresh?.(), 1200);
    } catch (e) {
      setFeedbackErr(true);
      setFeedback((e as Error).message);
    } finally {
      setResuming("idle");
    }
  };

  const handleReveal = async () => {
    if (s.hostName) {
      try {
        await navigator.clipboard.writeText(s.projectPath || s.filePath);
        setFeedbackErr(false);
        setFeedback(`Ruta copiada (${s.hostName})`);
      } catch {
        setFeedbackErr(false);
        setFeedback(s.projectPath || s.filePath);
      }
      return;
    }
    try {
      await revealSessionFile(s.id);
    } catch {
      /* ignore */
    }
  };

  const totalTokens = s.tokensIn + s.tokensOut + s.cacheReadTokens + s.cacheWriteTokens;
  const inactive = kind === "ended";
  const resumable = canResumeInTmux(s);
  const statusLabel = inactive
    ? s.dismissed
      ? "Cerrada"
      : s.liveStatus === "idle"
        ? "Inactiva"
        : "Finalizada"
    : kind === "wait"
      ? "Te espera"
      : "Trabajando";

  return (
    <aside className="md-detail" aria-label="Detalle de sesión">
      <div className="md-det-head">
        <div className="md-det-top">
          <span className={`md-pill ${kind}`}>
            {statusLabel} · hace {ago(s.lastActivity)}
          </span>
          <span className={`tm-prov-pill ${s.provider}`}>
            <ProviderIcon provider={s.provider} size={11} />
            <span>{PROVIDER_LABEL[s.provider] ?? s.provider}</span>
          </span>
          {s.hostName && (
            <span className="lhost-pill mono" title={`Servidor remoto: ${s.hostName}`}>
              {s.hostName}
            </span>
          )}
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
          {s.tmuxSession ? (
            <button
              type="button"
              className="primary"
              onClick={async () => {
                setFeedback("");
                setFeedbackErr(false);
                try {
                  await attachDispatch(s.tmuxSession!);
                  setFeedback(s.hostName ? `Terminal SSH → tmux abierta (${s.hostName})` : "Terminal tmux abierta");
                } catch (e) {
                  setFeedbackErr(true);
                  setFeedback((e as Error).message);
                }
              }}
            >
              {s.hostName ? `Abrir tmux (${s.hostName})` : "Abrir tmux"}
            </button>
          ) : inactive && resumable ? (
            <button
              type="button"
              className="primary"
              disabled={resuming !== "idle"}
              onClick={() => handleResume(false)}
            >
              {resuming === "normal" ? "Reactivando…" : "Reactivar en tmux"}
            </button>
          ) : (
            primaryOption && (
              <button type="button" className="primary" onClick={() => handleOpen(primaryOption.target)}>
                {primaryOption.label}
              </button>
            )
          )}
          {resumable && (
            <button
              type="button"
              className="warn"
              disabled={resuming !== "idle"}
              onClick={() => handleResume(true)}
              title="Cierra cualquier tmux anterior de esta sesión y la relanza desde cero con --resume"
            >
              {resuming === "force" ? "Reactivando…" : "↻ Reactivar forzado"}
            </button>
          )}
          {onOpenInTime && (
            <button type="button" onClick={() => onOpenInTime(s)}>
              Ver en Tiempos
            </button>
          )}
          {!inactive && (
            <button type="button" onClick={() => onDismiss(s)}>
              ✓ Lista <kbd>x</kbd>
            </button>
          )}
          <button
            type="button"
            className="ghost"
            onClick={handleReveal}
            title={s.hostName ? `Copiar ruta en ${s.hostName}` : "Mostrar transcript en Finder"}
          >
            {s.hostName ? "Copiar ruta" : "Archivo"}
          </button>
        </div>
        {feedback !== "" && <div className={`md-det-fb mono${feedbackErr ? " err" : ""}`}>{feedback}</div>}
      </div>

      <div className="md-det-body">
        {s.pendingQuestion ? (
          <PendingQuestionCard
            question={s.pendingQuestion}
            tmuxSession={s.tmuxSession}
            onOpenUrl={handleOpenExternalUrl}
            onAnswered={() => {
              onRefresh?.();
              window.setTimeout(() => onRefresh?.(), 900);
            }}
          />
        ) : (
          kind === "wait" &&
          waitMessageText !== "" && (
            <section className="md-wait-box">
              <div className="md-wait-head">
                <span className="statusdot waiting_input" />
                <span>{s.waitingReason || "Esperando respuesta"}</span>
                {latestWaitEvent?.at && (
                  <span className="mono md-wait-at">{clock(latestWaitEvent.at)}</span>
                )}
              </div>
              <div className="md-wait-text">
                <MessageText text={waitMessageRaw} onOpenUrl={handleOpenExternalUrl} />
              </div>
            </section>
          )
        )}

        {s.tmuxSession && !s.pendingQuestion && (
          <section className="md-sec">
            <div className="md-sec-head">
              <h4>
                Responder <span className="mono dim">({displayTmuxName(s.tmuxSession)})</span>
              </h4>
            </div>
            <QuickReply tmuxSession={s.tmuxSession} onSent={() => onRefresh?.()} />
          </section>
        )}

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
          <div className="md-sec-head">
            <h4>
              {showTools ? "Actividad completa" : "Mensajes del agente"}{" "}
              {detail ? (
                <span className="mono dim">
                  ({showTools ? allEvents.length : assistantEvents.length})
                </span>
              ) : null}
            </h4>
            {toolCount > 0 && (
              <button
                type="button"
                className={`md-toggle-tools${showTools ? " on" : ""}`}
                onClick={() => setShowTools((v) => !v)}
              >
                {showTools ? "Solo mensajes" : `Ver debug (${toolCount})`}
              </button>
            )}
          </div>
          {loading && visibleEvents.length === 0 ? (
            <span className="lmuted">Leyendo transcript…</span>
          ) : visibleEvents.length === 0 ? (
            <span className="lmuted">
              {kind === "wait" && waitMessageText !== ""
                ? "Sin mensajes anteriores."
                : "Sin mensajes explícitos del agente todavía."}
            </span>
          ) : (
            <div className="ltail inspector">
              {visibleEvents.map((e, i) => (
                <div className={`lev ${e.kind}`} key={i}>
                  <span className="at">{clock(e.at)}</span>
                  <i />
                  <span className="txt">
                    {e.kind === "tool" ? (
                      toolLine(e)
                    ) : (
                      <MessageText text={e.text} onOpenUrl={handleOpenExternalUrl} />
                    )}
                  </span>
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
  onForceResume?: () => void;
  onRefresh?: () => void;
}

function Row({ s, n, selected, open, compact, byProject, onSelect, onDismiss, onForceResume, onRefresh }: RowProps) {
  const kind = kindOf(s);
  const inactive = kind === "ended";
  return (
    <div className={`lrow ${kind}${selected ? " sel" : ""}${open && compact ? " open" : ""}`} data-row={s.id}>
      <div className="lline" onClick={onSelect}>
        {inactive ? (
          <span className="lcheck-spacer" aria-hidden="true" />
        ) : (
          <button
            type="button"
            className="icheck lcheck"
            aria-label={`Marcar ${s.name} como lista`}
            title="Marcar como lista (x)"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss();
            }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="m5 12.5 4.5 4.5L19 7.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="3.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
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
          {s.hostName && (
            <span className="lhost-pill mono" title={`Sesión en ${s.hostName}`}>
              {s.hostName}
            </span>
          )}
          {!byProject && <Project name={projectOf(s)} />}
          {s.gitBranch && <span className="lbranch">{s.gitBranch}</span>}
        </span>
        <span className="ltime">{ago(s.lastActivity)}</span>
      </div>
      {compact && open && (
        <div className="lbody">
          {s.pendingQuestion ? (
            <PendingQuestionCard
              question={s.pendingQuestion}
              tmuxSession={s.tmuxSession}
              onAnswered={() => {
                onRefresh?.();
                window.setTimeout(() => onRefresh?.(), 900);
              }}
            />
          ) : (
            <Tail s={s} />
          )}
          <div className="lside">
            {!inactive && (
              <button onClick={onDismiss}>
                ✓ Lista <kbd>x</kbd>
              </button>
            )}
            {onForceResume && canResumeInTmux(s) && (
              <button
                type="button"
                onClick={onForceResume}
                title="Cierra cualquier tmux anterior y relanza la sesión con --resume"
              >
                ↻ Reactivar forzado
              </button>
            )}
            <span className="lmeta">
              {[shortModel(s.model), usd(s.costUsd)].filter((v) => v !== "" && v !== "—").join(" · ")}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

const HIDDEN_ALERTS_KEY = "agent-board.hiddenTmuxAlerts";

function readHiddenAlerts(): Set<string> {
  try {
    const raw = localStorage.getItem(HIDDEN_ALERTS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function TmuxDispatches({ items }: { items: DispatchRecord[] }) {
  const [hidden, setHidden] = useState<Set<string>>(readHiddenAlerts);
  const [busy, setBusy] = useState<string>("");
  const [msg, setMsg] = useState<string>("");

  const visible = items.filter((d) => !hidden.has(d.tmuxSession));
  if (visible.length === 0) return null;

  // Hides only the alert banner in the UI — never stops or kills the running tmux/agent session.
  const onHideAlert = (tmuxSession: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      next.add(tmuxSession);
      try {
        localStorage.setItem(HIDDEN_ALERTS_KEY, JSON.stringify([...next].slice(-50)));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const onAttach = async (d: DispatchRecord) => {
    setBusy(d.tmuxSession);
    setMsg("");
    try {
      await attachDispatch(d.tmuxSession);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const onTrust = async (d: DispatchRecord) => {
    setBusy(d.tmuxSession);
    setMsg("");
    try {
      await respondToDispatchTrust(d.tmuxSession, true);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const onStopProcess = async (d: DispatchRecord) => {
    if (!window.confirm(`¿Detener definitivamente el proceso tmux "${displayTmuxName(d.tmuxSession)}"?`)) return;
    setBusy(d.tmuxSession);
    setMsg("");
    try {
      await killDispatch(d.tmuxSession);
      onHideAlert(d.tmuxSession);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="lgroup ldispatch-group">
      <div className="lgrouphead wait">
        <span className="nm">Avisos de terminal (tmux)</span>
        <span className="n">{visible.length}</span>
        <span className="rule" />
      </div>
      {msg && <div className="ldispatch-err">{msg}</div>}
      {visible.map((d) => {
        const needsTrust = d.tmuxState === "needs_trust";
        const finished = d.tmuxState === "finished";
        return (
          <div
            key={d.tmuxSession}
            className={`ldispatch-row${needsTrust ? " warn" : finished ? " done" : ""}`}
          >
            <span
              className={`statusdot ${
                needsTrust ? "waiting_input" : finished ? "idle" : "working"
              }`}
            />
            <span className={`lprov ${d.provider}`} title={PROVIDER_LABEL[d.provider] ?? d.provider}>
              <ProviderIcon provider={d.provider} size={11} />
            </span>
            <div className="ldispatch-main">
              <div className="ldispatch-top">
                <span className="ldispatch-env">{d.name || d.environmentName}</span>
                {d.hostName && <span className="lhost-pill mono">{d.hostName}</span>}
                {needsTrust ? (
                  <span className="ldispatch-pill warn">Esperando aprobar carpeta en CLI</span>
                ) : finished ? (
                  <span className="ldispatch-pill">Finalizada</span>
                ) : (
                  <span className="ldispatch-pill ok">Iniciando en tmux…</span>
                )}
                <span className="ldispatch-sess mono">{displayTmuxName(d.tmuxSession)}</span>
              </div>
              <div className="ldispatch-prompt">{d.paneSnippet || d.promptPreview}</div>
            </div>
            <span className="ltime">{ago(d.at)}</span>
            <div className="ldispatch-actions">
              {needsTrust && (
                <button
                  type="button"
                  className="ldispatch-btn primary"
                  disabled={busy === d.tmuxSession}
                  onClick={() => onTrust(d)}
                  title="Confirmar confianza de carpeta en el CLI"
                >
                  Confiar
                </button>
              )}
              <button
                type="button"
                className="ldispatch-btn"
                disabled={busy === d.tmuxSession}
                onClick={() => onAttach(d)}
                title={
                  d.hostName
                    ? `Abrir por SSH: tmux attach -t ${displayTmuxName(d.tmuxSession)} (${d.hostName})`
                    : `Abrir tmux attach -t ${displayTmuxName(d.tmuxSession)}`
                }
              >
                Abrir terminal
              </button>
              {finished && (
                <button
                  type="button"
                  className="ldispatch-btn"
                  disabled={busy === d.tmuxSession}
                  onClick={() => onStopProcess(d)}
                  title="Cerrar sesión tmux finalizada"
                >
                  Cerrar tmux
                </button>
              )}
              <button
                type="button"
                className="ldispatch-btn ghost"
                onClick={() => onHideAlert(d.tmuxSession)}
                title="Ocultar aviso (no detiene la sesión)"
                aria-label="Ocultar aviso"
              >
                ×
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}

interface Props {
  data: FleetResponse | null;
  error: string;
  onDismiss: (s: Session, dismissed: boolean) => void;
  onRefresh?: () => void;
  onOpenInTime?: (s: Session) => void;
  active?: boolean;
  compact?: boolean;
}

export function List({ data, error, onDismiss, onRefresh, onOpenInTime, active = true, compact = false }: Props) {
  const [filter, setFilter] = useState("");
  const [selId, setSelId] = useState<string | null>(null);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [lastDone, setLastDone] = useState<Session | null>(null);
  const undoTimer = useRef<number>(0);

  const markDone = (s: Session) => {
    onDismiss(s, true);
    setLastDone(s);
    window.clearTimeout(undoTimer.current);
    undoTimer.current = window.setTimeout(() => setLastDone(null), 6000);
  };

  const undoDone = () => {
    if (!lastDone) return;
    onDismiss(lastDone, false);
    setLastDone(null);
    window.clearTimeout(undoTimer.current);
  };
  const [byProject, setByProject] = useState(readByProject);
  const [showInactive, setShowInactive] = useState(false);
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [forceToast, setForceToast] = useState<string>("");
  const forceToastTimer = useRef<number>(0);
  const search = useRef<HTMLInputElement>(null);

  const remotes = data?.remotes ?? [];
  const enabledRemotes = remotes.filter((r) => r.enabled);
  const sessions = data?.sessions ?? [];
  const hostFilteredSessions = useMemo(() => {
    if (hostFilter === "all") return sessions;
    if (hostFilter === "local") return sessions.filter((s) => !s.hostId);
    return sessions.filter((s) => s.hostId === hostFilter);
  }, [sessions, hostFilter]);
  const all = useMemo(() => groupByStatus(hostFilteredSessions), [hostFilteredSessions]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q === "" ? all : groupByStatus(hostFilteredSessions.filter((s) => matches(s, q)));
  }, [all, hostFilteredSessions, filter]);
  const inactiveSessions = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return hostFilteredSessions
      .filter((s) => !isLive(s) && (q === "" || matches(s, q)))
      .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  }, [hostFilteredSessions, filter]);
  const inactiveExpanded = showInactive || (filter.trim() !== "" && inactiveSessions.length > 0);
  const projects = useMemo(() => (byProject ? groupByProject(shown) : []), [byProject, shown]);
  const activeFlat = byProject
    ? projects.flatMap((p) => [...p.waiting, ...p.working])
    : [...shown.waiting, ...shown.working];
  const flat = inactiveExpanded ? [...activeFlat, ...inactiveSessions] : activeFlat;
  const sel = flat.find((s) => s.id === selId) ?? flat[0];

  const forceResumeFromRow = async (s: Session) => {
    if (
      !window.confirm(
        `¿Reactivar forzosamente «${s.name}»?\n\nSe cerrará cualquier proceso tmux anterior de esta sesión y se abrirá uno nuevo con --resume.`
      )
    ) {
      return;
    }
    try {
      const res = await resumeSession(s.id, { force: true });
      setForceToast(`↻ Reactivada en ${displayTmuxName(res.dispatch.tmuxSession)}`);
      window.clearTimeout(forceToastTimer.current);
      forceToastTimer.current = window.setTimeout(() => setForceToast(""), 5000);
      onRefresh?.();
      window.setTimeout(() => onRefresh?.(), 1200);
    } catch (e) {
      setForceToast(`Error al reactivar: ${(e as Error).message}`);
      window.clearTimeout(forceToastTimer.current);
      forceToastTimer.current = window.setTimeout(() => setForceToast(""), 6000);
    }
  };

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
      else if (e.key === "x" && sel !== undefined && isLive(sel)) markDone(sel);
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
      onDismiss={() => markDone(s)}
      onForceResume={() => forceResumeFromRow(s)}
      onRefresh={onRefresh}
    />
  );

  // Only show tmux alerts for sessions that need attention (trust prompt, finished,
  // or still booting before a real Fleet session appears). Once active in Fleet, the
  // session itself owns its actions (Abrir tmux / Responder / ✓ Lista).
  const matchedTmux = new Set(
    sessions.map((s) => s.tmuxSession).filter((x): x is string => Boolean(x))
  );
  const liveDispatches = (data?.dispatches ?? []).filter(
    (d) => d.tmuxState !== "running" || !matchedTmux.has(d.tmuxSession)
  );

  const listBody = (
    <div className={`lcontent${compact ? "" : " full"}`}>
      <TmuxDispatches items={liveDispatches} />
      {data !== null && sessions.length === 0 && liveDispatches.length === 0 ? (
        <div className="lempty">
          <b>No se detectaron sesiones</b>
          <span>Agent Board sólo lee archivos locales. Rutas escaneadas:</span>
          {data.paths.map((p) => (
            <span className="mono" key={p.path}>
              {p.path} · {p.found} archivos
            </span>
          ))}
        </div>
      ) : activeFlat.length === 0 && inactiveSessions.length === 0 && filter !== "" ? (
        <div className="lempty">
          <b>Ninguna sesión coincide con “{filter}”</b>
          <button onClick={() => setFilter("")}>Limpiar búsqueda</button>
        </div>
      ) : activeFlat.length === 0 && liveDispatches.length === 0 && !inactiveExpanded ? (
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
      {inactiveSessions.length > 0 && (
        <section className="lgroup linactive-group">
          <button
            type="button"
            className="lgrouphead ended toggle"
            aria-expanded={inactiveExpanded}
            onClick={() => setShowInactive((v) => !v)}
          >
            <span className="chev">{inactiveExpanded ? "▾" : "▸"}</span>
            <span className="nm">Inactivas / cerradas</span>
            <span className="n">{inactiveSessions.length}</span>
            <span className="rule" />
          </button>
          {inactiveExpanded && inactiveSessions.map(row)}
        </section>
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
        {enabledRemotes.length > 0 && !compact && (
          <div className="lhost-bar" role="group" aria-label="Filtrar por servidor">
            <button
              type="button"
              className={`lhost-tab${hostFilter === "all" ? " on" : ""}`}
              onClick={() => setHostFilter("all")}
            >
              Todos
            </button>
            <button
              type="button"
              className={`lhost-tab${hostFilter === "local" ? " on" : ""}`}
              onClick={() => setHostFilter("local")}
            >
              Local
            </button>
            {enabledRemotes.map((r) => (
              <button
                key={r.id}
                type="button"
                className={`lhost-tab${hostFilter === r.id ? " on" : ""}${r.online ? "" : " off"}`}
                onClick={() => setHostFilter(r.id)}
                title={
                  r.online
                    ? `${r.name} · online (${r.sessionCount} sesiones)`
                    : `${r.name} · offline${r.error ? `: ${r.error}` : ""}`
                }
              >
                <i className={r.online ? "ok" : "off"} />
                <span>{r.name}</span>
              </button>
            ))}
          </div>
        )}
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
            onDismiss={(sess) => markDone(sess)}
            onRefresh={onRefresh}
            onOpenInTime={onOpenInTime}
          />
        </div>
      )}

      <div className="lfoot">
        <span className="lnote mono">
          {error !== "" ? (
            `sin backend — ${error}`
          ) : forceToast !== "" ? (
            forceToast
          ) : lastDone !== null ? (
            <span className="lundo">
              ✓ “{lastDone.name.slice(0, 34)}” marcada como lista{" "}
              <button type="button" onClick={undoDone}>
                Deshacer
              </button>
            </span>
          ) : (
            ""
          )}
        </span>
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
