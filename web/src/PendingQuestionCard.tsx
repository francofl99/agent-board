import { useEffect, useState } from "react";
import { answerDispatchPrompt } from "./api";
import { clock } from "./format";
import { MessageText } from "./MessageText";
import type { PendingQuestion } from "./types";

interface Props {
  question: PendingQuestion;
  tmuxSession?: string;
  mobile?: boolean;
  onOpenUrl?: (url: string) => void;
  onAnswered?: (summary: string) => void;
}

export function PendingQuestionCard({
  question,
  tmuxSession,
  mobile = false,
  onOpenUrl,
  onAnswered,
}: Props) {
  const total = question.questions.length;
  const activeIdx = Math.min(Math.max(question.activeIndex ?? 0, 0), Math.max(total - 1, 0));
  const active = question.questions[activeIdx];
  const questionKey = `${question.toolUseId ?? ""}:${activeIdx}:${active?.question ?? ""}`;

  const [selected, setSelected] = useState<number[]>([]);
  const [customText, setCustomText] = useState("");
  const [busy, setBusy] = useState<string>("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);

  useEffect(() => {
    setSelected([]);
    setCustomText("");
    setStatus(null);
  }, [questionKey]);

  if (!active) return null;

  const interactive = Boolean(tmuxSession);
  const badge = active.header
    ? `${question.kind === "prompt" ? "Confirmación" : "Pregunta"} · ${active.header}`
    : question.kind === "prompt"
      ? "Confirmación requerida"
      : "Pregunta del agente";

  const send = async (
    payload: { optionIndex?: number; optionIndices?: number[]; customText?: string; cancel?: boolean },
    tag: string,
    summary: string
  ) => {
    if (!tmuxSession || busy !== "") return;
    setBusy(tag);
    setStatus(null);
    try {
      await answerDispatchPrompt(tmuxSession, payload);
      if (payload.customText) setCustomText("");
      setStatus({ kind: "ok", msg: `Enviado: ${summary}` });
      onAnswered?.(summary);
    } catch (e) {
      setStatus({ kind: "err", msg: (e as Error).message });
    } finally {
      setBusy("");
    }
  };

  const toggleMulti = (idx: number) => {
    setSelected((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b)
    );
  };

  const submitMulti = () => {
    const clean = customText.trim();
    if (selected.length === 0 && clean === "") return;
    const labels = selected.map((i) => active.options[i]?.label).filter(Boolean);
    if (clean !== "") labels.push(clean);
    void send(
      {
        optionIndices: selected,
        ...(clean !== "" ? { customText: clean } : {}),
      },
      "multi",
      labels.join(", ")
    );
  };

  return (
    <section
      className={`pq-card${mobile ? " mobile" : ""}`}
      onClick={(e) => e.stopPropagation()}
      aria-label="Pregunta pendiente del agente"
    >
      <div className="pq-head">
        <span className="statusdot waiting_input" />
        <span className="pq-badge">{badge}</span>
        {total > 1 && (
          <span className="pq-step mono">
            {activeIdx + 1}/{total}
          </span>
        )}
        <span className="grow" />
        {question.at && <span className="pq-at mono">{clock(question.at)}</span>}
        {interactive && (
          <button
            type="button"
            className="pq-cancel"
            disabled={busy !== ""}
            onClick={() => send({ cancel: true }, "cancel", "Cancelado (Esc)")}
            title="Enviar Escape a la terminal"
          >
            {busy === "cancel" ? "…" : "Esc"}
          </button>
        )}
      </div>

      <div className="pq-question">
        <MessageText text={active.question} onOpenUrl={onOpenUrl} />
      </div>

      {active.options.length > 0 && (
        <div className="pq-options">
          {active.options.map((opt, idx) => {
            const isChecked = selected.includes(idx);
            const tag = `opt-${idx}`;
            const isSending = busy === tag;
            if (!interactive) {
              return (
                <div key={idx} className="pq-opt readonly">
                  <span className="pq-opt-num mono">{idx + 1}</span>
                  <div className="pq-opt-body">
                    <div className="pq-opt-label">{opt.label}</div>
                    {opt.description && <div className="pq-opt-desc">{opt.description}</div>}
                  </div>
                </div>
              );
            }
            return (
              <button
                key={idx}
                type="button"
                className={`pq-opt${isChecked ? " checked" : ""}${isSending ? " busy" : ""}`}
                disabled={busy !== ""}
                onClick={() => {
                  if (active.multiSelect) {
                    toggleMulti(idx);
                  } else {
                    void send({ optionIndex: idx }, tag, opt.label);
                  }
                }}
              >
                <span className="pq-opt-num mono">
                  {active.multiSelect ? (isChecked ? "✓" : "○") : idx + 1}
                </span>
                <div className="pq-opt-body">
                  <div className="pq-opt-label">
                    {isSending ? "Enviando…" : opt.label}
                  </div>
                  {opt.description && <div className="pq-opt-desc">{opt.description}</div>}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {interactive && active.multiSelect && (
        <div className="pq-multi-foot">
          {question.allowCustom && (
            <input
              type="text"
              className="qreply-input"
              placeholder="Opcional: otra respuesta…"
              value={customText}
              disabled={busy !== ""}
              onChange={(e) => setCustomText(e.target.value)}
            />
          )}
          <button
            type="button"
            className="qreply-send pq-submit"
            disabled={busy !== "" || (selected.length === 0 && customText.trim() === "")}
            onClick={submitMulti}
          >
            {busy === "multi" ? "Enviando…" : "Enviar selección"}
          </button>
        </div>
      )}

      {interactive && !active.multiSelect && question.allowCustom && (
        <form
          className="qreply-form pq-custom"
          onSubmit={(e) => {
            e.preventDefault();
            const clean = customText.trim();
            if (!clean) return;
            void send({ customText: clean }, "custom", clean);
          }}
        >
          <input
            type="text"
            className="qreply-input"
            placeholder="Otra respuesta…"
            value={customText}
            disabled={busy !== ""}
            onChange={(e) => setCustomText(e.target.value)}
          />
          <button
            type="submit"
            className="qreply-send"
            disabled={busy !== "" || customText.trim() === ""}
          >
            {busy === "custom" ? "…" : "Enviar"}
          </button>
        </form>
      )}

      {!interactive && (
        <div className="pq-ro-note">Respondé desde la sesión donde corre el agente.</div>
      )}

      {status && <div className={`qreply-status ${status.kind}`}>{status.msg}</div>}
    </section>
  );
}
