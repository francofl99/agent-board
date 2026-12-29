import { type MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  approvePrFromInbox,
  getSlack,
  launchAutopilot,
  notifyPrAuthor,
  openLink,
  openMentionSession,
  postAllCandidates,
  postToAutopilot,
} from "./api";
import { ago, clock } from "./format";
import { RichText } from "./RichText";
import { SOURCE_NAME, SourceIcon } from "./SourceIcon";
import type { InboxItem, InboxResponse, InboxSource, InboxStatus, MentionThreadStatus } from "./types";

export interface Decide {
  status?: InboxStatus;
  approve?: boolean;
  text?: string;
}

type Filter = "all" | InboxSource;

function viaBrowserProfile(e: MouseEvent<HTMLAnchorElement>) {
  const url = e.currentTarget.href;
  e.preventDefault();
  openLink(url).catch(() => window.open(url, "_blank", "noreferrer"));
}

const FILTERS: [Filter, string][] = [
  ["all", "Todo"],
  ["pr", "PRs"],
  ["jira", "Mirror"],
  ["slack", "Slack"],
  ["mail", "Mail"],
];

const SECTIONS: { key: InboxSource; label: string; empty: string }[] = [
  { key: "pr", label: "Pull requests", empty: "Sin PRs esperando tu review." },
  { key: "jira", label: "Mirror", empty: "Sin novedades." },
  { key: "slack", label: "Slack", empty: "Sin menciones pendientes." },
  { key: "mail", label: "Mail", empty: "Nada relevante." },
  { key: "alert", label: "Alertas", empty: "" },
];

const STATUS_TAG: Partial<Record<InboxStatus, string>> = { snoozed: "pospuesto", dismissed: "descartado" };

function remindTag(i: InboxItem): string | undefined {
  if (!i.pinned || i.remindAt === "" || Date.parse(i.remindAt) <= Date.now()) return undefined;
  const at = new Date(i.remindAt);
  const day = at.toDateString() === new Date().toDateString() ? "hoy" : "mañana";
  return `recordar ${day} ${at.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}`;
}

const resolved = (i: InboxItem) => i.status !== "pending" || i.executed !== null;
const hot = (i: InboxItem) => !resolved(i) && (i.priority === "red" || i.priority === "orange");
const matches = (i: InboxItem, q: string) =>
  [i.label, i.title, i.hint, i.where, i.who, i.summary].join(" ").toLowerCase().includes(q);
const isDm = (url: string) => /\/archives\/D[A-Z0-9]+\//i.test(url);

interface DetailBodyProps {
  item: InboxItem;
  draft: string | undefined;
  onDraft: (text: string) => void;
  onDecide: (patch: Decide) => void;
  slackReady: boolean;
  onSend: (text: string) => Promise<void>;
  inPanel?: boolean;
}

const MENTION_TAG: Record<MentionThreadStatus, string> = {
  queued: "en cola",
  running: "Claude analizando…",
  done: "analizado por Claude",
  failed: "análisis falló",
};

const PR_REASON_BULLET: Record<string, string> = {
  "tiene conflictos": "Resolver los conflictos de merge con la rama base",
  "es draft": "Sacarlo de draft (marcarlo como Ready for review)",
  "CI en curso": "Esperar a que terminen de correr los checks de CI",
  "CI en rojo": "Arreglar los checks de CI que están fallando",
  "GitHub no confirmó que sea mergeable": "Verificar que GitHub lo marque como mergeable",
  "hay hallazgos P0/P1": "Revisar los hallazgos bloqueantes (P0/P1) del review",
  "hay commits nuevos desde el análisis": "Revisar los commits nuevos subidos después del último análisis",
  "la review pide cambios": "Aplicar los cambios pedidos en la review",
  "la review deja comentarios": "Revisar los comentarios pendientes de la review",
};

function defaultPrDmMessage(url: string, reasons: string[]): string {
  const bullets = reasons
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => `- ${PR_REASON_BULLET[r] ?? (r.charAt(0).toUpperCase() + r.slice(1))}`);
  if (bullets.length === 0) {
    return `Hola! Quise aprobar tu PR ${url} pero todavía falta destrabarlo para poder aprobarlo. Cuando esté listo avisame y lo apruebo!`;
  }
  return [
    `Hola! Quise aprobar tu PR ${url} pero falta resolver esto para poder aprobarlo:`,
    ...bullets,
    "",
    "Cuando esté listo avisame y lo apruebo!",
  ].join("\n");
}

