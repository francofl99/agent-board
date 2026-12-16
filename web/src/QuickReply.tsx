import { useState } from "react";
import { replyToDispatch } from "./api";

export const QUICK_COMMANDS: { label: string; text: string }[] = [
  { label: "Avanza", text: "Avanza" },
  { label: "Genera el PR", text: "Genera el PR" },
  { label: "Corre los tests", text: "Corre los tests" },
  { label: "Commit y push", text: "Hacé commit y push de los cambios" },
];

interface Props {
  tmuxSession: string;
  mobile?: boolean;
  onSent?: (text: string) => void;
}

export function QuickReply({ tmuxSession, mobile = false, onSent }: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState<string>("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; msg: string } | null>(null);

  const send = async (payload: string, tag: string) => {
    const clean = payload.trim();
    if (!clean || sending !== "") return;
    setSending(tag);
    setStatus(null);
    try {
      await replyToDispatch(tmuxSession, clean);
      if (tag === "input") setText("");
      setStatus({ kind: "ok", msg: `Enviado: "${clean.slice(0, 48)}${clean.length > 48 ? "…" : ""}"` });
      onSent?.(clean);
      setTimeout(() => setStatus((cur) => (cur?.kind === "ok" ? null : cur)), 3000);
    } catch (e) {
      setStatus({ kind: "err", msg: (e as Error).message });
    } finally {
      setSending("");
    }
  };

  return (
    <div
      className={`qreply${mobile ? " mobile" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="qreply-chips">
        {QUICK_COMMANDS.map((cmd) => (
          <button
            key={cmd.label}
            type="button"
            className="qreply-chip"
            disabled={sending !== ""}
            onClick={() => send(cmd.text, cmd.label)}
          >
            {sending === cmd.label ? "Enviando…" : cmd.label}
          </button>
        ))}
      </div>

      <form
        className="qreply-form"
        onSubmit={(e) => {
          e.preventDefault();
          send(text, "input");
        }}
      >
        <input
          type="text"
          className="qreply-input"
          placeholder="Responder a la sesión en tmux…"
          value={text}
          disabled={sending !== ""}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          type="submit"
          className="qreply-send"
          disabled={sending !== "" || text.trim() === ""}
        >
          {sending === "input" ? "…" : "Enviar"}
        </button>
      </form>

      {status && (
        <div className={`qreply-status ${status.kind}`}>{status.msg}</div>
      )}
    </div>
  );
}
