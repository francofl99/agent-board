import { useEffect, useState } from "react";
import {
  addRemoteHost,
  deleteRemoteHost,
  getRemotes,
  suspendRemoteHost,
  testRemoteHost,
  updateRemoteHost,
} from "./api";
import type { RemoteHostItem, RemoteHostStatus } from "./types";

interface Props {
  fleetRemotes?: RemoteHostStatus[];
}

interface FormState {
  id: string; // empty = creating new
  name: string;
  url: string;
  token: string;
  sshHost: string;
  enabled: boolean;
}

const EMPTY_FORM: FormState = {
  id: "",
  name: "",
  url: "",
  token: "",
  sshHost: "",
  enabled: true,
};

export function RemotesPanel({ fleetRemotes }: Props) {
  const [remotes, setRemotes] = useState<RemoteHostItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState("");
  const [rowTest, setRowTest] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [rowBusy, setRowBusy] = useState<string>("");
  const [suspendPrompt, setSuspendPrompt] = useState<RemoteHostItem | null>(null);

  const load = () => {
    getRemotes()
      .then((d) => {
        setRemotes(d.remotes);
        setLoading(false);
      })
      .catch((e) => {
        setError((e as Error).message);
        setLoading(false);
      });
  };

  useEffect(() => {
    load();
  }, []);

  const liveById = new Map((fleetRemotes ?? []).map((r) => [r.id, r]));

  const openNew = () => {
    setForm(EMPTY_FORM);
    setTestMsg(null);
    setError("");
    setShowForm(true);
  };

  const openEdit = (r: RemoteHostItem) => {
    setForm({
      id: r.id,
      name: r.name,
      url: r.url,
      token: r.hasToken ? "••••••••" : "",
      sshHost: r.sshHost,
      enabled: r.enabled,
    });
    setTestMsg(null);
    setError("");
    setShowForm(true);
  };

  const handleTestForm = async () => {
    if (!form.url.trim()) {
      setTestMsg({ ok: false, text: "Ingresá una URL primero." });
      return;
    }
    setTesting(true);
    setTestMsg(null);
    try {
      const res = await testRemoteHost({
        ...(form.id ? { id: form.id } : {}),
        url: form.url.trim(),
        token: form.token.trim(),
      });
      if (res.ok) {
        const who = [res.hostname, res.platform].filter(Boolean).join(" · ");
        setTestMsg({
          ok: true,
          text: `Conectado${who ? ` (${who})` : ""} · ${res.sessionCount ?? 0} sesiones detectadas`,
        });
        if (!form.name.trim() && res.hostname) {
          setForm((cur) => ({ ...cur, name: res.hostname! }));
        }
      } else {
        setTestMsg({ ok: false, text: res.error || "No se pudo conectar" });
      }
    } catch (e) {
      setTestMsg({ ok: false, text: (e as Error).message });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setError("");
    setSaving(true);
    try {
      if (form.id) {
        const res = await updateRemoteHost(form.id, {
          name: form.name.trim(),
          url: form.url.trim(),
          token: form.token.trim(),
          sshHost: form.sshHost.trim(),
          enabled: form.enabled,
        });
        setRemotes(res.remotes);
      } else {
        const res = await addRemoteHost({
          name: form.name.trim(),
          url: form.url.trim(),
          token: form.token.trim(),
          sshHost: form.sshHost.trim(),
          enabled: form.enabled,
        });
        setRemotes(res.remotes);
      }
      setShowForm(false);
      setForm(EMPTY_FORM);
      setTestMsg(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (r: RemoteHostItem) => {
    setRowBusy(r.id);
    try {
      const res = await updateRemoteHost(r.id, { enabled: !r.enabled });
      setRemotes(res.remotes);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRowBusy("");
    }
  };

  const handleRowTest = async (r: RemoteHostItem) => {
    setRowBusy(r.id);
    try {
      const res = await testRemoteHost({ id: r.id, url: r.url, token: "••••••••" });
      setRowTest((prev) => ({
        ...prev,
        [r.id]: res.ok
          ? { ok: true, text: `OK · ${res.sessionCount ?? 0} sesiones` }
          : { ok: false, text: res.error || "Sin conexión" },
      }));
    } catch (e) {
      setRowTest((prev) => ({
        ...prev,
        [r.id]: { ok: false, text: (e as Error).message },
      }));
    } finally {
      setRowBusy("");
    }
  };

  const handleDelete = async (r: RemoteHostItem) => {
    if (!window.confirm(`¿Quitar el servidor remoto "${r.name}"?`)) return;
    setRowBusy(r.id);
    try {
      const res = await deleteRemoteHost(r.id);
      setRemotes(res.remotes);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRowBusy("");
    }
  };

  const executeSuspend = async (r: RemoteHostItem) => {
    setSuspendPrompt(null);
    setRowBusy(r.id);
    setError("");
    try {
      const res = await suspendRemoteHost(r.id);
      setRowTest((prev) => ({
        ...prev,
        [r.id]: {
          ok: true,
          text: res.alreadyScheduled ? "Suspensión ya programada" : "Suspensión programada",
        },
      }));
    } catch (e) {
      setRowTest((prev) => ({
        ...prev,
        [r.id]: { ok: false, text: (e as Error).message },
      }));
    } finally {
      setRowBusy("");
    }
  };

  const handleSuspendClick = (r: RemoteHostItem) => {
    const active = r.activeProcesses;
    const hasActive = Boolean(active && (active.enabled.length > 0 || active.running.length > 0));
    if (hasActive) {
      setSuspendPrompt(r);
      return;
    }
    if (!window.confirm(`¿Suspender el servidor "${r.name}"?`)) return;
    void executeSuspend(r);
  };

  const onlineCount = remotes.filter((r) => (liveById.get(r.id) ?? r.status).online).length;

  return (
    <div className="set-section">
      <div className="set-head">
        <div className="set-head-row">
          <h2>Servidores remotos (Tailscale)</h2>
          {remotes.length > 0 && (
            <span className={`mn-pill ${onlineCount > 0 ? "on" : "off"}`}>
              <i />
              {onlineCount}/{remotes.filter((r) => r.enabled).length} online
            </span>
          )}
        </div>
        <p className="sub">
          Conectá otras máquinas o servidores Linux por Tailscale para unificar sus sesiones,
          timeline, tmux, Tiempos y Dispatch remoto en un solo Agent Board.
        </p>
      </div>

      {error && <div className="rm-err">{error}</div>}

      {suspendPrompt && (
        <div className="mn-banner warn">
          <div className="mn-banner-text">
            <strong>Atención antes de suspender {suspendPrompt.name}:</strong>{" "}
            {(() => {
              const ap = suspendPrompt.activeProcesses;
              const parts: string[] = [];
              if (ap && ap.running.length > 0) {
                parts.push(`corriendo ahora: ${ap.running.map((x) => x.name).join(", ")}`);
              }
              if (ap && ap.enabled.length > 0) {
                parts.push(`procesos activos: ${ap.enabled.map((x) => x.name).join(", ")}`);
              }
              return parts.join(" · ");
            })()}
            . Si lo suspendés, dejarán de ejecutarse hasta que vuelva a encenderse.
          </div>
          <div className="mn-savebar-acts">
            <button type="button" className="mini-btn" onClick={() => setSuspendPrompt(null)}>
              Cancelar
            </button>
            <button
              type="button"
              className="mini-btn danger"
              onClick={() => void executeSuspend(suspendPrompt)}
            >
              Suspender igual
            </button>
          </div>
        </div>
      )}

      <section className="set-card">
        <div className="set-card-head rm-card-head">
          <div>
            <h3>Servidores configurados</h3>
            <p>Cada nodo corre Agent Board en modo remoto y se autentica con su Bearer token.</p>
          </div>
          {!showForm && (
            <button type="button" className="mini-btn primary" onClick={openNew}>
              + Agregar servidor
            </button>
          )}
        </div>

        {loading ? (
          <div className="note">Cargando servidores…</div>
        ) : remotes.length === 0 && !showForm ? (
          <div className="rm-empty">
            <span>Todavía no hay servidores remotos configurados.</span>
            <button type="button" className="mini-btn primary" onClick={openNew}>
              Agregar primer servidor
            </button>
          </div>
        ) : (
          <div className="rm-list">
            {remotes.map((r) => {
              const st = liveById.get(r.id) ?? r.status;
              const feedback = rowTest[r.id];
              return (
                <div key={r.id} className={`rm-row${r.enabled ? "" : " disabled"}`}>
                  <div className="rm-main">
                    <div className="rm-top">
                      <i
                        className={`rm-dot ${!r.enabled ? "muted" : st.online ? "ok" : "err"}`}
                        title={!r.enabled ? "Deshabilitado" : st.online ? "Online" : "Offline"}
                      />
                      <b className="rm-name">{r.name}</b>
                      <span className="rm-id mono">{r.id}</span>
                      {r.enabled && st.online && (
                        <span className="rm-badge ok mono">{st.sessionCount} sesiones</span>
                      )}
                      {r.activeProcesses && r.activeProcesses.assigned.length > 0 && (
                        <span
                          className={`rm-badge mono${r.activeProcesses.enabled.length > 0 ? " ok" : ""}`}
                          title={
                            r.activeProcesses.enabled.length > 0
                              ? `Activos: ${r.activeProcesses.enabled.map((p) => p.name).join(", ")}`
                              : "Procesos asignados en pausa"
                          }
                        >
                          Procesos: {r.activeProcesses.assigned.map((p) => p.name).join(", ")}
                        </span>
                      )}
                      {r.enabled && !st.online && st.error && (
                        <span className="rm-badge err" title={st.error}>
                          offline
                        </span>
                      )}
                      {!r.enabled && <span className="rm-badge muted">pausado</span>}
                    </div>
                    <div className="rm-meta mono">
                      <span>{r.url}</span>
                      {r.sshHost && <span>· SSH: {r.sshHost}</span>}
                    </div>
                    {r.enabled && !st.online && st.error && (
                      <div className="rm-sub-err">{st.error}</div>
                    )}
                    {feedback && (
                      <div className={`rm-test-fb ${feedback.ok ? "ok" : "err"}`}>{feedback.text}</div>
                    )}
                  </div>
                  <div className="rm-acts">
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={rowBusy === r.id}
                      onClick={() => handleRowTest(r)}
                    >
                      Probar
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={rowBusy === r.id}
                      onClick={() => openEdit(r)}
                    >
                      Editar
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={rowBusy === r.id}
                      onClick={() => handleToggle(r)}
                    >
                      {r.enabled ? "Pausar" : "Activar"}
                    </button>
                    {r.enabled && st.online && (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={rowBusy === r.id}
                        onClick={() => handleSuspendClick(r)}
                        title="Suspender servidor remoto"
                      >
                        Suspender
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini-btn danger"
                      disabled={rowBusy === r.id}
                      onClick={() => handleDelete(r)}
                    >
                      Quitar
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {showForm && (
          <form className="rm-form" onSubmit={handleSubmit}>
            <div className="rm-form-title">
              {form.id ? `Editar "${form.name}"` : "Nuevo servidor remoto"}
            </div>
            <div className="rm-grid">
              <label className="rm-field">
                <span>Nombre visible</span>
                <input
                  type="text"
                  placeholder="Ej: pop-os"
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  required
                />
              </label>
              <label className="rm-field">
                <span>SSH host (opcional, para abrir terminal/tmux)</span>
                <input
                  type="text"
                  className="mono"
                  placeholder="Ej: franco-noxi@pop-os"
                  value={form.sshHost}
                  onChange={(e) => setForm((f) => ({ ...f, sshHost: e.target.value }))}
                />
              </label>
              <label className="rm-field full">
                <span>URL del nodo en Tailscale</span>
                <input
                  type="url"
                  className="mono"
                  placeholder="https://pop-os.tailxxxx.ts.net:8443"
                  value={form.url}
                  onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
                  required
                />
              </label>
              <label className="rm-field full">
                <span>Bearer token del servidor remoto</span>
                <input
                  type="password"
                  className="mono"
                  placeholder="Token impreso al iniciar `npm run start:node`"
                  value={form.token}
                  onChange={(e) => setForm((f) => ({ ...f, token: e.target.value }))}
                  autoComplete="off"
                />
              </label>
            </div>

            {testMsg && (
              <div className={`rm-test-fb ${testMsg.ok ? "ok" : "err"}`}>{testMsg.text}</div>
            )}

            <div className="rm-form-acts">
              <button
                type="button"
                className="mini-btn"
                disabled={testing || saving}
                onClick={handleTestForm}
              >
                {testing ? "Probando…" : "Probar conexión"}
              </button>
              <span className="grow" />
              <button
                type="button"
                className="mini-btn"
                disabled={saving}
                onClick={() => {
                  setShowForm(false);
                  setTestMsg(null);
                  setError("");
                }}
              >
                Cancelar
              </button>
              <button type="submit" className="mini-btn primary" disabled={saving}>
                {saving ? "Guardando…" : form.id ? "Guardar cambios" : "Agregar servidor"}
              </button>
            </div>
          </form>
        )}
      </section>

      <section className="set-card">
        <div className="set-card-head">
          <h3>Cómo levantar un nodo remoto</h3>
          <p>En el servidor Linux/Mac conectado a tu tailnet:</p>
        </div>
        <pre className="rm-code mono">{`# 1. Instalar dependencias del server y levantarlo en modo nodo
npm --prefix server install
npm run start:node

# 2. Exponerlo por Tailscale HTTPS (una sola vez)
tailscale serve --bg --https=8443 http://127.0.0.1:4319

# Opcional (Linux systemd user service):
./scripts/install-node-service.sh`}</pre>
        <div className="note">
          <span style={{ flex: 1 }}>
            Al arrancar, el nodo imprime su URL de Tailscale y su Bearer token para pegar acá arriba.
          </span>
        </div>
      </section>
    </div>
  );
}