function DetailBody({ item, draft, onDraft, onDecide, slackReady, onSend, inPanel = false }: DetailBodyProps) {
  const [sending, setSending] = useState<"idle" | "sending" | "error">("idle");
  const [sendError, setSendError] = useState("");
  const [approving, setApproving] = useState<"idle" | "busy" | "done">("idle");
  const [linkedPrApproved, setLinkedPrApproved] = useState(Boolean(item.linkedPr?.approved));
  const [approveBlock, setApproveBlock] = useState<{
    reasons: string[];
    canForce: boolean;
    author: string;
    mode?: "pr" | "approve-send";
  } | null>(null);
  const [dmOpen, setDmOpen] = useState(false);
  const [dmText, setDmText] = useState("");
  const [dmState, setDmState] = useState<"idle" | "sending" | "error">("idle");
  const [dmError, setDmError] = useState("");
  const [dmSent, setDmSent] = useState<{ username: string; at: string; permalink: string; text: string } | null>(null);
  const [posting, setPosting] = useState<"idle" | "busy" | "done">("idle");

  useEffect(() => {
    setSending("idle");
    setSendError("");
    setApproving("idle");
    setLinkedPrApproved(Boolean(item.linkedPr?.approved));
    setApproveBlock(null);
    setDmOpen(false);
    setDmText("");
    setDmState("idle");
    setDmError("");
    setDmSent(null);
    setPosting("idle");
  }, [item.id]);

  useEffect(() => {
    if (item.linkedPr?.approved) setLinkedPrApproved(true);
  }, [item.linkedPr?.approved]);

  const done = item.status === "done";
  const text = draft ?? (item.approved ? item.approvedText : item.action?.text ?? "");
  const sendable = item.canSend && slackReady && item.sent === null && item.status === "pending";
  const linkedPr = sendable ? (item.linkedPr ?? null) : null;
  const canApprovePr =
    (item.canApprove || item.mention?.canApprove === true) &&
    item.executed === null &&
    item.status === "pending" &&
    approving !== "done";
  const approvePrimary = item.mention !== undefined ? item.mention.canApprove === true : true;
  const approveTitle =
    item.mention !== undefined && item.mention.canApprove !== true && (item.mention.gateReasons?.length ?? 0) > 0
      ? `Último chequeo: ${item.mention.gateReasons!.join(", ")} (al hacer click vuelve a chequear)`
      : "Aprueba el PR en GitHub como vos";

  const canPost = item.mention?.canPost === true && posting !== "done";
  const post = async () => {
    if (!canPost || posting === "busy") return;
    setPosting("busy");
    try {
      await postToAutopilot(item.id);
      setPosting("done");
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      try {
        reason = (JSON.parse(raw) as { error?: string }).error ?? raw;
      } catch {
        // Not the API's JSON: show as-is.
      }
      setSendError(reason);
      setSending("error");
      setPosting("idle");
    }
  };

  const approvePr = async (force = false) => {
    if (!canApprovePr || approving === "busy") return;
    setApproving("busy");
    setSendError("");
    if (force) setSending("idle");
    try {
      await approvePrFromInbox(item.id, text.trim(), force);
      setApproving("done");
      setApproveBlock(null);
      onDecide({ status: "done" });
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      let parsed: { error?: string; reasons?: string[]; canForce?: boolean; author?: string } | null = null;
      try {
        parsed = JSON.parse(raw) as { error?: string; reasons?: string[]; canForce?: boolean; author?: string };
        reason = parsed.error ?? raw;
      } catch {
        // Not the API's JSON: show as-is.
      }
      if (parsed && Array.isArray(parsed.reasons)) {
        setApproveBlock({
          reasons: parsed.reasons,
          canForce: parsed.canForce === true,
          author: parsed.author || item.who || "",
        });
      } else {
        setApproveBlock(null);
      }
      setSendError(reason);
      setSending("error");
      setApproving("idle");
    }
  };

  const openDmComposer = (reasons: string[]) => {
    setDmError("");
    setDmState("idle");
    setDmText(defaultPrDmMessage(item.url, reasons));
    setDmOpen(true);
  };

  const sendPrDm = async () => {
    if (dmState === "sending" || dmText.trim() === "") return;
    setDmState("sending");
    setDmError("");
    try {
      const reasons = approveBlock?.reasons ?? item.mention?.gateReasons ?? [];
      const res = await notifyPrAuthor(item.id, { text: dmText.trim(), reasons });
      setDmSent({
        username: res.recipient.username,
        at: res.sent.at,
        permalink: res.sent.permalink,
        text: res.sent.text,
      });
      setDmOpen(false);
      setDmState("idle");
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      try {
        reason = (JSON.parse(raw) as { error?: string }).error ?? raw;
      } catch {
        // ignore
      }
      setDmError(reason);
      setDmState("error");
    }
  };

  const send = async () => {
    if (!sendable || text.trim() === "" || sending === "sending" || approving === "busy") return;
    setSending("sending");
    setSendError("");
    try {
      await onSend(text.trim());
      setSending("idle");
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      try {
        reason = (JSON.parse(raw) as { error?: string }).error ?? raw;
      } catch {
        // Not the API's JSON: show as-is.
      }
      setSendError(reason);
      setSending("error");
    }
  };

  const approveAndSend = async (force = false) => {
    if (!sendable || !linkedPr || text.trim() === "" || sending === "sending" || approving === "busy") return;
    setApproving("busy");
    setSending("sending");
    setSendError("");
    if (force) setApproveBlock(null);
    let approvedNow = linkedPrApproved || Boolean(linkedPr.approved);
    try {
      if (!approvedNow) {
        await approvePrFromInbox(item.id, "", force, { prUrl: linkedPr.url, keepPending: true });
        approvedNow = true;
        setLinkedPrApproved(true);
        setApproveBlock(null);
      }
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      let parsed: { error?: string; reasons?: string[]; canForce?: boolean; author?: string } | null = null;
      try {
        parsed = JSON.parse(raw) as { error?: string; reasons?: string[]; canForce?: boolean; author?: string };
        reason = parsed.error ?? raw;
      } catch {
        // Not the API's JSON: show as-is.
      }
      if (parsed && Array.isArray(parsed.reasons)) {
        setApproveBlock({
          reasons: parsed.reasons,
          canForce: parsed.canForce === true,
          author: parsed.author || item.who || "",
          mode: "approve-send",
        });
      } else {
        setApproveBlock(null);
      }
      setSendError(reason);
      setSending("error");
      setApproving("idle");
      return;
    }
    try {
      await onSend(text.trim());
      setSending("idle");
      setApproving("done");
    } catch (e) {
      const raw = (e as Error).message.replace(/^\d+ /, "");
      let reason = raw;
      try {
        reason = (JSON.parse(raw) as { error?: string }).error ?? raw;
      } catch {
        // Not the API's JSON: show as-is.
      }
      setSendError(`PR aprobado en GitHub, pero falló Slack: ${reason}`);
      setSending("error");
      setApproving("idle");
    }
  };

  return (
    <div className={`ibody${inPanel ? " panel" : ""}`}>
      <div className="iacts">
        {sendable && (
          <button
            className="primary"
            disabled={sending === "sending" || approving === "busy" || text.trim() === ""}
            onClick={send}
          >
            {sending === "sending" && approving !== "busy" ? "Enviando…" : `Enviar ${isDm(item.url) ? "DM" : "en el hilo"}`} <kbd>⌘↵</kbd>
          </button>
        )}
        {sendable && linkedPr !== null && (
          <button
            disabled={sending === "sending" || approving === "busy" || text.trim() === ""}
            onClick={() => void approveAndSend(false)}
            title={
              linkedPrApproved
                ? `PR #${linkedPr.number} ya aprobado en GitHub · envía la respuesta en Slack`
                : `Aprueba ${linkedPr.repo.split("/")[1] ?? linkedPr.repo}#${linkedPr.number} en GitHub y envía la respuesta en Slack`
            }
          >
            {approving === "busy" ? "Aprobando y enviando…" : "Aprobar y responder en Slack"}
          </button>
        )}
        {sendable && linkedPr !== null && linkedPrApproved && (
          <span className="itag ok">PR #{linkedPr.number} aprobado</span>
        )}
        {canApprovePr && (
          <button
            className={approvePrimary ? "primary" : ""}
            disabled={approving === "busy"}
            onClick={() => void approvePr(false)}
            title={approveTitle}
          >
            {approving === "busy" ? "Aprobando…" : "Aprobar en GitHub"}
          </button>
        )}
        {approving === "done" && <span className="itag ok">aprobado en GitHub</span>}
        {canPost && (
          <button
            className={item.autopilot?.reason.startsWith("candidata") ? "primary" : ""}
            disabled={posting === "busy"}
            onClick={post}
            title="Le pone el label Claude en Mirror y, si está en Backlog, la pasa a Seleccionado para desarrollo"
          >
            {posting === "busy" ? "Postulando…" : "Mandar al autopilot"}
          </button>
        )}
        {posting === "done" && <span className="itag ok">postulada</span>}
        {item.source !== "pr" && item.group !== "autopilot" && !sendable && item.sent === null && item.action !== null && item.executed === null && (
          <button
            className={`primary${item.approved ? " on" : ""}`}
            onClick={() => onDecide(item.approved ? { approve: false } : { approve: true, text })}
          >
            {item.approved ? "Aprobada · deshacer" : "Aprobar"} <kbd>a</kbd>
          </button>
        )}
        <button onClick={() => onDecide({ status: done ? "pending" : "done" })}>
          {done ? "Reabrir" : "Tratado"} <kbd>x</kbd>
        </button>
        <button onClick={() => onDecide({ status: item.status === "snoozed" ? "pending" : "snoozed" })}>
          {item.status === "snoozed" ? "Despertar" : "Posponer"} <kbd>s</kbd>
        </button>
        <button
          className="ghost"
          onClick={() => onDecide({ status: item.status === "dismissed" ? "pending" : "dismissed" })}
        >
          {item.status === "dismissed" ? "Restaurar" : "Descartar"} <kbd>d</kbd>
        </button>
        {item.mention !== undefined && item.mention.sessionId !== "" && (
          <button className="ghost" onClick={() => void openMentionSession(item.id)} title="Retoma la sesión del análisis en una tab de terminal">
            Continuar sesión
          </button>
        )}
        {item.url !== "" && (
          <a className="iopen" href={item.url} target="_blank" rel="noreferrer" onClick={viaBrowserProfile}>
            Abrir en {SOURCE_NAME[item.source]} ↗
          </a>
        )}
      </div>
      {sending === "error" && (
        <div className="ierr-box">
          <p className="ierr">
            {canPost
              ? "No se postuló"
              : approving === "idle" && (canApprovePr || approveBlock?.mode === "approve-send")
                ? "No se aprobó"
                : "No se envió"}
            : {sendError}
          </p>
          {approveBlock?.canForce && approveBlock.mode === "approve-send" && sendable && linkedPr !== null && (
            <div className="iacts" style={{ marginTop: 6 }}>
              <button
                disabled={approving === "busy" || text.trim() === ""}
                onClick={() => void approveAndSend(true)}
                title="Aprueba el PR en GitHub ignorando conflictos, CI o draft, y luego envía la respuesta en Slack"
              >
                {approving === "busy" ? "Aprobando y enviando…" : "Aprobar forzado y responder en Slack"}
              </button>
            </div>
          )}
          {approveBlock?.canForce && approveBlock.mode !== "approve-send" && canApprovePr && (
            <div className="iacts" style={{ marginTop: 6 }}>
              <button
                disabled={approving === "busy"}
                onClick={() => void approvePr(true)}
                title="Aprueba el PR en GitHub ignorando conflictos, CI o draft"
              >
                {approving === "busy" ? "Aprobando…" : "Aprobar forzado"}
              </button>
              {slackReady && (
                <button
                  disabled={dmState === "sending"}
                  onClick={() => openDmComposer(approveBlock.reasons)}
                  title="Envía un DM privado en Slack al autor indicando qué falta para aprobar"
                >
                  Avisar por DM al dev
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {dmOpen && (
        <div className="isub iprop">
          <span className="ilabel">
            <span>DM privado al dev {approveBlock?.author ? `(@${approveBlock.author})` : ""}</span>
            <span className="dim">Slack · DM</span>
          </span>
          <textarea
            rows={4}
            value={dmText}
            disabled={dmState === "sending"}
            onChange={(e) => setDmText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.metaKey) {
                e.preventDefault();
                void sendPrDm();
              }
            }}
          />
          <div className="iacts" style={{ marginTop: 6 }}>
            <button className="primary" disabled={dmState === "sending" || dmText.trim() === ""} onClick={() => void sendPrDm()}>
              {dmState === "sending" ? "Enviando DM…" : "Enviar DM"} <kbd>⌘↵</kbd>
            </button>
            <button disabled={dmState === "sending"} onClick={() => setDmOpen(false)}>
              Cancelar
            </button>
          </div>
          {dmState === "error" && <p className="ierr">{dmError}</p>}
        </div>
      )}
      {dmSent !== null && (
        <section className="isub isent">
          <h4>
            DM enviado a @{dmSent.username} · {clock(dmSent.at)} ·{" "}
            <a href={dmSent.permalink} target="_blank" rel="noreferrer" onClick={viaBrowserProfile}>
              ver en Slack ↗
            </a>
          </h4>
          <p>{dmSent.text}</p>
        </section>
      )}
      {item.pinned && item.noteText !== "" && item.noteText !== item.title && (
        <section className="isub">
          <h4>Tu nota</h4>
          <RichText text={item.noteText} onLink={viaBrowserProfile} />
        </section>
      )}
      {item.summary !== "" && (
        <section className="isub">
          <h4>Resumen</h4>
          <RichText text={item.summary} onLink={viaBrowserProfile} />
        </section>
      )}
      {item.suggestion !== "" && (
        <section className="isub">
          <h4>Sugerencia</h4>
          <RichText text={item.suggestion} onLink={viaBrowserProfile} />
        </section>
      )}
      {item.findings.length > 0 && (
        <section className="isub">
          <h4>Hallazgos</h4>
          <ul className="ifind">
            {item.findings.map((f, i) => (
              <li key={i}>
                <span className={`isev ${f.severity.toLowerCase()}`}>{f.severity}</span>
                <span>
                  {f.location !== "" && <code>{f.location}</code>} {f.text}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {sendable && (
        <label className="isub iprop">
          <span className="ilabel">
            <span>{item.action?.label ?? "Respuesta"}</span>
            <span className="dim">Slack · {isDm(item.url) ? "DM" : "hilo"}</span>
          </span>
          <textarea
            rows={5}
            value={text}
            placeholder="Escribí la respuesta…"
            disabled={sending === "sending"}
            onChange={(e) => onDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && e.metaKey) {
                e.preventDefault();
                send();
              }
            }}
          />
        </label>
      )}
      {item.sent !== null && (
        <section className="isub isent">
          <h4>
            Enviado {clock(item.sent.at)} ·{" "}
            <a href={item.sent.permalink} target="_blank" rel="noreferrer" onClick={viaBrowserProfile}>
              ver en Slack ↗
            </a>
          </h4>
          <p>{item.sent.text}</p>
        </section>
      )}
      {canApprovePr && (
        <label className="isub iprop">
          <span className="ilabel">
            <span>{item.action?.label ?? "Aprobar"}</span>
            <span className="dim">{item.action?.target ?? "GitHub · review APPROVE"}</span>
          </span>
          <textarea
            rows={3}
            value={text}
            placeholder="Comentario opcional de la review (vacío aprueba sin comentario)…"
            disabled={approving === "busy"}
            onChange={(e) => onDraft(e.target.value)}
          />
        </label>
      )}
      {!sendable && !canApprovePr && item.sent === null && item.action !== null && item.executed === null && (
        <label className="isub iprop">
          <span className="ilabel">
            <span>{item.action.label}</span>
            <span className="dim">{item.action.target}</span>
          </span>
          <textarea rows={5} value={text} disabled={item.approved} onChange={(e) => onDraft(e.target.value)} />
        </label>
      )}
      {sendable ? (
        <p className="inote">Se envía como vos, al confirmar, y el item queda como tratado.</p>
      ) : canApprovePr ? (
        <p className="inote">
          Aprueba en GitHub como vos. Antes valida contra GitHub que esté abierto, sin conflictos y con CI verde.
        </p>
      ) : item.canSend && !slackReady && item.sent === null ? (
        <p className="inote">Para responder desde acá, configurá el token de Slack (ver README).</p>
      ) : (
        item.action !== null && (
          <p className="inote">
            Nada se envía desde acá: Claude ejecuta lo aprobado en la próxima corrida, y solo si la propuesta sigue
            siendo la misma.
          </p>
        )
      )}
    </div>
  );
}

interface RowProps {
  item: InboxItem;
  selected: boolean;
  open: boolean;
  compact: boolean;
  draft: string | undefined;
  onSelect: () => void;
  onDraft: (text: string) => void;
  onDecide: (patch: Decide) => void;
  slackReady: boolean;
  onSend: (text: string) => Promise<void>;
}

function Row({ item, selected, open, compact, draft, onSelect, onDraft, onDecide, slackReady, onSend }: RowProps) {
  const done = item.status === "done";
  const tag = item.executed !== null ? `ejecutada · ${item.executed.result}` : STATUS_TAG[item.status];
  const cls = [
    "irow",
    item.source === "note" ? "pinsrc" : item.source,
    hot(item) ? "hot" : "",
    resolved(item) ? "resolved" : "",
    selected ? "sel" : "",
  ];
  return (
    <article className={cls.filter(Boolean).join(" ")} data-row={item.id}>
      <div className="iline">
        <button
          className={`icheck${done ? " on" : ""}`}
          aria-pressed={done}
          aria-label={done ? `Marcar ${item.label} como pendiente` : `Marcar ${item.label} como tratado`}
          onClick={() => onDecide({ status: done ? "pending" : "done" })}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <i className={`iprio ${item.priority}`} aria-hidden="true" />
        <span className="ipill" title={SOURCE_NAME[item.source]}>
          <SourceIcon source={item.source} />
          <span className="sr">{SOURCE_NAME[item.source]} </span>
          {item.label}
        </span>
        <button className="imain" aria-expanded={compact ? open : selected} onClick={onSelect}>
          <span className="ititle">{item.title}</span>
        </button>
        {item.approved && <span className="itag ok">aprobada · próxima corrida</span>}
        {item.sent !== null && <span className="itag ok">enviado {clock(item.sent.at)}</span>}
        {remindTag(item) !== undefined && <span className="itag">{remindTag(item)}</span>}
        {tag !== undefined && <span className="itag">{tag}</span>}
        {item.autopilot !== undefined && !resolved(item) && (
          <span className={`itag${item.autopilot.ready ? " ok" : ""}`} title={item.autopilot.reason}>
            {item.autopilot.ready ? "autopilot listo" : `autopilot: ${item.autopilot.reason}`}
          </span>
        )}
        {item.mention !== undefined && !resolved(item) && (
          <span className={`itag${item.mention.status === "done" ? " ok" : ""}`} title={item.mention.error}>
            {MENTION_TAG[item.mention.status]}
          </span>
        )}
        {item.hostName && (
          <span className="lhost-pill mono" title={`Procesado en ${item.hostName}`}>
            {item.hostName}
          </span>
        )}
        <span className="iwhere">{item.where}</span>
        <span className="iwho">{item.who}</span>
        <span className="itime">{item.since === "" ? "—" : ago(item.since)}</span>
      </div>
      {compact && open && (
        <DetailBody
          item={item}
          draft={draft}
          onDraft={onDraft}
          onDecide={onDecide}
          slackReady={slackReady}
          onSend={onSend}
        />
      )}
    </article>
  );
}

interface Props {
  data: InboxResponse | null;
  error: string;
  onDecide: (item: InboxItem, patch: Decide) => void;
  onSend: (item: InboxItem, text: string) => Promise<void>;
  active?: boolean;
  compact?: boolean;
}

export function Inbox({ data, error, onDecide, onSend, active = true, compact = false }: Props) {
  const [slackReady, setSlackReady] = useState(false);
  useEffect(() => {
    getSlack().then(
      (s) => setSlackReady(s.configured),
      () => setSlackReady(false)
    );
  }, []);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selId, setSelId] = useState<string | null>(null);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [launch, setLaunch] = useState<{ state: "idle" | "busy" | "ok" | "error"; text: string }>({
    state: "idle",
    text: "",
  });
  const startAutopilot = async () => {
    setLaunch({ state: "busy", text: "" });
    try {
      const r = await launchAutopilot();
      setLaunch({ state: "ok", text: `Abierto en ${r.app}: ${r.command}` });
    } catch (e) {
      setLaunch({ state: "error", text: (e as Error).message.replace(/^\d+ /, "") });
    }
  };
  const [postAll, setPostAll] = useState<{ state: "idle" | "busy" | "ok" | "error"; text: string }>({ state: "idle", text: "" });
  const postCandidates = async () => {
    setPostAll({ state: "busy", text: "" });
    try {
      const r = await postAllCandidates();
      const failed = r.failed.map((f) => `${f.id.replace(/^jira:/, "")}: ${f.error}`).join(" · ");
      setPostAll({
        state: r.failed.length > 0 ? "error" : "ok",
        text: `${r.posted.length} postuladas${failed !== "" ? `. No se pudieron: ${failed}` : ""}`,
      });
    } catch (e) {
      setPostAll({ state: "error", text: (e as Error).message.replace(/^\d+ /, "") });
    }
  };
  const search = useRef<HTMLInputElement>(null);

  const items = data?.items ?? [];
  const pending = items.filter((i) => !resolved(i));
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((i) => (filter === "all" || i.source === filter) && (q === "" || matches(i, q)));
  }, [items, filter, query]);

  const pinned = visible.filter((i) => i.pinned && !resolved(i));
  const grouped = (i: InboxItem) => i.group === "autopilot";
  // Launched first, then posted, then the candidates, then the rest.
  const autoRank = (i: InboxItem) =>
    i.autopilot?.reason.startsWith("lanzada") ? 0 : i.autopilot?.ready ? 1 : i.autopilot?.reason.startsWith("candidata") ? 2 : 3;
  const auto = visible.filter((i) => grouped(i) && !i.pinned && !resolved(i)).sort((a, b) => autoRank(a) - autoRank(b));
  const now = visible.filter((i) => i.now && !i.pinned && !grouped(i) && !resolved(i));
  const sections = SECTIONS.filter((s) => filter === "all" || s.key === filter)
    .map((s) => ({
      ...s,
      rows: visible.filter((i) => i.source === s.key && !i.now && !i.pinned && !grouped(i) && !resolved(i)),
    }))
    .filter((s) => s.rows.length > 0 || (s.key !== "alert" && filter === s.key) || (filter === "all" && s.key !== "alert"));
  const done = visible.filter(resolved);
  const flat = [...pinned, ...now, ...auto, ...sections.flatMap((s) => s.rows), ...done];
  const sel = flat.find((i) => i.id === selId) ?? flat[0];

  const selectItem = (id: string) => {
    setSelId(id);
    if (compact) setOpened((o) => ({ ...o, [id]: !o[id] }));
  };

  const decide = (item: InboxItem, patch: Decide) => {
    setSelId(item.id);
    if (patch.approve !== undefined) setDrafts(({ [item.id]: _, ...rest }) => rest);
    onDecide(item, patch);
  };

  const approve = (item: InboxItem) => {
    if (item.source === "pr" || item.action === null || item.executed !== null) return;
    decide(item, item.approved ? { approve: false } : { approve: true, text: drafts[item.id] ?? item.action.text });
  };

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      const typing = tag === "INPUT" || tag === "TEXTAREA";
      if (e.key === "Escape") {
        if (typing) (e.target as HTMLElement).blur();
        else setQuery("");
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      const i = sel === undefined ? -1 : flat.indexOf(sel);
      const f = Number(e.key);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const next = flat[Math.max(0, Math.min(flat.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
        if (next !== undefined) {
          setSelId(next.id);
          document.querySelector(`[data-row="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === " " && sel !== undefined) selectItem(sel.id);
      else if (e.key === "x" && sel !== undefined) decide(sel, { status: sel.status === "done" ? "pending" : "done" });
      else if (e.key === "s" && sel !== undefined)
        decide(sel, { status: sel.status === "snoozed" ? "pending" : "snoozed" });
      else if (e.key === "d" && sel !== undefined)
        decide(sel, { status: sel.status === "dismissed" ? "pending" : "dismissed" });
      else if (e.key === "a" && sel !== undefined) approve(sel);
      else if (e.key === "/") search.current?.focus();
      else if (f >= 1 && f <= FILTERS.length) setFilter(FILTERS[f - 1][0]);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const red = pending.filter((i) => i.priority === "red").length;
  const orange = pending.filter((i) => i.priority === "orange").length;
  const approved = items.filter((i) => i.approved).length;
  const report = data?.report;
  const count = (f: Filter) => pending.filter((i) => f === "all" || i.source === f).length;

  const row = (item: InboxItem) => (
    <Row
      key={item.id}
      item={item}
      selected={item.id === sel?.id}
      open={opened[item.id] === true}
      compact={compact}
      draft={drafts[item.id]}
      onSelect={() => selectItem(item.id)}
      onDraft={(text) => setDrafts((d) => ({ ...d, [item.id]: text }))}
      onDecide={(patch) => decide(item, patch)}
      slackReady={slackReady}
      onSend={async (text) => {
        await onSend(item, text);
        setDrafts(({ [item.id]: _, ...rest }) => rest);
      }}
    />
  );

  const listBody = (
    <div className={`lcontent${compact ? "" : " full"}`}>
      {data !== null && items.length === 0 ? (
        <div className="lempty">
          <b>La bandeja está vacía</b>
          <span>La rutina inbox-triage escribe ~/.agent-board/inbox.json en cada corrida.</span>
        </div>
      ) : (
        <>
          <div className="ichips" role="group" aria-label="Filtrar por fuente">
            {FILTERS.map(([key, label], n) => (
              <button
                key={key}
                className={`ichip ${key}${filter === key ? " on" : ""}`}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                title={`${label} (${n + 1})`}
              >
                {key !== "all" && <SourceIcon source={key} />}
                {label}
                <span className="n">{count(key)}</span>
              </button>
            ))}
          </div>

          {(report?.sourcesDown.length ?? 0) > 0 && (
            <div className="iwarn">
              Fuentes caídas en la última corrida:{" "}
              {report!.sourcesDown.map((s) => `${s.source} (${s.error})`).join(" · ")}
            </div>
          )}

          {pinned.length > 0 && (
            <section className="lgroup">
              <div className="igrouphead now">
                <SourceIcon source="pin" />
                <span className="nm">Anotados</span>
                <span className="n">{pinned.length}</span>
                <span className="rule" />
              </div>
              {pinned.map(row)}
            </section>
          )}

          {now.length > 0 && (
            <section className="lgroup">
              <div className="igrouphead now">
                <SourceIcon source="now" />
                <span className="nm">Ahora</span>
                <span className="n">{now.length}</span>
                <span className="rule" />
              </div>
              {now.map(row)}
            </section>
          )}

          {(auto.length > 0 || (report?.notes.autopilot !== undefined && (filter === "all" || filter === "jira"))) && (
            <section className="lgroup">
              <div className="igrouphead jira">
                <SourceIcon source="jira" />
                <span className="nm">Autopilot · Mirror</span>
                <span className="n">{auto.length}</span>
                <span className="rule" />
                <span className="iacts">
                  {auto.some((i) => i.autopilot?.reason.startsWith("candidata")) && (
                    <button
                      disabled={postAll.state === "busy"}
                      title="Le pone el label Claude a todas las candidatas y pasa a Seleccionado las que están en Backlog"
                      onClick={postCandidates}
                    >
                      {postAll.state === "busy"
                        ? "Postulando…"
                        : `Mandar candidatas · ${auto.filter((i) => i.autopilot?.reason.startsWith("candidata")).length}`}
                    </button>
                  )}
                  <button
                    className="primary"
                    disabled={launch.state === "busy"}
                    title="Abre una tab de terminal y corre /jira-autopilot"
                    onClick={startAutopilot}
                  >
                    {launch.state === "busy"
                      ? "Abriendo…"
                      : `Lanzar autopilot · ${auto.filter((i) => i.autopilot?.ready === true).length} postuladas`}
                  </button>
                </span>
              </div>
              {auto.length === 0 && <p className="iempty">{report?.notes.autopilot}</p>}
              {auto.map(row)}
              {auto.length > 0 && report?.notes.autopilot && <p className="ifoot">{report.notes.autopilot}</p>}
              {launch.state === "ok" && (
                <p className="ifoot">{launch.text}. Confirmá el diálogo de confianza en cada tab que abra.</p>
              )}
              {launch.state === "error" && <p className="ierr">No se pudo abrir la terminal: {launch.text}</p>}
              {postAll.state === "ok" && <p className="ifoot">{postAll.text}. Ya las toma Lanzar autopilot.</p>}
              {postAll.state === "error" && <p className="ierr">{postAll.text}</p>}
            </section>
          )}

          {sections.map((s) => (
            <section className="lgroup" key={s.key}>
              <div className={`igrouphead ${s.key}`}>
                <SourceIcon source={s.key} />
                <span className="nm">{s.label}</span>
                <span className="n">{s.rows.length}</span>
                <span className="rule" />
              </div>
              {s.rows.length === 0 && <p className="iempty">{report?.notes[s.key] ?? s.empty}</p>}
              {s.rows.map(row)}
              {s.rows.length > 0 && report?.notes[s.key] && <p className="ifoot">{report.notes[s.key]}</p>}
            </section>
          ))}

          {done.length > 0 && (
            <section className="lgroup">
              <div className="igrouphead done">
                <SourceIcon source="done" />
                <span className="nm">Resueltos</span>
                <span className="n">{done.length}</span>
                <span className="rule" />
              </div>
              {done.map(row)}
            </section>
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="list inbox">
      <div className="lhead">
        <b className="lbrand">Bandeja</b>
        <span className="icount red">
          <i />
          {red} urgente
        </span>
        <span className="icount orange">
          <i />
          {orange} hoy
        </span>
        {approved > 0 && <span className="icount ok">{approved} aprobadas</span>}
        <span className="grow" />
        <label className="lsearch">
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="2.4" />
            <line x1="15.5" y1="15.5" x2="21" y2="21" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          </svg>
          <input ref={search} value={query} placeholder="Buscar" onChange={(e) => setQuery(e.target.value)} />
          <kbd>/</kbd>
        </label>
        <span className="lscan mono" title={report?.generatedAt ?? ""}>
          <i className={error !== "" || (report?.sourcesDown.length ?? 0) > 0 ? "stale" : ""} />
          {report?.generatedAt
            ? `corrida hace ${ago(report.generatedAt)}${report.nextRunAt ? ` · próxima ${clock(report.nextRunAt)}` : ""}`
            : "sin corridas"}
        </span>
      </div>

      {compact ? (
        <div className="lscroll">{listBody}</div>
      ) : (
        <div className="md-split inbox-split">
          <div className="md-list">{listBody}</div>
          <aside className="md-detail" aria-label="Detalle del item">
            {sel ? (
              <>
                <div className={`md-det-head ${sel.source === "note" ? "pinsrc" : sel.source}`}>
                  <div className="md-det-top">
                    <i className={`iprio ${sel.priority}`} aria-hidden="true" />
                    <span className="ipill" title={SOURCE_NAME[sel.source]}>
                      <SourceIcon source={sel.source} />
                      {sel.label}
                    </span>
                    {sel.where && <span className="iwhere">{sel.where}</span>}
                    <span className="grow" />
                    {sel.who && <span className="md-det-who">{sel.who}</span>}
                    <span className="mono md-det-cost">{sel.since === "" ? "—" : ago(sel.since)}</span>
                  </div>
                  <h2 className="md-det-title">{sel.title}</h2>
                </div>
                <div className="md-det-body">
                  <DetailBody
                    item={sel}
                    draft={drafts[sel.id]}
                    onDraft={(text) => setDrafts((d) => ({ ...d, [sel.id]: text }))}
                    onDecide={(patch) => decide(sel, patch)}
                    slackReady={slackReady}
                    onSend={async (text) => {
                      await onSend(sel, text);
                      setDrafts(({ [sel.id]: _, ...rest }) => rest);
                    }}
                    inPanel
                  />
                </div>
              </>
            ) : (
              <div className="md-empty">
                <b>Seleccioná un item de la bandeja</b>
                <span>Acá vas a ver el resumen, hallazgos y compositor de respuesta.</span>
              </div>
            )}
          </aside>
        </div>
      )}

      <div className="lfoot">
        <span className="lnote mono">{error !== "" ? `sin backend — ${error}` : ""}</span>
        <span>
          <b>↑↓</b> seleccionar
        </span>
        <span>
          <b>x</b> tratado
        </span>
        <span>
          <b>a</b> aprobar
        </span>
        <span>
          <b>s</b> posponer
        </span>
        <span>
          <b>d</b> descartar
        </span>
        <span>
          <b>1–5</b> fuente
        </span>
        <span>
          <b>[</b> barra lateral
        </span>
        <span className="lnote" />
      </div>
    </div>
  );
}
