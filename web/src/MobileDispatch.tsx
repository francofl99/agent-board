import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  getDetail,
  getDispatchOptions,
  getFleet,
  getInbox,
  getMobileToken,
  launchDispatchSession,
  respondToDispatchTrust,
  resumeSession,
  saveDecision,
  saveUser,
  setMobileToken,
} from "./api";
import { ago, clock, shortModel, usd } from "./format";
import { MessageText } from "./MessageText";
import { PendingQuestionCard } from "./PendingQuestionCard";
import { PROVIDER_LABEL, ProviderIcon } from "./ProviderIcon";
import { QuickReply } from "./QuickReply";
import {
  displayTmuxName,
  firstLine,
  groupByStatus,
  isLive,
  lastAgentText,
  plain,
  projectHue,
  projectOf,
  runningSummary,
} from "./sessions";
import { SOURCE_NAME, SourceIcon } from "./SourceIcon";
import { useTheme } from "./useTheme";
import type {
  DispatchEnvironment,
  DispatchOptionsResponse,
  DispatchProvider,
  DispatchRecord,
  FleetResponse,
  InboxItem,
  InboxResponse,
  InboxStatus,
  Session,
  TimelineEvent,
} from "./types";

const URL_RE = /https?:\/\/[^\s<>"')]+/i;

function parseIncomingShare(): { prompt: string; url: string; fromShare: boolean } {
  const qs = new URLSearchParams(location.search);
  const rawTitle = (qs.get("title") ?? "").trim();
  const rawText = (qs.get("text") ?? "").trim();
  const rawUrl = (qs.get("url") ?? "").trim();

  let url = rawUrl;
  let text = rawText;

  if (!url && text) {
    const match = text.match(URL_RE);
    if (match) {
      url = match[0];
      text = text.replace(match[0], "").trim();
    }
  }

  if (url && text === url) text = "";
  const titleUseful = rawTitle && rawTitle !== url && !text.includes(rawTitle);
  const prompt = [titleUseful ? rawTitle : "", text].filter(Boolean).join("\n").trim();
  const fromShare = Boolean(rawTitle || rawText || rawUrl);

  return { prompt, url, fromShare };
}

function consumeHashToken(): boolean {
  const hash = location.hash;
  if (!hash) return false;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const token = params.get("token")?.trim();
  if (!token) return false;
  setMobileToken(token);
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}

function shortPath(p: string): string {
  return p.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function formatAgo(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return "ahora";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `hace ${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `hace ${hrs}h`;
  return `hace ${Math.floor(hrs / 24)}d`;
}

function linkBadgeLabel(url: string): string | null {
  const u = url.trim();
  if (/^https?:\/\/[^/]*slack\.com\//i.test(u)) return "Slack";
  if (/^https?:\/\/github\.com\//i.test(u)) return "GitHub";
  if (/^https?:\/\/(?:mirror\.picallex\.com|[^/]*atlassian\.net)\//i.test(u)) return "Mirror";
  if (/^https?:\/\/mail\.google\.com\//i.test(u)) return "Mail";
  return null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`No se pudo leer ${file.name}`));
    reader.readAsDataURL(file);
  });
}

interface LocalAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataUrl: string;
}

const MAX_FILES = 6;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

type Screen = "home" | "create" | "settings";
type HomeTab = "sessions" | "inbox";
type CreateStep = 1 | 2 | 3 | "done";

const inboxResolved = (i: InboxItem) => i.status !== "pending" || i.executed !== null;
const inboxHot = (i: InboxItem) => !inboxResolved(i) && (i.pinned || i.now || i.priority === "red" || i.priority === "orange");

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="m5 12.5 4.5 4.5L19 7.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SessionDetailModal({
  s,
  onClose,
  onMarkDone,
  onReplied,
}: {
  s: Session;
  onClose: () => void;
  onMarkDone: () => void;
  onReplied: () => void;
}) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  const [sentReplies, setSentReplies] = useState<{ at: string; text: string }[]>([]);
  const [resuming, setResuming] = useState<"idle" | "normal" | "force">("idle");
  const [resumeStatus, setResumeStatus] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrolledSessionRef = useRef<string>("");

  const canResume = s.provider === "claude" || s.provider === "codex" || s.provider === "antigravity";

  useEffect(() => {
    setResuming("idle");
    setResumeStatus(null);
  }, [s.id]);

  const handleResume = async (force: boolean) => {
    if (resuming !== "idle") return;
    if (
      force &&
      !window.confirm(
        `¿Reactivar forzosamente «${s.name}»?\n\nSe cerrará cualquier tmux anterior de esta sesión y se lanzará uno nuevo con --resume.`
      )
    ) {
      return;
    }
    setResuming(force ? "force" : "normal");
    setResumeStatus(null);
    try {
      const res = await resumeSession(s.id, { force });
      const tmuxLabel = displayTmuxName(res.dispatch.tmuxSession);
      setResumeStatus({
        kind: "ok",
        msg: force
          ? `Reactivada forzosamente en ${tmuxLabel}`
          : res.reused
            ? `Tmux activo reutilizado (${tmuxLabel})`
            : `Reactivada en ${tmuxLabel}`,
      });
      onReplied();
      window.setTimeout(() => onReplied(), 1200);
    } catch (e) {
      setResumeStatus({ kind: "err", msg: (e as Error).message });
    } finally {
      setResuming("idle");
    }
  };

  useEffect(() => {
    let live = true;
    getDetail(s.id).then(
      (d) => {
        if (!live) return;
        setEvents(d.timeline.filter((e) => e.kind === "assistant").slice(-20));
      },
      () => {
        if (live) setEvents([]);
      }
    );
    return () => {
      live = false;
    };
  }, [s.id, s.lastActivity, s.messageCount, s.liveStatus]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const isWait = s.liveStatus === "waiting_input";
  const proj = projectOf(s);
  const running = runningSummary(s);
  const model = shortModel(s.model);
  const cost = usd(s.costUsd);

  const fallbackMessages = useMemo(
    () =>
      s.recentMessages
        .filter((m) => m.role === "assistant")
        .map((m) => ({ at: "", text: m.text })),
    [s.recentMessages]
  );

  const messages = events !== null ? events : fallbackMessages;
  const activePendingQ = s.pendingQuestion?.questions[s.pendingQuestion.activeIndex ?? 0] ?? null;
  const visibleMessages = useMemo(() => {
    if (!activePendingQ || messages.length === 0) return messages;
    const last = messages[messages.length - 1];
    if (last && last.text.trim().startsWith(activePendingQ.question.trim())) {
      return messages.slice(0, -1);
    }
    return messages;
  }, [messages, activePendingQ]);

  // Scroll straight to the latest message on open, once detail loads, and when replying (WhatsApp-style).
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const key = `${s.id}:${events !== null ? "loaded" : "fallback"}:${s.pendingQuestion?.activeIndex ?? "none"}`;
    const isInitialForSession = scrolledSessionRef.current !== key;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (isInitialForSession || nearBottom || sentReplies.length > 0) {
      requestAnimationFrame(() => {
        if (bodyRef.current) {
          bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
        }
      });
      scrolledSessionRef.current = key;
    }
  }, [s.id, events, visibleMessages.length, sentReplies.length, s.pendingQuestion]);

  return (
    <div className="msheet-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div className="msheet" onClick={(e) => e.stopPropagation()}>
        <div className="msheet-head">
          <button type="button" className="msheet-close" onClick={onClose}>
            ✕ Cerrar
          </button>
          <div className="msheet-head-info">
            <div className="msheet-title">{s.name}</div>
            <div className="msheet-sub">
              {s.hostName && (
                <>
                  <span className="mhost-pill mono">{s.hostName}</span>
                  <span>·</span>
                </>
              )}
              <span>{proj}</span>
              {s.gitBranch && (
                <>
                  <span>·</span>
                  <span className="mono">{s.gitBranch}</span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            className="msheet-done-btn"
            onClick={() => {
              onMarkDone();
              onClose();
            }}
            title="Marcar sesión como lista"
          >
            <CheckIcon />
            <span>Lista</span>
          </button>
          <span className={`mprov-ico sm ${s.provider}`}>
            <ProviderIcon provider={s.provider} size={16} />
          </span>
        </div>

        <div className={`msheet-strip ${!isLive(s) ? "ended" : isWait ? "wait" : "work"}`}>
          <span className="msheet-strip-left">
            <span className={`statusdot ${s.liveStatus}`} />
            {!isLive(s)
              ? s.dismissed
                ? "Cerrada"
                : s.liveStatus === "idle"
                  ? "Inactiva"
                  : "Finalizada"
              : isWait
                ? "Esperando tu respuesta"
                : running !== ""
                  ? `◆ ${running}`
                  : "Trabajando ahora"}
          </span>
          <span className="msheet-strip-right">
            <span className="mono msheet-strip-meta">
              {[model, cost !== "—" ? cost : ""].filter(Boolean).join(" · ")}
            </span>
            {canResume && (
              <button
                type="button"
                className="msheet-force-btn"
                disabled={resuming !== "idle"}
                onClick={() => handleResume(true)}
                title="Cierra cualquier tmux anterior y relanza la sesión desde cero"
              >
                {resuming === "force" ? "…" : "↻ Forzar"}
              </button>
            )}
          </span>
        </div>

        {resumeStatus && (
          <div className={`msheet-resume-msg ${resumeStatus.kind}`}>{resumeStatus.msg}</div>
        )}

        <div className="msheet-body" ref={bodyRef}>
          {visibleMessages.length === 0 && !s.pendingQuestion ? (
            <div className="mempty">Sin mensajes explícitos del agente todavía.</div>
          ) : (
            visibleMessages.map((m, idx) => {
              const isLastWait = isWait && !s.pendingQuestion && idx === visibleMessages.length - 1;
              return (
                <div
                  key={idx}
                  className={`mmsg${isLastWait ? " wait-highlight" : ""}`}
                >
                  <div className="mmsg-head">
                    <span className="mmsg-role mono">
                      {isLastWait
                        ? "Consulta del agente"
                        : PROVIDER_LABEL[s.provider] ?? "Agente"}
                    </span>
                    {m.at && <span className="mmsg-at mono">{clock(m.at)}</span>}
                  </div>
                  <div className="mmsg-txt">
                    <MessageText text={m.text} />
                  </div>
                </div>
              );
            })
          )}

          {s.pendingQuestion && (
            <PendingQuestionCard
              question={s.pendingQuestion}
              tmuxSession={s.tmuxSession}
              mobile
              onAnswered={(summary) => {
                setSentReplies((prev) => [...prev, { at: new Date().toISOString(), text: summary }]);
                onReplied();
                window.setTimeout(() => onReplied(), 900);
              }}
            />
          )}

          {sentReplies.map((r, i) => (
            <div key={`sent-${i}`} className="mmsg user-sent">
              <div className="mmsg-head">
                <span className="mmsg-role mono">Vos · enviado a tmux</span>
                <span className="mmsg-at mono">{clock(r.at)}</span>
              </div>
              <div className="mmsg-txt">
                <MessageText text={r.text} />
              </div>
            </div>
          ))}
        </div>

        {s.tmuxSession ? (
          !s.pendingQuestion && (
            <div className="msheet-foot">
              <QuickReply
                tmuxSession={s.tmuxSession}
                mobile
                onSent={(text) => {
                  setSentReplies((prev) => [...prev, { at: new Date().toISOString(), text }]);
                  onReplied();
                }}
              />
            </div>
          )
        ) : canResume ? (
          <div className="msheet-foot readonly">
            <div className="msheet-readonly-msg">Sin tmux activo para responder desde mobile</div>
            <div className="mrow">
              <button
                type="button"
                className="mbtn primary"
                disabled={resuming !== "idle"}
                onClick={() => handleResume(false)}
              >
                {resuming === "normal" ? "Reactivando…" : "Reactivar en tmux"}
              </button>
              <button
                type="button"
                className="mbtn"
                disabled={resuming !== "idle"}
                onClick={() => handleResume(true)}
              >
                {resuming === "force" ? "Reactivando…" : "↻ Reactivar forzado"}
              </button>
            </div>
          </div>
        ) : (
          <div className="msheet-foot readonly">
            Sesión iniciada fuera de tmux · solo lectura desde mobile
          </div>
        )}
      </div>
    </div>
  );
}

function InboxDetailModal({
  item,
  onClose,
  onSetStatus,
  onCreateSession,
}: {
  item: InboxItem;
  onClose: () => void;
  onSetStatus: (status: InboxStatus) => void;
  onCreateSession: (item: InboxItem) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const done = item.status === "done";

  return (
    <div className="msheet-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div className="msheet" onClick={(e) => e.stopPropagation()}>
        <div className="msheet-head">
          <button type="button" className="msheet-close" onClick={onClose}>
            ✕ Cerrar
          </button>
          <div className="msheet-head-info">
            <div className="msheet-title">{item.title}</div>
            <div className="msheet-sub">
              <span>{SOURCE_NAME[item.source]}</span>
              {item.where && (
                <>
                  <span>·</span>
                  <span>{item.where}</span>
                </>
              )}
              {item.since && (
                <>
                  <span>·</span>
                  <span>{ago(item.since)}</span>
                </>
              )}
            </div>
          </div>
          <button
            type="button"
            className={`msheet-done-btn${done ? " on" : ""}`}
            onClick={() => {
              onSetStatus(done ? "pending" : "done");
              if (!done) onClose();
            }}
          >
            <CheckIcon />
            <span>{done ? "Reabrir" : "Lista"}</span>
          </button>
        </div>

        <div className="msheet-body">
          {item.pinned && item.noteText !== "" && item.noteText !== item.title && (
            <div className="mmsg">
              <div className="mmsg-head">
                <span className="mmsg-role mono">Tu nota</span>
              </div>
              <div className="mmsg-txt">
                <MessageText text={item.noteText} />
              </div>
            </div>
          )}

          {item.summary !== "" && (
            <div className="mmsg">
              <div className="mmsg-head">
                <span className="mmsg-role mono">Resumen</span>
              </div>
              <div className="mmsg-txt">
                <MessageText text={item.summary} />
              </div>
            </div>
          )}

          {item.suggestion !== "" && (
            <div className="mmsg wait-highlight">
              <div className="mmsg-head">
                <span className="mmsg-role mono">Sugerencia</span>
              </div>
              <div className="mmsg-txt">
                <MessageText text={item.suggestion} />
              </div>
            </div>
          )}

          {item.findings.length > 0 && (
            <div className="mmsg">
              <div className="mmsg-head">
                <span className="mmsg-role mono">Hallazgos ({item.findings.length})</span>
              </div>
              <div className="mib-findings">
                {item.findings.map((f, i) => (
                  <div key={i} className="mib-finding">
                    <span className="mtag mono">{f.severity}</span>
                    <span>
                      {f.location ? <code className="mono">{f.location} </code> : null}
                      {f.text}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/^https?:\/\//i.test(item.url) && (
            <div className="mrow">
              <button
                type="button"
                className="mbtn primary"
                onClick={() => onCreateSession(item)}
              >
                + Crear sesión
              </button>
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="mbtn"
              >
                Abrir en {SOURCE_NAME[item.source]} ↗
              </a>
            </div>
          )}
        </div>

        <div className="msheet-foot">
          <div className="mrow">
            <button
              type="button"
              className="mbtn primary"
              onClick={() => {
                onSetStatus(done ? "pending" : "done");
                if (!done) onClose();
              }}
            >
              {done ? "Reabrir" : "✓ Marcar lista"}
            </button>
            <button
              type="button"
              className="mbtn"
              onClick={() => {
                onSetStatus(item.status === "snoozed" ? "pending" : "snoozed");
                onClose();
              }}
            >
              {item.status === "snoozed" ? "Despertar" : "Posponer"}
            </button>
            <button
              type="button"
              className="mbtn"
              onClick={() => {
                onSetStatus(item.status === "dismissed" ? "pending" : "dismissed");
                onClose();
              }}
            >
              {item.status === "dismissed" ? "Restaurar" : "Descartar"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MobileDispatch() {
  useTheme();

  const initial = useMemo(() => {
    consumeHashToken();
    return parseIncomingShare();
  }, []);

  const [options, setOptions] = useState<DispatchOptionsResponse | null>(null);
  const [fleet, setFleet] = useState<FleetResponse | null>(null);
  const [inbox, setInbox] = useState<InboxResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [tokenInput, setTokenInput] = useState(() => getMobileToken());
  const [tokenSavedMsg, setTokenSavedMsg] = useState("");
  const [connError, setConnError] = useState("");

  const [screen, setScreen] = useState<Screen>(() => (initial.fromShare ? "create" : "home"));
  const [homeTab, setHomeTab] = useState<HomeTab>("sessions");
  const [openSessionId, setOpenSessionId] = useState<string | null>(null);
  const [openInboxId, setOpenInboxId] = useState<string | null>(null);
  const [showResolvedInbox, setShowResolvedInbox] = useState(false);
  const [showInactiveSessions, setShowInactiveSessions] = useState(false);
  const [undoToast, setUndoToast] = useState<{ label: string; undo: () => void } | null>(null);
  const undoTimerRef = useRef<number>(0);
  const historyDepthRef = useRef<number>(0);

  // Create wizard state
  const [createStep, setCreateStep] = useState<CreateStep>(1);
  const [targetHostId, setTargetHostId] = useState<string>("local");
  const [providerId, setProviderId] = useState<DispatchProvider | null>(null);
  const [envId, setEnvId] = useState<string | null>(null);
  const [envQuery, setEnvQuery] = useState("");
  const [sessionName, setSessionName] = useState("");
  const [prompt, setPrompt] = useState(initial.prompt);
  const [links, setLinks] = useState<string[]>(() => (initial.url ? [initial.url] : []));
  const [linkDraft, setLinkDraft] = useState("");
  const [attachments, setAttachments] = useState<LocalAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [launched, setLaunched] = useState<DispatchRecord | null>(null);
  const [copiedTmux, setCopiedTmux] = useState("");
  const [trustBusy, setTrustBusy] = useState<string>("");
  const [trustError, setTrustError] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true);
    setConnError("");
    try {
      const [optsData, fleetData, inboxData] = await Promise.all([
        getDispatchOptions(),
        getFleet(),
        getInbox(),
      ]);
      setOptions(optsData);
      setFleet(fleetData);
      setInbox(inboxData);
      setNeedsAuth(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setNeedsAuth(true);
        setConnError("");
      } else {
        setConnError(
          "No se pudo conectar con la Mac. Verificá que Agent Board y Tailscale estén activos."
        );
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Live refresh while on home or viewing a detail modal
  useEffect(() => {
    if (needsAuth || !options || screen === "create") return;
    let stop = false;
    let timer: number;
    const every = Math.max(5000, fleet?.refreshMs ?? 5000);
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const [fleetData, optsData, inboxData] = await Promise.all([
            getFleet(),
            getDispatchOptions(),
            getInbox(),
          ]);
          if (!stop) {
            setFleet(fleetData);
            setOptions(optsData);
            setInbox(inboxData);
          }
        } catch {
          /* ignore transient poll error */
        }
      }
      if (!stop) timer = window.setTimeout(tick, every);
    };
    timer = window.setTimeout(tick, every);
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, [needsAuth, screen, Boolean(options), fleet?.refreshMs]);

  const showUndo = useCallback((label: string, undo: () => void) => {
    setUndoToast({ label, undo });
    window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => setUndoToast(null), 5500);
  }, []);

  const markSessionDone = useCallback(
    (s: Session, dismissed: boolean) => {
      setFleet((prev) =>
        prev === null
          ? prev
          : {
              ...prev,
              sessions: prev.sessions.map((x) =>
                x.id === s.id
                  ? { ...x, dismissed, dismissedAt: dismissed ? s.lastActivity : "" }
                  : x
              ),
            }
      );
      saveUser(s.id, { dismissed }).catch(() => {
        setFleet((prev) =>
          prev === null
            ? prev
            : {
                ...prev,
                sessions: prev.sessions.map((x) =>
                  x.id === s.id
                    ? { ...x, dismissed: !dismissed, dismissedAt: s.dismissedAt }
                    : x
                ),
              }
        );
      });
      if (dismissed) {
        showUndo(`Sesión marcada como lista`, () => {
          setUndoToast(null);
          markSessionDone(s, false);
        });
      }
    },
    [showUndo]
  );

  const setInboxStatus = useCallback(
    (item: InboxItem, status: InboxStatus) => {
      const prevStatus = item.status;
      setInbox((prev) =>
        prev === null
          ? prev
          : {
              ...prev,
              items: prev.items.map((x) => (x.id === item.id ? { ...x, status } : x)),
            }
      );
      saveDecision(item.id, { status }).catch(() => {
        setInbox((prev) =>
          prev === null
            ? prev
            : {
                ...prev,
                items: prev.items.map((x) =>
                  x.id === item.id ? { ...x, status: prevStatus } : x
                ),
              }
        );
      });
      if (status !== "pending" && prevStatus === "pending") {
        const msg =
          status === "done"
            ? "Marcado como listo"
            : status === "snoozed"
              ? "Pospuesto"
              : "Descartado";
        showUndo(msg, () => {
          setUndoToast(null);
          setInboxStatus({ ...item, status }, "pending");
        });
      }
    },
    [showUndo]
  );

  const liveSessions = useMemo(
    () => groupByStatus(fleet?.sessions ?? []),
    [fleet?.sessions]
  );

  const inactiveSessions = useMemo(
    () =>
      (fleet?.sessions ?? [])
        .filter((s) => !isLive(s))
        .sort((a, b) => b.lastActivity.localeCompare(a.lastActivity)),
    [fleet?.sessions]
  );

  const openSession = useMemo(
    () => (openSessionId ? fleet?.sessions.find((s) => s.id === openSessionId) ?? null : null),
    [fleet?.sessions, openSessionId]
  );

  const inboxItems = inbox?.items ?? [];
  const inboxPendingHot = useMemo(() => inboxItems.filter(inboxHot), [inboxItems]);
  const inboxPendingRest = useMemo(
    () => inboxItems.filter((i) => !inboxResolved(i) && !inboxHot(i)),
    [inboxItems]
  );
  const inboxDone = useMemo(() => inboxItems.filter(inboxResolved), [inboxItems]);
  const inboxPendingCount = inboxPendingHot.length + inboxPendingRest.length;

  const openInboxItem = useMemo(
    () => (openInboxId ? inboxItems.find((i) => i.id === openInboxId) ?? null : null),
    [inboxItems, openInboxId]
  );

  const dispatchHosts = options?.hosts ?? [];
  const activeHost = useMemo(() => {
    if (dispatchHosts.length === 0) return null;
    return dispatchHosts.find((h) => h.id === targetHostId) ?? dispatchHosts[0];
  }, [dispatchHosts, targetHostId]);

  const activeProviders = activeHost ? activeHost.providers : options?.providers ?? [];
  const activeTmuxAvailable = activeHost ? activeHost.tmuxAvailable : Boolean(options?.tmuxAvailable);

  const selectedProvider = useMemo(
    () => activeProviders.find((p) => p.id === providerId) ?? null,
    [activeProviders, providerId]
  );

  const selectedEnv = useMemo(
    () => selectedProvider?.environments.find((e) => e.id === envId) ?? null,
    [selectedProvider, envId]
  );

  const filteredEnvs = useMemo(() => {
    if (!selectedProvider) return [];
    const q = envQuery.trim().toLowerCase();
    if (!q) return selectedProvider.environments;
    return selectedProvider.environments.filter(
      (e) =>
        e.name.toLowerCase().includes(q) ||
        e.cwd.toLowerCase().includes(q) ||
        e.additionalDirs.some((d) => d.toLowerCase().includes(q))
    );
  }, [selectedProvider, envQuery]);

  const saveTokenAndRetry = (e: React.FormEvent) => {
    e.preventDefault();
    setMobileToken(tokenInput);
    setNeedsAuth(false);
    setTokenSavedMsg("Token actualizado");
    setTimeout(() => setTokenSavedMsg(""), 2200);
    load();
  };

  // Sync Android back gesture / browser back button with in-app modals & screens.
  const pushNav = useCallback(
    (nav: { screen: Screen; step?: CreateStep; modal?: "session" | "inbox"; id?: string }) => {
      try {
        history.pushState(nav, "", location.pathname + location.search);
        historyDepthRef.current += 1;
      } catch {
        /* ignore */
      }
    },
    []
  );

  const popNav = useCallback((fallback: () => void) => {
    if (historyDepthRef.current > 0) {
      history.back();
    } else {
      fallback();
    }
  }, []);

  useEffect(() => {
    try {
      const baseScreen: Screen = initial.fromShare ? "create" : "home";
      history.replaceState({ screen: baseScreen, step: 1 }, "", location.pathname + location.search);
    } catch {
      /* ignore */
    }
    const onPop = (e: PopStateEvent) => {
      historyDepthRef.current = Math.max(0, historyDepthRef.current - 1);
      const st = e.state as
        | { screen?: Screen; step?: CreateStep; modal?: "session" | "inbox"; id?: string }
        | null;
      if (!st || !st.screen) {
        setOpenSessionId(null);
        setOpenInboxId(null);
        setScreen(initial.fromShare ? "create" : "home");
        setCreateStep(1);
        return;
      }
      setScreen(st.screen);
      if (st.screen === "create" && st.step !== undefined) {
        setCreateStep(st.step);
      }
      if (st.modal === "session" && st.id) {
        setOpenSessionId(st.id);
        setOpenInboxId(null);
      } else if (st.modal === "inbox" && st.id) {
        setOpenInboxId(st.id);
        setOpenSessionId(null);
      } else {
        setOpenSessionId(null);
        setOpenInboxId(null);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [initial.fromShare]);

  const openSessionModal = useCallback(
    (id: string) => {
      setOpenSessionId(id);
      pushNav({ screen: "home", modal: "session", id });
    },
    [pushNav]
  );

  const closeSessionModal = useCallback(() => {
    popNav(() => setOpenSessionId(null));
  }, [popNav]);

  const openInboxModal = useCallback(
    (id: string) => {
      setOpenInboxId(id);
      pushNav({ screen: "home", modal: "inbox", id });
    },
    [pushNav]
  );

  const closeInboxModal = useCallback(() => {
    popNav(() => setOpenInboxId(null));
  }, [popNav]);

  const openSettingsScreen = useCallback(() => {
    setTokenInput(getMobileToken());
    setScreen("settings");
    pushNav({ screen: "settings" });
  }, [pushNav]);

  const openNewSession = () => {
    setCreateStep(1);
    setProviderId(null);
    setEnvId(null);
    setEnvQuery("");
    setSessionName("");
    setPrompt("");
    setLinks([]);
    setLinkDraft("");
    setAttachments([]);
    setSubmitError("");
    setLaunched(null);
    setScreen("create");
    pushNav({ screen: "create", step: 1 });
  };

  const openSessionFromInbox = (item: InboxItem) => {
    const cleanUrl = /^https?:\/\//i.test(item.url) ? item.url.trim() : "";
    setOpenInboxId(null);
    setCreateStep(1);
    setProviderId(null);
    setEnvId(null);
    setEnvQuery("");
    setSessionName("");
    setPrompt("");
    setLinks(cleanUrl ? [cleanUrl] : []);
    setLinkDraft("");
    setAttachments([]);
    setSubmitError("");
    setLaunched(null);
    setScreen("create");
    pushNav({ screen: "create", step: 1 });
  };

  const pickProvider = (id: DispatchProvider) => {
    setProviderId(id);
    setEnvId(null);
    setEnvQuery("");
    setSubmitError("");
    setCreateStep(2);
    pushNav({ screen: "create", step: 2 });
  };

  const pickEnvironment = (env: DispatchEnvironment) => {
    setEnvId(env.id);
    setSubmitError("");
    setCreateStep(3);
    pushNav({ screen: "create", step: 3 });
  };

  const addDraftLink = () => {
    const clean = linkDraft.trim();
    if (!clean) return;
    setLinks((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setLinkDraft("");
  };

  const removeLink = (index: number) => {
    setLinks((prev) => prev.filter((_, i) => i !== index));
  };

  const handlePickFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setSubmitError("");
    const incoming = Array.from(fileList);
    if (attachments.length + incoming.length > MAX_FILES) {
      setSubmitError(`Máximo ${MAX_FILES} adjuntos por sesión.`);
      return;
    }
    let total = attachments.reduce((acc, a) => acc + a.size, 0);
    const added: LocalAttachment[] = [];
    for (const file of incoming) {
      if (file.size > MAX_FILE_BYTES) {
        setSubmitError(`"${file.name}" supera el límite de 10 MB.`);
        return;
      }
      total += file.size;
      if (total > MAX_TOTAL_BYTES) {
        setSubmitError("Los adjuntos superan el límite total de 25 MB.");
        return;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          dataUrl,
        });
      } catch (e) {
        setSubmitError((e as Error).message);
        return;
      }
    }
    setAttachments((prev) => [...prev, ...added]);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  const submitCreate = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!providerId || !envId || submitting) return;
    const allLinks = [...links];
    const pendingLink = linkDraft.trim();
    if (pendingLink && !allLinks.includes(pendingLink)) {
      allLinks.push(pendingLink);
    }
    if (!prompt.trim() && allLinks.length === 0 && attachments.length === 0) {
      setSubmitError("Escribí un body, agregá un link o adjuntá un archivo.");
      return;
    }
    setSubmitting(true);
    setSubmitError("");
    try {
      const res = await launchDispatchSession({
        ...(activeHost && !activeHost.isLocal ? { hostId: activeHost.id } : {}),
        provider: providerId,
        environmentId: envId,
        name: sessionName.trim() || undefined,
        prompt: prompt.trim(),
        links: allLinks,
        attachments: attachments.map((a) => ({
          name: a.name,
          mimeType: a.mimeType,
          dataBase64: a.dataUrl,
        })),
      });
      setLaunched(res.dispatch);
      setCreateStep("done");
      setSessionName("");
      setPrompt("");
      setLinks([]);
      setLinkDraft("");
      setAttachments([]);
      // Clean share query params if we came from Share Target
      if (location.search) {
        history.replaceState(null, "", location.pathname);
      }
      Promise.all([getDispatchOptions(), getFleet()])
        .then(([o, f]) => {
          setOptions(o);
          setFleet(f);
        })
        .catch(() => {});
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setNeedsAuth(true);
      } else {
        setSubmitError(
          err instanceof ApiError
            ? err.message
            : "No se pudo contactar la Mac. Reintentá cuando vuelva a estar activa."
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const copyTmux = async (session: string) => {
    const clean = displayTmuxName(session);
    const sessOnly = clean.includes(":") ? clean.slice(0, clean.indexOf(":")) : clean;
    try {
      await navigator.clipboard.writeText(`tmux attach -t ${sessOnly}`);
      setCopiedTmux(session);
      setTimeout(() => setCopiedTmux((cur) => (cur === session ? "" : cur)), 1800);
    } catch {
      /* ignore */
    }
  };

  const handleTrustDecision = async (tmuxSession: string, allow: boolean) => {
    if (trustBusy !== "") return;
    setTrustBusy(tmuxSession);
    setTrustError("");
    try {
      await respondToDispatchTrust(tmuxSession, allow);
      const [f, o] = await Promise.all([getFleet(), getDispatchOptions()]);
      setFleet(f);
      setOptions(o);
    } catch (e) {
      setTrustError((e as Error).message);
    } finally {
      setTrustBusy("");
    }
  };

  const pendingTrust = useMemo(
    () => (fleet?.dispatches ?? []).filter((d) => d.alive && d.tmuxState === "needs_trust"),
    [fleet?.dispatches]
  );

  const totalLive = liveSessions.waiting.length + liveSessions.working.length + pendingTrust.length;

  // Render token gate when unauthorized
  if (needsAuth) {
    return (
      <div className="mapp">
        <header className="mapp-head">
          <div className="mapp-head-left">
            <img src="/favicon-64.png" alt="" width={28} height={28} />
            <div>
              <div className="mapp-title">Agent Board</div>
              <div className="mapp-sub">
                <span className="mdot warn" /> Token requerido
              </div>
            </div>
          </div>
        </header>
        <main className="mapp-body">
          <form className="mcard" onSubmit={saveTokenAndRetry}>
            <div className="mcard-title">Conectar con tu Mac</div>
            <p className="mhint">
              Pegá el token desde <strong>Ajustes → Acceso mobile</strong> en Agent Board de tu Mac
              (o abrí el link de vinculación una sola vez).
            </p>
            <input
              type="password"
              className="minput mono"
              placeholder="Token de acceso..."
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              autoComplete="off"
            />
            <button type="submit" className="mbtn primary lg">
              Guardar y conectar
            </button>
          </form>
        </main>
      </div>
    );
  }

  // Screen: Settings & Recent Dispatches Log
  if (screen === "settings") {
    return (
      <div className="mapp">
        <header className="mapp-head">
          <button
            type="button"
            className="mback"
            onClick={() => popNav(() => setScreen("home"))}
          >
            ← Sesiones
          </button>
          <div className="mapp-head-center">Ajustes y Log</div>
          <span className="mhead-spacer" />
        </header>

        <main className="mapp-body">
          <section className="msection">
            <div className="mlabel">Últimas delegadas (tmux)</div>
            {!options || options.recent.length === 0 ? (
              <div className="mempty">Todavía no delegaste sesiones desde mobile.</div>
            ) : (
              <div className="mlog-list">
                {options.recent.map((r) => (
                  <div key={r.id} className="mlog-item">
                    <div className="mlog-top">
                      <span className={`mprov-ico xs ${r.provider}`}>
                        <ProviderIcon provider={r.provider} size={13} />
                      </span>
                      <span className="mlog-env">
                        {r.name ? `${r.name} · ${r.environmentName}` : r.environmentName}
                      </span>
                      {r.hostName && <span className="mhost-pill mono">{r.hostName}</span>}
                      <span className="mlog-status">
                        {r.alive ? (
                          <>
                            <span
                              className={`mdot inline ${
                                r.tmuxState === "needs_trust" ? "warn" : "ok"
                              }`}
                            />
                            {r.tmuxState === "needs_trust" ? "aprobar CLI" : "viva"}
                          </>
                        ) : (
                          "cerrada"
                        )}
                        {" · "}
                        {formatAgo(r.at)}
                      </span>
                    </div>
                    <div className="mlog-preview">{r.promptPreview}</div>
                    <button
                      type="button"
                      className="mlog-tmux mono"
                      onClick={() => copyTmux(r.tmuxSession)}
                    >
                      <span>{displayTmuxName(r.tmuxSession)}</span>
                      <span className="mlog-copy">
                        {copiedTmux === r.tmuxSession ? "Copiado" : "Copiar attach"}
                      </span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="msection">
            <div className="mlabel">Conexión y Token</div>
            <form className="mcard" onSubmit={saveTokenAndRetry}>
              <div className="mconn-row">
                <span>Estado de la Mac</span>
                <span className={`mconn-pill ${connError ? "err" : "ok"}`}>
                  {connError ? "Sin conexión" : "Conectada"}
                </span>
              </div>
              <label className="mfield">
                <span className="mlabel">Bearer token</span>
                <input
                  type="password"
                  className="minput mono"
                  placeholder="Token de acceso..."
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  autoComplete="off"
                />
              </label>
              <button type="submit" className="mbtn primary">
                Guardar token
              </button>
              {tokenSavedMsg && <div className="msuccess-msg">{tokenSavedMsg}</div>}
            </form>
          </section>
        </main>
      </div>
    );
  }

  // Screen: Create New Session Wizard (opened via FAB or Android Share Target)
  if (screen === "create") {
    return (
      <div className="mapp">
        <header className="mapp-head">
          <button
            type="button"
            className="mback"
            onClick={() => {
              setScreen("home");
              setCreateStep(1);
              setLaunched(null);
              setSessionName("");
              setPrompt("");
              setLinks([]);
              setLinkDraft("");
              setAttachments([]);
              try {
                history.replaceState({ screen: "home" }, "", location.pathname);
                historyDepthRef.current = 0;
              } catch {
                /* ignore */
              }
            }}
          >
            {createStep === "done" ? "← Sesiones" : "Cancelar"}
          </button>
          <div className="mapp-head-center">Nueva sesión</div>
          <span className="mhead-spacer" />
        </header>

        <main className="mapp-body">
          {connError && (
            <div className="mcard error">
              <div className="mcard-title">Mac no disponible</div>
              <p className="mhint">{connError}</p>
              <button type="button" className="mbtn primary" onClick={() => load()}>
                Reintentar
              </button>
            </div>
          )}

          {links.length > 0 && createStep !== 3 && createStep !== "done" && (
            <div className="mshared-chip">
              <span className="mbadge">
                {links.length > 1
                  ? `${links.length} links`
                  : linkBadgeLabel(links[0]) ?? "Link"}
              </span>
              <span className="mshared-url mono">{links[0]}</span>
            </div>
          )}

          {options && createStep === 1 && dispatchHosts.length > 1 && (
            <section className="msection">
              <div className="mlabel">Servidor destino</div>
              <div className="mhost-picker">
                {dispatchHosts.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className={`mhost-opt${activeHost?.id === h.id ? " on" : ""}${h.online ? "" : " off"}`}
                    disabled={!h.online}
                    onClick={() => {
                      setTargetHostId(h.id);
                      setProviderId(null);
                      setEnvId(null);
                    }}
                  >
                    <span className={`mdot inline ${h.online ? "ok" : "err"}`} />
                    <span>{h.name}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {options && !activeTmuxAvailable && (
            <div className="mcard error">
              <div className="mcard-title">
                Falta tmux en {activeHost && !activeHost.isLocal ? activeHost.name : "la Mac"}
              </div>
              <p className="mhint">Instalá tmux para lanzar sesiones CLI.</p>
            </div>
          )}

          {options && createStep === 1 && (
            <section className="msection">
              <div className="mlabel">
                Paso 1 de 3 · Elegí el proveedor
                {activeHost && !activeHost.isLocal ? ` (${activeHost.name})` : ""}
              </div>
              <div className="mprov-list">
                {activeProviders.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="mprov-card"
                    disabled={!activeTmuxAvailable || !p.available || p.environments.length === 0}
                    onClick={() => pickProvider(p.id)}
                  >
                    <span className={`mprov-ico lg ${p.id}`}>
                      <ProviderIcon provider={p.id} size={24} />
                    </span>
                    <span className="mprov-info">
                      <span className="mprov-name">{p.label}</span>
                      <span className="mprov-meta">
                        {!p.available
                          ? "CLI no encontrado"
                          : p.environments.length === 0
                            ? "Sin environments"
                            : `${p.environments.length} ${
                                p.environments.length === 1 ? "environment" : "environments"
                              }`}
                      </span>
                    </span>
                    <span className="mchev">›</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {options && createStep === 2 && selectedProvider && (
            <section className="msection">
              <div className="mnavrow">
                <button
                  type="button"
                  className="mback"
                  onClick={() => popNav(() => setCreateStep(1))}
                >
                  ← Proveedores
                </button>
                <span className={`mpill ${selectedProvider.id}`}>
                  <ProviderIcon provider={selectedProvider.id} size={14} />
                  {selectedProvider.label}
                </span>
              </div>

              <div className="mlabel">Paso 2 de 3 · Elegí el environment</div>

              {selectedProvider.environments.length > 5 && (
                <input
                  type="search"
                  className="minput"
                  placeholder="Buscar environment..."
                  value={envQuery}
                  onChange={(e) => setEnvQuery(e.target.value)}
                />
              )}

              <div className="menv-list">
                {filteredEnvs.map((env) => (
                  <button
                    key={env.id}
                    type="button"
                    className="menv-card"
                    onClick={() => pickEnvironment(env)}
                  >
                    <div className="menv-top">
                      <span className="menv-name">{env.name}</span>
                      {env.meta?.cliTrusted === false && (
                        <span className="mtag warn">1ª vez en CLI</span>
                      )}
                      {env.additionalDirs.length > 0 && (
                        <span className="mtag">+{env.additionalDirs.length} carpetas</span>
                      )}
                      {env.meta?.branch && <span className="mtag mono">{env.meta.branch}</span>}
                    </div>
                    <div className="menv-path mono">{shortPath(env.cwd)}</div>
                  </button>
                ))}
                {filteredEnvs.length === 0 && (
                  <div className="mempty">Ningún environment coincide con "{envQuery}".</div>
                )}
              </div>
            </section>
          )}

          {options && createStep === 3 && selectedProvider && selectedEnv && (
            <form className="msection" onSubmit={submitCreate}>
              <div className="mnavrow">
                <button
                  type="button"
                  className="mback"
                  onClick={() => popNav(() => setCreateStep(2))}
                >
                  ← Environments
                </button>
                <button
                  type="button"
                  className={`mpill ${selectedProvider.id}`}
                  onClick={() => setCreateStep(1)}
                >
                  <ProviderIcon provider={selectedProvider.id} size={14} />
                  {selectedProvider.label}
                </button>
              </div>

              <div className="mtarget-card">
                <div className="mtarget-name">
                  {selectedEnv.name}
                  {activeHost && !activeHost.isLocal && (
                    <span className="mhost-pill mono" style={{ marginLeft: 8 }}>
                      {activeHost.name}
                    </span>
                  )}
                </div>
                <div className="menv-path mono">{shortPath(selectedEnv.cwd)}</div>
                {selectedEnv.additionalDirs.length > 0 && (
                  <div className="mtarget-extra">
                    +{selectedEnv.additionalDirs.length} carpetas adicionales
                  </div>
                )}
                {selectedEnv.meta?.cliTrusted === false && (
                  <div className="mtrust-warn">
                    Primera vez en CLI para esta carpeta: al lanzarla vas a poder confirmar la
                    confianza directo desde la pantalla de Sesiones.
                  </div>
                )}
              </div>

              <label className="mfield">
                <span className="mlabel">Nombre (opcional)</span>
                <input
                  type="text"
                  className="minput"
                  placeholder="Ej: Fix webhook retry"
                  value={sessionName}
                  maxLength={120}
                  onChange={(e) => setSessionName(e.target.value)}
                />
              </label>

              <label className="mfield">
                <span className="mlabel">Body</span>
                <textarea
                  className="mtextarea"
                  rows={5}
                  placeholder="¿Qué querés delegar en esta sesión?"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      submitCreate();
                    }
                  }}
                />
              </label>

              <div className="mfield">
                <div className="mfield-head">
                  <span className="mlabel">
                    Links{links.length > 0 ? ` (${links.length})` : ""}
                  </span>
                </div>
                {links.length > 0 && (
                  <div className="mlinks-list">
                    {links.map((item, idx) => {
                      const badge = linkBadgeLabel(item);
                      return (
                        <div key={`${item}-${idx}`} className="mlink-row">
                          {badge && <span className="mbadge">{badge}</span>}
                          <span className="mlink-url mono">{item}</span>
                          <button
                            type="button"
                            className="mlink-rm"
                            onClick={() => removeLink(idx)}
                            aria-label="Quitar link"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                <div className="mlink-add">
                  <input
                    type="url"
                    className="minput mono"
                    placeholder="https://..."
                    value={linkDraft}
                    onChange={(e) => setLinkDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addDraftLink();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="mlink-add-btn"
                    disabled={!linkDraft.trim()}
                    onClick={addDraftLink}
                  >
                    + Agregar
                  </button>
                </div>
              </div>

              <div className="mfield">
                <div className="mfield-head">
                  <span className="mlabel">
                    Adjuntos{attachments.length > 0 ? ` (${attachments.length}/${MAX_FILES})` : ""}
                  </span>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept="image/*,.pdf,.txt,.md,.json,.csv,.log"
                  className="mfile-hidden"
                  onChange={(e) => handlePickFiles(e.target.files)}
                />
                {attachments.length > 0 && (
                  <div className="matt-list">
                    {attachments.map((att) => {
                      const isImg = att.mimeType.startsWith("image/");
                      return (
                        <div key={att.id} className="matt-item">
                          {isImg ? (
                            <img src={att.dataUrl} alt="" className="matt-thumb" />
                          ) : (
                            <span className="matt-ico">📄</span>
                          )}
                          <div className="matt-info">
                            <div className="matt-name">{att.name}</div>
                            <div className="matt-size mono">{formatBytes(att.size)}</div>
                          </div>
                          <button
                            type="button"
                            className="mlink-rm"
                            onClick={() => removeAttachment(att.id)}
                            aria-label="Quitar adjunto"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                {attachments.length < MAX_FILES && (
                  <button
                    type="button"
                    className="matt-pick"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    + Adjuntar imagen o archivo
                  </button>
                )}
              </div>

              {submitError && <div className="minline-err">{submitError}</div>}

              <button
                type="submit"
                className="mbtn primary lg"
                disabled={
                  submitting ||
                  (!prompt.trim() &&
                    links.length === 0 &&
                    !linkDraft.trim() &&
                    attachments.length === 0)
                }
              >
                {submitting ? "Lanzando sesión..." : `Lanzar en ${selectedProvider.label} (auto)`}
              </button>
            </form>
          )}

          {createStep === "done" && launched && (
            <section className="mcard mdone">
              <div className="mdone-check">✓</div>
              <div className="mcard-title">
                {launched.name
                  ? launched.name
                  : launched.hostName
                    ? `Sesión lanzada en ${launched.hostName}`
                    : "Sesión lanzada en tu Mac"}
              </div>
              <p className="mhint">
                Corriendo en <strong>{launched.environmentName}</strong>
                {launched.hostName ? (
                  <>
                    {" "}
                    en <strong>{launched.hostName}</strong>
                  </>
                ) : null}{" "}
                con{" "}
                <strong>{PROVIDER_LABEL[launched.provider] ?? launched.provider}</strong> en modo
                auto
                {launched.attachments && launched.attachments.length > 0
                  ? ` · ${launched.attachments.length} ${
                      launched.attachments.length === 1 ? "adjunto" : "adjuntos"
                    }`
                  : ""}
                .
              </p>
              <button
                type="button"
                className="mlog-tmux mono"
                onClick={() => copyTmux(launched.tmuxSession)}
              >
                <span>tmux attach -t {displayTmuxName(launched.tmuxSession)}</span>
                <span className="mlog-copy">
                  {copiedTmux === launched.tmuxSession ? "Copiado" : "Copiar"}
                </span>
              </button>
              <div className="mrow">
                <button
                  type="button"
                  className="mbtn primary"
                  onClick={() => {
                    setLaunched(null);
                    setCreateStep(1);
                    setScreen("home");
                  }}
                >
                  Ver sesiones
                </button>
                <button
                  type="button"
                  className="mbtn"
                  onClick={() => {
                    setLaunched(null);
                    setCreateStep(1);
                  }}
                >
                  Delegar otra
                </button>
              </div>
            </section>
          )}
        </main>
      </div>
    );
  }

  // Screen: Home (Variant A — clean full-scale Sessions & Bandeja + FAB)
  const renderSessionCard = (s: Session, kind: "wait" | "work") => {
    const proj = projectOf(s);
    const running = runningSummary(s);
    const pq = s.pendingQuestion;
    const activeQ = pq?.questions[pq.activeIndex ?? 0];
    const preview = activeQ?.question
      ? `? ${firstLine(activeQ.question)}`
      : kind === "work" && running !== ""
        ? `◆ ${running}`
        : firstLine(plain(lastAgentText(s)));

    return (
      <div key={s.id} className={`msess-card ${kind}`}>
        <div className="msess-row-head">
          <button
            type="button"
            className="msess-main-btn"
            onClick={() => openSessionModal(s.id)}
          >
            <div className="msess-top">
              <span className={`mprov-ico sm ${s.provider}`}>
                <ProviderIcon provider={s.provider} size={16} />
              </span>
              <div className="msess-head-main">
                <div className="msess-name">{s.name}</div>
                <div className="msess-meta">
                  {s.hostName && <span className="mhost-pill mono">{s.hostName}</span>}
                  <span className="lproj" style={{ "--h": projectHue(proj) } as CSSProperties}>
                    <i />
                    <span>{proj}</span>
                  </span>
                  {s.gitBranch && <span className="msess-branch mono">{s.gitBranch}</span>}
                  <span>· {ago(s.lastActivity)}</span>
                </div>
              </div>
              <span className={`statusdot ${s.liveStatus}`} />
            </div>
          </button>
          <button
            type="button"
            className="mcheck"
            aria-label={`Marcar ${s.name} como lista`}
            title="Marcar como lista"
            onClick={() => markSessionDone(s, true)}
          >
            <CheckIcon />
          </button>
        </div>

        <button
          type="button"
          className="msess-body-btn"
          onClick={() => openSessionModal(s.id)}
        >
          {preview && <div className="msess-preview">{preview}</div>}
          <div className="msess-foot">
            {s.tmuxSession ? (
              <span className="mtag tmux mono">
                {s.pendingQuestion ? "tmux · responder pregunta" : "tmux · responder"}
              </span>
            ) : (
              <span className="msess-ro">solo lectura</span>
            )}
            <span className="msess-open">Abrir ›</span>
          </div>
        </button>
      </div>
    );
  };

  const renderInboxCard = (item: InboxItem) => {
    const done = item.status === "done";
    const resolved = inboxResolved(item);
    const hot = inboxHot(item);
    return (
      <div
        key={item.id}
        className={`mib-card${hot ? " hot" : ""}${resolved ? " resolved" : ""}`}
      >
        <button
          type="button"
          className={`mcheck${done ? " on" : ""}`}
          aria-pressed={done}
          aria-label={done ? `Reabrir ${item.title}` : `Marcar ${item.title} como lista`}
          onClick={() => setInboxStatus(item, done ? "pending" : "done")}
        >
          <CheckIcon />
        </button>
        <button
          type="button"
          className="mib-main"
          onClick={() => openInboxModal(item.id)}
        >
          <div className="mib-top">
            <i className={`iprio ${item.priority}`} aria-hidden="true" />
            <span className="mib-src">
              <SourceIcon source={item.source} />
              <span>{item.label}</span>
            </span>
            {item.since && <span className="mib-age mono">{ago(item.since)}</span>}
          </div>
          <div className="mib-title">{item.title}</div>
          {(item.where || item.who) && (
            <div className="mib-sub">
              {[item.where, item.who].filter(Boolean).join(" · ")}
            </div>
          )}
        </button>
      </div>
    );
  };

  const waitingBadgeCount = liveSessions.waiting.length + pendingTrust.length;

  return (
    <div className="mapp">
      <main className="mapp-body with-bottombar">
        {connError && (
          <div className="mcard error">
            <div className="mcard-title">Mac no disponible</div>
            <p className="mhint">{connError}</p>
            <button type="button" className="mbtn primary" onClick={() => load()}>
              Reintentar
            </button>
          </div>
        )}

        {homeTab === "sessions" && (
          <>
            {!connError && fleet && totalLive === 0 && (
              <div className="mempty-hero">
                <div className="mempty-hero-title">Sin sesiones activas</div>
                <p className="mhint">
                  Cuando un agente trabaje o espere respuesta en tu Mac aparece acá. Tocá{" "}
                  <strong>+</strong> abajo para delegar una sesión.
                </p>
              </div>
            )}

            {pendingTrust.length > 0 && (
              <section className="msection">
                <div className="mgroup-label wait">
                  <span>Confirmar carpeta en CLI</span>
                  <span className="mono">{pendingTrust.length}</span>
                </div>
                {trustError && <div className="minline-err">{trustError}</div>}
                <div className="msess-list">
                  {pendingTrust.map((d) => {
                    const isBusy = trustBusy === d.tmuxSession;
                    return (
                      <div key={d.tmuxSession} className="mtrust-card">
                        <div className="msess-top">
                          <span className={`mprov-ico sm ${d.provider}`}>
                            <ProviderIcon provider={d.provider} size={16} />
                          </span>
                          <div className="msess-head-main">
                            <div className="msess-name">{d.environmentName}</div>
                            <div className="msess-meta">
                              {d.hostName && <span className="mhost-pill mono">{d.hostName}</span>}
                              <span>{PROVIDER_LABEL[d.provider] ?? d.provider}</span>
                              <span>· {formatAgo(d.at)}</span>
                            </div>
                          </div>
                          <span className="statusdot waiting_input" />
                        </div>
                        <div className="mtrust-msg">
                          {d.paneSnippet || `Confirmar confianza para ${shortPath(d.cwd)}`}
                        </div>
                        <div className="menv-path mono">{shortPath(d.cwd)}</div>
                        <div className="mrow">
                          <button
                            type="button"
                            className="mbtn primary"
                            disabled={isBusy}
                            onClick={() => handleTrustDecision(d.tmuxSession, true)}
                          >
                            {isBusy ? "Confirmando..." : "Confiar y continuar"}
                          </button>
                          <button
                            type="button"
                            className="mbtn"
                            disabled={isBusy}
                            onClick={() => handleTrustDecision(d.tmuxSession, false)}
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {liveSessions.waiting.length > 0 && (
              <section className="msection">
                <div className="mgroup-label wait">
                  <span>Te esperan</span>
                  <span className="mono">{liveSessions.waiting.length}</span>
                </div>
                <div className="msess-list">
                  {liveSessions.waiting.map((s) => renderSessionCard(s, "wait"))}
                </div>
              </section>
            )}

            {liveSessions.working.length > 0 && (
              <section className="msection">
                <div className="mgroup-label work">
                  <span>Trabajando</span>
                  <span className="mono">{liveSessions.working.length}</span>
                </div>
                <div className="msess-list">
                  {liveSessions.working.map((s) => renderSessionCard(s, "work"))}
                </div>
              </section>
            )}

            {inactiveSessions.length > 0 && (
              <section className="msection">
                <button
                  type="button"
                  className="mgroup-label mgroup-toggle"
                  onClick={() => setShowInactiveSessions((v) => !v)}
                >
                  <span>{showInactiveSessions ? "▾" : "▸"} Inactivas / cerradas</span>
                  <span className="mono">{inactiveSessions.length}</span>
                </button>
                {showInactiveSessions && (
                  <div className="msess-list">
                    {inactiveSessions.map((s) => renderSessionCard(s, "work"))}
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {homeTab === "inbox" && (
          <>
            {!connError && inbox && inboxPendingCount === 0 && inboxDone.length === 0 && (
              <div className="mempty-hero">
                <div className="mempty-hero-title">Bandeja vacía</div>
                <p className="mhint">No hay ítems pendientes en tu bandeja.</p>
              </div>
            )}

            {inboxPendingHot.length > 0 && (
              <section className="msection">
                <div className="mgroup-label wait">
                  <span>Prioritarios</span>
                  <span className="mono">{inboxPendingHot.length}</span>
                </div>
                <div className="msess-list">{inboxPendingHot.map(renderInboxCard)}</div>
              </section>
            )}

            {inboxPendingRest.length > 0 && (
              <section className="msection">
                <div className="mgroup-label">
                  <span>Pendientes</span>
                  <span className="mono">{inboxPendingRest.length}</span>
                </div>
                <div className="msess-list">{inboxPendingRest.map(renderInboxCard)}</div>
              </section>
            )}

            {inboxPendingCount === 0 && inboxDone.length > 0 && (
              <div className="mempty">Todo al día en la bandeja.</div>
            )}

            {inboxDone.length > 0 && (
              <section className="msection">
                <button
                  type="button"
                  className="mresolved-toggle"
                  onClick={() => setShowResolvedInbox((v) => !v)}
                >
                  <span>Tratados ({inboxDone.length})</span>
                  <span>{showResolvedInbox ? "▾" : "▸"}</span>
                </button>
                {showResolvedInbox && (
                  <div className="msess-list">{inboxDone.map(renderInboxCard)}</div>
                )}
              </section>
            )}
          </>
        )}
      </main>

      {undoToast && (
        <div className="mundo-toast">
          <span>✓ {undoToast.label}</span>
          <button type="button" onClick={undoToast.undo}>
            Deshacer
          </button>
        </div>
      )}

      <nav className="mnav-bar" aria-label="Navegación principal">
        <div className="mnav-bar-inner">
          <button
            type="button"
            className={`mnav-item${homeTab === "sessions" ? " on" : ""}`}
            aria-current={homeTab === "sessions" ? "page" : undefined}
            aria-label="Sesiones"
            title="Sesiones"
            onClick={() => setHomeTab("sessions")}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <rect
                x="3"
                y="4"
                width="18"
                height="15"
                rx="3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
              />
              <path
                d="M7.5 10l2.5 2-2.5 2M12.5 14h4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            {waitingBadgeCount > 0 && (
              <span className="mnav-badge wait mono">{waitingBadgeCount}</span>
            )}
          </button>

          <button
            type="button"
            className={`mnav-item${homeTab === "inbox" ? " on" : ""}`}
            aria-current={homeTab === "inbox" ? "page" : undefined}
            aria-label="Bandeja"
            title="Bandeja"
            onClick={() => setHomeTab("inbox")}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M4 13V6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5V13m-16 0v4.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V13m-16 0h4.8l1.6 2.5h3.2L15.2 13H20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinejoin="round"
              />
            </svg>
            {inboxPendingCount > 0 && (
              <span className="mnav-badge mono">{inboxPendingCount}</span>
            )}
          </button>

          <button
            type="button"
            className="mnav-item create"
            aria-label="Nueva sesión"
            title="Nueva sesión"
            onClick={openNewSession}
            disabled={Boolean(connError)}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 5v14M5 12h14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.3"
                strokeLinecap="round"
              />
            </svg>
          </button>

          <button
            type="button"
            className="mnav-item"
            aria-label="Ajustes y Log"
            title="Ajustes y Log"
            onClick={openSettingsScreen}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
              <circle
                cx="12"
                cy="12"
                r="3.2"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
              />
              <path
                d="M12 2.8v2.6M12 18.6v2.6M21.2 12h-2.6M5.4 12H2.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8M18.5 18.5l-1.8-1.8M7.3 7.3 5.5 5.5"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      </nav>

      {/* Full-Height Session Detail Modal */}
      {openSession && (
        <SessionDetailModal
          s={openSession}
          onClose={closeSessionModal}
          onMarkDone={() => markSessionDone(openSession, true)}
          onReplied={() => {
            getFleet()
              .then(setFleet)
              .catch(() => {});
          }}
        />
      )}

      {/* Full-Height Inbox Item Detail Modal */}
      {openInboxItem && (
        <InboxDetailModal
          item={openInboxItem}
          onClose={closeInboxModal}
          onSetStatus={(status) => setInboxStatus(openInboxItem, status)}
          onCreateSession={openSessionFromInbox}
        />
      )}
    </div>
  );
}
