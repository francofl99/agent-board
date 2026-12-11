import { type FormEvent, type KeyboardEvent, useEffect, useState } from "react";
import { combineDateAndTime, formatClockMs, formatDurationMs, localYmd } from "./format";
import type { EntryOverridePatch, ManualEntryInput, SessionOverridePatch, TimeEntry, TimeSessionSummary } from "./types";

interface TagInputProps {
  tags: string[];
  knownTags: string[];
  onChange: (tags: string[]) => void;
}

function TagInput({ tags, knownTags, onChange }: TagInputProps) {
  const [draft, setDraft] = useState("");

  const add = (raw: string) => {
    const clean = raw.trim();
    if (clean === "") return;
    if (!tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      onChange([...tags, clean]);
    }
    setDraft("");
  };

  const remove = (tag: string) => onChange(tags.filter((t) => t !== tag));

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      add(draft);
    } else if (e.key === "Backspace" && draft === "" && tags.length > 0) {
      onChange(tags.slice(0, -1));
    }
  };

  const suggestions = knownTags.filter((k) => !tags.some((t) => t.toLowerCase() === k.toLowerCase())).slice(0, 8);

  return (
    <div className="tm-tags-edit">
      <div className="tm-tags-box">
        {tags.map((t) => (
          <span key={t} className="tm-tag">
            #{t}
            <button type="button" onClick={() => remove(t)} aria-label={`Quitar ${t}`}>
              ×
            </button>
          </span>
        ))}
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={() => add(draft)}
          placeholder={tags.length === 0 ? "Ej: billable, PICAL-123, bugfix…" : "Agregar tag…"}
        />
      </div>
      {suggestions.length > 0 && (
        <div className="tm-tag-sugs">
          {suggestions.map((s) => (
            <button key={s} type="button" onClick={() => add(s)}>
              +{s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface EntryEditorModalProps {
  mode: "create" | "edit";
  entry?: TimeEntry;
  defaultDate?: string;
  projects: string[];
  knownTags: string[];
  onClose: () => void;
  onCreateManual: (input: ManualEntryInput) => Promise<void>;
  onUpdateManual: (id: string, input: ManualEntryInput) => Promise<void>;
  onDeleteManual: (id: string) => Promise<void>;
  onSaveOverride: (entryId: string, patch: EntryOverridePatch) => Promise<void>;
}

export function EntryEditorModal({
  mode,
  entry,
  defaultDate,
  projects,
  knownTags,
  onClose,
  onCreateManual,
  onUpdateManual,
  onDeleteManual,
  onSaveOverride,
}: EntryEditorModalProps) {
  const isManual = mode === "create" || entry?.kind === "manual";
  const now = new Date();
  const initialEndMs = entry ? entry.endMs : now.getTime();
  const initialStartMs = entry ? entry.startMs : initialEndMs - 30 * 60_000;

  const [title, setTitle] = useState(entry?.title ?? "");
  const [project, setProject] = useState(entry?.project ?? projects[0] ?? "");
  const [date, setDate] = useState(entry ? localYmd(new Date(entry.startMs)) : defaultDate || localYmd(now));
  const [startTime, setStartTime] = useState(formatClockMs(initialStartMs));
  const [endTime, setEndTime] = useState(formatClockMs(initialEndMs));
  const [tags, setTags] = useState<string[]>(entry?.tags ?? []);
  const [notes, setNotes] = useState(entry?.notes ?? "");
  const [hidden, setHidden] = useState(entry?.hidden ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const startMs = combineDateAndTime(date, startTime);
  let endMs = combineDateAndTime(date, endTime);
  if (endMs <= startMs && endTime !== startTime) {
    // Allow crossing midnight when user types e.g. 23:30 -> 00:15
    endMs += 86_400_000;
  }
  const durationMs = Math.max(0, endMs - startMs);

  const setDurationMinutes = (mins: number) => {
    const nextEnd = startMs + mins * 60_000;
    setEndTime(formatClockMs(nextEnd));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (title.trim() === "") {
      setError("Escribí una descripción para la entrada.");
      return;
    }
    if (endMs <= startMs) {
      setError("La hora de fin tiene que ser posterior al inicio.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      if (mode === "create") {
        await onCreateManual({
          title: title.trim(),
          project: project.trim() || "General",
          tags,
          notes: notes.trim(),
          startMs,
          endMs,
        });
      } else if (entry && entry.kind === "manual") {
        await onUpdateManual(entry.id, {
          title: title.trim(),
          project: project.trim() || "General",
          tags,
          notes: notes.trim(),
          startMs,
          endMs,
        });
      } else if (entry) {
        await onSaveOverride(entry.id, {
          title: title.trim() === entry.originalTitle ? null : title.trim(),
          project: project.trim() === entry.originalProject ? null : project.trim(),
          tags,
          notes: notes.trim() === "" ? null : notes.trim(),
          startMs: startMs === entry.originalStartMs ? null : startMs,
          endMs: endMs === entry.originalEndMs ? null : endMs,
          hidden,
        });
      }
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const resetOriginal = async () => {
    if (!entry) return;
    setSaving(true);
    setError("");
    try {
      await onSaveOverride(entry.id, { reset: true });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const removeManual = async () => {
    if (!entry) return;
    setSaving(true);
    setError("");
    try {
      await onDeleteManual(entry.id);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="tm-modal-backdrop" onMouseDown={onClose}>
      <form className="tm-modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="tm-modal-head">
          <div>
            <h3>{mode === "create" ? "Nueva entrada manual" : isManual ? "Editar entrada manual" : "Editar bloque de sesión"}</h3>
            {entry && entry.kind === "auto" && (
              <span className="tm-modal-sub mono">
                Original: {formatClockMs(entry.originalStartMs)} – {formatClockMs(entry.originalEndMs)} (
                {formatDurationMs(entry.originalEndMs - entry.originalStartMs)})
              </span>
            )}
          </div>
          <button type="button" className="tm-x" onClick={onClose} aria-label="Cerrar">
            ×
          </button>
        </div>

        <div className="tm-modal-body">
          <label className="tm-field">
            <span>Descripción / tarea</span>
            <input
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Ej: Reunión de arquitectura, code review, refactor…"
            />
          </label>

          <label className="tm-field">
            <span>Proyecto</span>
            <input
              list="tm-projects-list"
              value={project}
              onChange={(e) => setProject(e.target.value)}
              placeholder="Nombre del proyecto"
            />
            <datalist id="tm-projects-list">
              {projects.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </label>

          <div className="tm-time-grid">
            <label className="tm-field">
              <span>Fecha</span>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </label>
            <label className="tm-field">
              <span>Inicio</span>
              <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
            </label>
            <label className="tm-field">
              <span>Fin</span>
              <input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
            </label>
            <div className="tm-dur-preview">
              <span>Duración</span>
              <b className="mono">{formatDurationMs(durationMs)}</b>
            </div>
          </div>

          <div className="tm-quick-durs">
            <span>Duración rápida:</span>
            {[15, 30, 45, 60, 90, 120].map((m) => (
              <button key={m} type="button" onClick={() => setDurationMinutes(m)}>
                {m < 60 ? `${m}m` : `${m / 60}h`}
              </button>
            ))}
          </div>

          <div className="tm-field">
            <span>Tags</span>
            <TagInput tags={tags} knownTags={knownTags} onChange={setTags} />
          </div>

          <label className="tm-field">
            <span>Notas</span>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Detalle opcional para el reporte…"
            />
          </label>

          {!isManual && (
            <label className="tm-check">
              <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
              <span>Ocultar este bloque del reporte</span>
            </label>
          )}

          {error !== "" && <div className="tm-err">{error}</div>}
        </div>

        <div className="tm-modal-foot">
          {mode === "edit" && isManual && (
            <button type="button" className="danger" disabled={saving} onClick={removeManual}>
              Eliminar
            </button>
          )}
          {mode === "edit" && !isManual && entry?.edited && (
            <button type="button" className="ghost" disabled={saving} onClick={resetOriginal}>
              Restaurar original
            </button>
          )}
          <span className="grow" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Guardando…" : "Guardar"}
          </button>
        </div>
      </form>
    </div>
  );
}

interface SessionEditorModalProps {
  session: TimeSessionSummary;
  projects: string[];
  knownTags: string[];
  onClose: () => void;
  onSave: (sessionId: string, patch: SessionOverridePatch) => Promise<void>;
}

export function SessionEditorModal({ session, projects, knownTags, onClose, onSave }: SessionEditorModalProps) {
  const [title, setTitle] = useState(session.title);
  const [project, setProject] = useState(session.project);
  const [tags, setTags] = useState<string[]>(session.tags);
  const [notes, setNotes] = useState(session.notes);
  const [hidden, setHidden] = useState(session.hidden);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      await onSave(session.sessionId, {
        title: title.trim() === session.originalTitle ? null : title.trim(),
        project: project.trim() === session.originalProject ? null : project.trim(),
        tags,
        notes: notes.trim() === "" ? null : notes.trim(),
        hidden,
      });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const resetOriginal = async () => {
    setSaving(true);
    setError("");
    try {
      await onSave(session.sessionId, { reset: true });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="tm-modal-backdrop" onMouseDown={onClose}>
      <form className="tm-modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="tm-modal-head">
          <div>
            <h3>Editar sesión</h3>
            <span className="tm-modal-sub mono">
              Aplica a los {session.blockCount} bloques · {formatDurationMs(session.totalMs)}
            </span>
          </div>
          <button type="button" className="tm-x" onClick={onClose} aria-label="Cerrar">
            ×
          </button>
        </div>

        <div className="tm-modal-body">
          <label className="tm-field">
            <span>Nombre en reportes</span>
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
            {session.title !== session.originalTitle && (
              <small className="tm-orig mono">Original: {session.originalTitle}</small>
            )}
          </label>

          <label className="tm-field">
            <span>Proyecto</span>
            <input list="tm-sess-projects" value={project} onChange={(e) => setProject(e.target.value)} />
            <datalist id="tm-sess-projects">
              {projects.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </label>

          <div className="tm-field">
            <span>Tags de la sesión</span>
            <TagInput tags={tags} knownTags={knownTags} onChange={setTags} />
          </div>

          <label className="tm-field">
            <span>Notas</span>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Contexto o ticket asociado…"
            />
          </label>

          <label className="tm-check">
            <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} />
            <span>Ocultar toda esta sesión de los reportes de tiempo</span>
          </label>

          {error !== "" && <div className="tm-err">{error}</div>}
        </div>

        <div className="tm-modal-foot">
          {session.edited && (
            <button type="button" className="ghost" disabled={saving} onClick={resetOriginal}>
              Restaurar original
            </button>
          )}
          <span className="grow" />
          <button type="button" className="ghost" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Guardando…" : "Guardar"}
          </button>
        </div>
      </form>
    </div>
  );
}
