import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  disconnectCalendar,
  getCalendarStatus,
  saveCalendarConfig,
  startCalendarAuth,
  syncCalendarNow,
} from "./api";
import { ago } from "./format";
import type { CalendarStatus } from "./types";

export function CalendarPanel() {
  const [status, setStatus] = useState<CalendarStatus | null>(null);
  const [showConfig, setShowConfig] = useState(false);

  const [credentialsJson, setCredentialsJson] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [defaultProject, setDefaultProject] = useState("Reuniones");
  const [historyDays, setHistoryDays] = useState(180);

  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);
  const [authUrlFallback, setAuthUrlFallback] = useState("");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  const pollRef = useRef<number | null>(null);

  const hydrate = useCallback((s: CalendarStatus, syncFields = false) => {
    setStatus(s);
    if (syncFields) {
      setClientId(s.clientId);
      setDefaultProject(s.defaultProject || "Reuniones");
      setHistoryDays(s.historyDays || 180);
    }
  }, []);

  const refresh = useCallback(
    async (syncFields = false) => {
      try {
        const s = await getCalendarStatus();
        hydrate(s, syncFields);
        if (!s.connected && !s.configured) setShowConfig(true);
        return s;
      } catch {
        return null;
      }
    },
    [hydrate]
  );

  useEffect(() => {
    void refresh(true);
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
    };
  }, [refresh]);

  // Keep polling briefly while initial background sync or OAuth callback finishes.
  useEffect(() => {
    if (!status?.syncing) return;
    const id = window.setInterval(() => {
      void refresh(false);
    }, 2000);
    return () => window.clearInterval(id);
  }, [status?.syncing, refresh]);

  const stopAuthPoll = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const handleSave = async (e?: FormEvent) => {
    e?.preventDefault();
    setSaving(true);
    setError("");
    setFeedback("");
    try {
      const updated = await saveCalendarConfig({
        ...(credentialsJson.trim() !== "" ? { credentialsJson: credentialsJson.trim() } : { clientId: clientId.trim() }),
        ...(clientSecret.trim() !== "" ? { clientSecret: clientSecret.trim() } : {}),
        defaultProject: defaultProject.trim() || "Reuniones",
        historyDays: Number(historyDays) || 180,
      });
      hydrate(updated, true);
      setCredentialsJson("");
      setClientSecret("");
      setFeedback("Configuración guardada.");
      if (updated.connected) setShowConfig(false);
      return updated;
    } catch (err) {
      setError((err as Error).message);
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleConnect = async () => {
    setConnecting(true);
    setError("");
    setFeedback("");
    setAuthUrlFallback("");
    try {
      // Save pending unsaved form fields before launching OAuth.
      const hasDirty =
        credentialsJson.trim() !== "" ||
        clientSecret.trim() !== "" ||
        (status !== null &&
          (clientId.trim() !== status.clientId ||
            (defaultProject.trim() || "Reuniones") !== status.defaultProject ||
            Number(historyDays) !== status.historyDays));
      if (hasDirty) {
        const saved = await handleSave();
        if (!saved) {
          setConnecting(false);
          return;
        }
      }

      const { url } = await startCalendarAuth(true);
      setAuthUrlFallback(url);
      setFeedback("Abrimos Google en tu navegador. Autorizá el acceso de sólo lectura para completar la vinculación.");

      stopAuthPoll();
      let attempts = 0;
      pollRef.current = window.setInterval(async () => {
        attempts++;
        const next = await refresh(false);
        if (next?.connected) {
          stopAuthPoll();
          setConnecting(false);
          setAuthUrlFallback("");
          setShowConfig(false);
          setFeedback(`Conectado como ${next.accountEmail || "Google Calendar"}. Sincronizando últimos ${next.historyDays} días…`);
        } else if (attempts >= 90) {
          stopAuthPoll();
          setConnecting(false);
        }
      }, 2000);
    } catch (err) {
      setError((err as Error).message);
      setConnecting(false);
    }
  };

  const handleSync = async (full: boolean) => {
    setSyncing(true);
    setError("");
    setFeedback("");
    try {
      const updated = await syncCalendarNow(full);
      hydrate(updated, false);
      setFeedback(
        full
          ? `Histórico resincronizado: ${updated.eventCount} meets aceptadas.`
          : `Sincronizado: ${updated.eventCount} meets aceptadas.`
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSyncing(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    setError("");
    setFeedback("");
    stopAuthPoll();
    try {
      const updated = await disconnectCalendar();
      hydrate(updated, false);
      setFeedback("Cuenta de Google Calendar desconectada.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDisconnecting(false);
    }
  };

  const copyRedirectUri = async () => {
    if (!status?.redirectUri) return;
    try {
      await navigator.clipboard.writeText(status.redirectUri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 1800);
    } catch {
      /* ignore */
    }
  };

  if (status === null) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="set-card-head">
        <h3 className="gcal-title">
          <span>Google Calendar (Meets)</span>
          <span className={`gcal-badge${status.connected ? " ok" : ""}`}>
            {status.syncing ? "Sincronizando…" : status.connected ? "Conectado" : "Sin conectar"}
          </span>
        </h3>
        <p>
          Suma automáticamente al tracker de Tiempos las reuniones aceptadas con link de videollamada ya cursadas
          (excluye recordatorios, bloques sin invitados y eventos de todo el día). Acceso de sólo lectura.
        </p>
      </div>

      {status.connected && (
        <div className="rows" style={{ marginBottom: showConfig ? 12 : 0 }}>
          <div className="r2 gcal-row">
            <span>Cuenta</span>
            <span className="p">{status.accountEmail || "Google Workspace"}</span>
            <span className="n">
              <button
                type="button"
                className="mini-btn"
                onClick={handleDisconnect}
                disabled={disconnecting}
              >
                {disconnecting ? "…" : "Desconectar"}
              </button>
            </span>
          </div>
          <div className="r2 gcal-row">
            <span>Meets</span>
            <span className="p">
              {status.eventCount} en caché · {status.historyDays}d · proyecto «{status.defaultProject}»
            </span>
            <span className="n" style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
              <button
                type="button"
                className="mini-btn"
                onClick={() => handleSync(false)}
                disabled={syncing || status.syncing}
              >
                {syncing || status.syncing ? "…" : "Sincronizar"}
              </button>
              <button
                type="button"
                className="mini-btn"
                onClick={() => handleSync(true)}
                disabled={syncing || status.syncing}
                title={`Volver a traer los últimos ${status.historyDays} días completos`}
              >
                6 meses
              </button>
            </span>
          </div>
          <div className="r2 gcal-row">
            <span>Estado</span>
            <span className="p">
              {status.syncing
                ? "Sincronizando reuniones…"
                : status.lastSyncAt
                  ? `Último sync hace ${ago(status.lastSyncAt)} · auto cada ${status.autoSyncMinutes}m`
                  : "Pendiente de sincronización"}
            </span>
            <span className="n">
              <button type="button" className="mini-btn" onClick={() => setShowConfig((v) => !v)}>
                {showConfig ? "Ocultar" : "Configurar"}
              </button>
            </span>
          </div>
        </div>
      )}

      {(!status.connected || showConfig) && (
        <form className="gcal-form" onSubmit={handleSave}>
          <div className="gcal-field">
            <label htmlFor="gcal-json">Pegar credentials.json de Google Cloud (opcional)</label>
            <textarea
              id="gcal-json"
              rows={2}
              value={credentialsJson}
              onChange={(e) => setCredentialsJson(e.target.value)}
              placeholder='Pegá acá el JSON descargado de OAuth Client (Desktop app o Web) para completar Client ID y Secret automáticamente…'
            />
          </div>

          <div className="gcal-grid">
            <div className="gcal-field">
              <label htmlFor="gcal-cid">Client ID</label>
              <input
                id="gcal-cid"
                type="text"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="123456789-xxxx.apps.googleusercontent.com"
                autoComplete="off"
              />
            </div>
            <div className="gcal-field">
              <label htmlFor="gcal-csec">Client Secret</label>
              <input
                id="gcal-csec"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={status.hasClientSecret ? "•••••••• (guardado — dejar vacío para conservar)" : "GOCSPX-…"}
                autoComplete="off"
              />
            </div>
          </div>

          <div className="gcal-grid">
            <div className="gcal-field">
              <label htmlFor="gcal-proj">Proyecto por defecto</label>
              <input
                id="gcal-proj"
                type="text"
                value={defaultProject}
                onChange={(e) => setDefaultProject(e.target.value)}
                placeholder="Reuniones"
              />
            </div>
            <div className="gcal-field">
              <label htmlFor="gcal-days">Histórico (días)</label>
              <input
                id="gcal-days"
                type="number"
                min={7}
                max={365}
                value={historyDays}
                onChange={(e) => setHistoryDays(Number(e.target.value))}
              />
            </div>
          </div>

          <div className="gcal-actions">
            <button type="submit" className="mini-btn" disabled={saving}>
              {saving ? "Guardando…" : "Guardar config"}
            </button>
            {!status.connected && (
              <button
                type="button"
                className="mini-btn primary"
                onClick={handleConnect}
                disabled={connecting || (clientId.trim() === "" && credentialsJson.trim() === "")}
              >
                {connecting ? "Esperando autorización…" : "Conectar con Google"}
              </button>
            )}
            {status.connected && (
              <button
                type="button"
                className="mini-btn"
                onClick={handleConnect}
                disabled={connecting}
              >
                {connecting ? "Esperando…" : "Reconectar cuenta"}
              </button>
            )}
          </div>

          <div className="note" style={{ marginTop: 10 }}>
            <span style={{ flex: 1 }}>
              Redirect URI: <span className="mono">{status.redirectUri}</span> (en Workspace elegí app OAuth{" "}
              <strong>Internal</strong> + tipo <strong>Desktop app</strong> o agregá esta URI en Web app, con{" "}
              <span className="mono">Google Calendar API</span> habilitada).
            </span>
            <button type="button" className="mini-btn" onClick={copyRedirectUri}>
              {copiedUri ? "Copiado" : "Copiar URI"}
            </button>
          </div>
        </form>
      )}

      {authUrlFallback && (
        <div className="note" style={{ marginTop: 8 }}>
          <span style={{ flex: 1 }}>¿No se abrió el navegador? Abrí el link manualmente:</span>
          <a href={authUrlFallback} target="_blank" rel="noreferrer" className="mini-btn">
            Abrir Google OAuth
          </a>
        </div>
      )}

      {feedback && <div className="gcal-msg ok">{feedback}</div>}
      {(error || status.error) && <div className="gcal-msg err">{error || status.error}</div>}
    </div>
  );
}
