import { useCallback, useEffect, useState } from "react";
import { getMentionLog, getMentions, retryMention, runMentions, saveMentionsConfig } from "./api";
import { ago, clock } from "./format";
import type { MentionRun, MentionsConfig, MentionsResponse, MentionThread } from "./types";

const POLL_MS = 5000;

const THREAD_STATUS: Record<MentionThread["status"], string> = {
  queued: "en cola",
  running: "analizando",
  done: "analizado",
  failed: "falló",
};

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

function NumberField({
  label,
  value,
  min,
  onSave,
}: {
  label: string;
  value: number;
  min: number;
  onSave: (v: number) => void;
}) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    const n = Number(v);
    if (Number.isFinite(n) && n >= min && n !== value) onSave(n);
    else setV(String(value));
  };
  return (
    <label className="mn-field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </label>
  );
}

export function MentionsPanel() {
  const [data, setData] = useState<MentionsResponse | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [log, setLog] = useState<{ key: string; text: string } | null>(null);
  const [ignored, setIgnored] = useState("");
  const [extra, setExtra] = useState("");
  const [authors, setAuthors] = useState("");
  const [users, setUsers] = useState("");

  const load = useCallback(() => {
    getMentions()
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(errorText(e)));
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    if (data === null) return;
    setIgnored(data.config.ignoredChannels.join(", "));
    setExtra(data.config.extraInstructions);
    setAuthors(data.config.prApproveAuthors.join(", "));
    setUsers(data.config.ignoredUsers.join(", "));
    // Only on first load: later polls must not overwrite what is being typed.
  }, [data === null]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (patch: Partial<MentionsConfig>) => {
    try {
      await saveMentionsConfig(patch);
      load();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const runNow = async () => {
    setBusy(true);
    try {
      await runMentions();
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

  if (data === null) {
    return (
      <div>
        <h2>Menciones de Slack</h2>
        <div className="sub">{error !== "" ? `No se pudo leer el estado: ${error}` : "Cargando…"}</div>
      </div>
    );
  }

  const cfg = data.config;
  const lastRun = data.runs.find((r) => r.trigger !== "session");
  const lastAt = data.lastTickAt !== "" ? data.lastTickAt : lastRun?.at ?? "";
  const state = !data.configured
    ? "sin token de Slack"
    : data.paused
      ? "pausado"
      : !data.inHours
        ? "fuera de horario"
        : "automático";

  return (
    <div className="mentions">
      <h2>Menciones de Slack</h2>
      <div className="sub">
        Cada mención tuya en Slack lanza un análisis de Claude de solo lectura en{" "}
        <span className="mono">{cfg.cwd}</span> y el resultado entra a la Bandeja con la respuesta propuesta. Nada
        se manda solo.
      </div>

      <div className="mn-bar">
        <span className={`mn-state ${state === "automático" ? "on" : ""}`}>{state}</span>
        <span className="mn-meta">
          {lastAt !== "" ? `última corrida ${ago(lastAt)}` : "nunca corrió"}
          {lastRun !== undefined && lastRun.error !== "" ? " (con error)" : ""}
          {data.nextTickAt !== "" && !data.paused ? ` · próxima ${clock(data.nextTickAt)}` : ""}
          {` · ${data.running} analizando · ${data.queued} en cola · hoy $${data.spentToday.toFixed(2)} de $${cfg.maxDailyUsd}`}
        </span>
        <span style={{ flex: 1 }} />
        <button onClick={runNow} disabled={busy || data.ticking || !data.configured}>
          {busy || data.ticking ? "Corriendo…" : "Correr ahora"}
        </button>
        <button className={cfg.enabled ? "" : "primary"} onClick={() => save({ enabled: !cfg.enabled })}>
          {cfg.enabled ? "Pausar" : "Activar automático"}
        </button>
      </div>
      {error !== "" && <p className="ierr">{error}</p>}
      {!data.configured && (
        <p className="ierr">
          Falta el token de Slack del board. Necesita el scope <span className="mono">search:read</span> además de{" "}
          <span className="mono">chat:write</span>.
        </p>
      )}

      <div className="mn-grid">
        <NumberField label="Cada (seg)" value={cfg.intervalSec} min={15} onSave={(v) => save({ intervalSec: v })} />
        <NumberField label="Sesiones a la vez" value={cfg.maxConcurrent} min={1} onSave={(v) => save({ maxConcurrent: v })} />
        <NumberField label="Tope por sesión (USD)" value={cfg.maxBudgetUsd} min={0.1} onSave={(v) => save({ maxBudgetUsd: v })} />
        <NumberField label="Timeout por sesión (min)" value={cfg.sessionTimeoutMin} min={1} onSave={(v) => save({ sessionTimeoutMin: v })} />
        <NumberField label="Tope diario (USD)" value={cfg.maxDailyUsd} min={0} onSave={(v) => save({ maxDailyUsd: v })} />
        <NumberField label="Desde (hora)" value={cfg.fromHour} min={0} onSave={(v) => save({ fromHour: v })} />
        <NumberField label="Hasta (hora)" value={cfg.toHour} min={1} onSave={(v) => save({ toHour: v })} />
        <label className="mn-field check">
          <input type="checkbox" checked={cfg.weekdaysOnly} onChange={(e) => save({ weekdaysOnly: e.target.checked })} />
          <span>Solo días hábiles</span>
        </label>
      </div>
      <label className="mn-field wide">
        <span>Canales ignorados (nombre o id, separados por coma)</span>
        <input
          value={ignored}
          onChange={(e) => setIgnored(e.target.value)}
          onBlur={() =>
            save({
              ignoredChannels: ignored
                .split(",")
                .map((c) => c.trim())
                .filter(Boolean),
            })
          }
        />
      </label>
      <label className="mn-field wide">
        <span>Autores ignorados: apps que escriben como usuario (id o nombre de Slack, separados por coma)</span>
        <input
          value={users}
          onChange={(e) => setUsers(e.target.value)}
          onBlur={() =>
            save({
              ignoredUsers: users
                .split(",")
                .map((u) => u.trim())
                .filter(Boolean),
            })
          }
        />
      </label>
      <label className="mn-field wide">
        <span>Indicaciones extra para el análisis</span>
        <textarea rows={2} value={extra} onChange={(e) => setExtra(e.target.value)} onBlur={() => save({ extraInstructions: extra })} />
      </label>

      <h3>PRs que te pasan por DM</h3>
      <div className="sub">
        Cada PR de <span className="mono">{cfg.prRepoOwner}</span> que te mandan por privado se revisa con tu checklist. El
        botón <b>Aprobar en GitHub</b> aparece solo si el server confirma CI verde, sin conflictos, sin hallazgos P0/P1,
        el head que se revisó y un autor de la lista; lo vuelve a confirmar al apretarlo.
      </div>
      <label className="mn-field check">
        <input type="checkbox" checked={cfg.prReviewEnabled} onChange={(e) => save({ prReviewEnabled: e.target.checked })} />
        <span>Revisar los PRs que me pasan por DM</span>
      </label>
      <label className="mn-field wide">
        <span>Autores que pueden recibir el botón Aprobar (logins de GitHub, separados por coma)</span>
        <input
          value={authors}
          onChange={(e) => setAuthors(e.target.value)}
          onBlur={() =>
            save({
              prApproveAuthors: authors
                .split(",")
                .map((a) => a.trim())
                .filter(Boolean),
            })
          }
        />
      </label>

      <h3>Autopilot · tareas del sprint en Mirror</h3>
      <div className="sub">
        Cada tarea tuya sin iniciar del sprint activo se analiza para ver si el autopilot la puede resolver solo. En la
        Bandeja, <b>Mandar al autopilot</b> le pone el label Claude y la pasa a Seleccionado para desarrollo: es la única
        escritura en Mirror y es tu click.
      </div>
      <div className="mn-grid">
        <label className="mn-field check">
          <input
            type="checkbox"
            checked={cfg.issueReviewEnabled}
            onChange={(e) => save({ issueReviewEnabled: e.target.checked })}
          />
          <span>Analizar las tareas del sprint</span>
        </label>
        <NumberField label="Cada (min)" value={cfg.issueIntervalMin} min={5} onSave={(v) => save({ issueIntervalMin: v })} />
      </div>
      <div className="sub mono">{cfg.issueQuery}</div>

      <h3>Hilos</h3>
      {data.threads.length === 0 && <div className="sub">Todavía no hay menciones analizadas.</div>}
      <div className="rows">
        {data.threads.slice(0, 20).map((t) => (
          <div key={t.key}>
            <div className="r2 mn-row">
              <span className={`mn-dot ${t.status}`} title={THREAD_STATUS[t.status]} />
              <span className="mn-title" title={t.text}>
                {t.result?.title ?? t.text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, "@")}
              </span>
              <span className="n">
                {t.who} · {ago(new Date(Number(t.mentionTs) * 1000).toISOString())}
                {t.costUsd > 0 ? ` · $${t.costUsd.toFixed(2)}` : ""}
              </span>
              <button className="ghost" onClick={() => showLog(t.key)}>
                {log?.key === t.key ? "Ocultar log" : "Log"}
              </button>
              {(t.status === "done" || t.status === "failed") && (
                <button className="ghost" onClick={() => retryMention(t.key).then(load)}>
                  Reanalizar
                </button>
              )}
            </div>
            {t.error !== "" && <div className="mn-err">{t.error}</div>}
            {log?.key === t.key && <pre className="mn-log">{log.text}</pre>}
          </div>
        ))}
      </div>

      <h3>Corridas</h3>
      <div className="rows">
        {data.runs.length === 0 && <div className="r2">Sin corridas todavía.</div>}
        {data.runs.map((r, n) => {
          const id = `${r.at}-${n}`;
          const detail = r.skipped.length + r.queued.length + r.updated.length + r.launched.length > 0;
          return (
            <div key={id}>
              <button className="r2 mn-run" onClick={() => detail && setOpenRun(openRun === id ? null : id)}>
                <span className="mono">{clock(r.at)}</span>
                <span className={`mn-trig ${r.trigger}`}>{r.trigger === "manual" ? "manual" : r.trigger === "session" ? "sesión" : "auto"}</span>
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
    </div>
  );
}
