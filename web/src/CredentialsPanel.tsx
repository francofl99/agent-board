import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  copyCredential,
  getCredentials,
  saveHostCredential,
  startGmailAuth,
  testHostCredential,
} from "./api";
import type {
  CredentialKey,
  CredentialMeta,
  CredentialStatus,
  HubCredentialsHost,
  HubCredentialsOverview,
} from "./types";

const NO_AUTOFILL = {
  autoComplete: "new-password",
  spellCheck: false,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
} as const;

export function CredentialsPanel() {
  const [data, setData] = useState<HubCredentialsOverview | null>(null);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [editing, setEditing] = useState<{ hostId: string; key: CredentialKey } | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; detail: string }>>({});

  const fbTimerRef = useRef<number | null>(null);
  const flash = useCallback((msg: string) => {
    setFeedback(msg);
    if (fbTimerRef.current !== null) window.clearTimeout(fbTimerRef.current);
    fbTimerRef.current = window.setTimeout(() => setFeedback(""), 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (fbTimerRef.current !== null) window.clearTimeout(fbTimerRef.current);
    };
  }, []);

  const load = useCallback(() => {
    getCredentials()
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const startEdit = (hostId: string, key: CredentialKey) => {
    setEditing({ hostId, key });
    setDraftValue("");
    setError("");
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing || busyKey) return;
    const val = draftValue.trim();
    if (val === "") {
      setError("Pegá un valor antes de guardar (o usá «Quitar» para borrar el guardado).");
      return;
    }
    const id = `save:${editing.hostId}:${editing.key}`;
    setBusyKey(id);
    setError("");
    try {
      await saveHostCredential(editing.hostId, editing.key, val);
      setEditing(null);
      setDraftValue("");
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[`${editing.hostId}:${editing.key}`];
        return next;
      });
      flash("Credencial guardada (efecto inmediato, sin reiniciar)");
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey("");
    }
  };

  const handleClear = async (host: HubCredentialsHost, key: CredentialKey) => {
    if (busyKey) return;
    if (!window.confirm(`¿Borrar el valor guardado de ${key} en ${host.name}?`)) return;
    setBusyKey(`clear:${host.id}:${key}`);
    setError("");
    try {
      await saveHostCredential(host.id, key, "");
      setTestResults((prev) => {
        const next = { ...prev };
        delete next[`${host.id}:${key}`];
        return next;
      });
      flash(`Credencial quitada en ${host.name}`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey("");
    }
  };

  const handleTest = async (host: HubCredentialsHost, key: CredentialKey) => {
    if (busyKey) return;
    const cell = `${host.id}:${key}`;
    setBusyKey(`test:${cell}`);
    setError("");
    try {
      const res = await testHostCredential(host.id, key);
      setTestResults((prev) => ({ ...prev, [cell]: res }));
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [cell]: { ok: false, detail: (err as Error).message } }));
    } finally {
      setBusyKey("");
    }
  };

  const handleCopy = async (
    meta: CredentialMeta,
    fromHost: HubCredentialsHost,
    toHosts: HubCredentialsHost[]
  ) => {
    if (busyKey || toHosts.length === 0) return;
    setBusyKey(`copy:${meta.key}:${toHosts.map((h) => h.id).join(",")}`);
    setError("");
    try {
      const res = await copyCredential(
        meta.key,
        fromHost.id,
        toHosts.map((h) => h.id)
      );
      setData(res.overview);
      setTestResults((prev) => {
        const next = { ...prev };
        for (const h of toHosts) delete next[`${h.id}:${meta.key}`];
        return next;
      });
      if (res.failed.length > 0) {
        setError(res.failed.map((f) => `${f.hostId}: ${f.error}`).join(" · "));
      }
      if (res.copied.length > 0) {
        const names = toHosts
          .filter((h) => res.copied.includes(h.id))
          .map((h) => h.name)
          .join(", ");
        flash(`${meta.provider} copiada de ${fromHost.name} → ${names}`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey("");
    }
  };

  const handleConnectGmail = async () => {
    if (busyKey) return;
    setBusyKey("oauth:gmail");
    setError("");
    try {
      const res = await startGmailAuth(true);
      flash("Abrí el navegador para autorizar Gmail (solo lectura) y volvé acá.");
      void res;
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyKey("");
    }
  };

  if (data === null) {
    return (
      <div className="set-section">
        <div className="set-head">
          <h2>Credenciales por servidor</h2>
          <p className="sub">{error !== "" ? `No se pudo leer el estado: ${error}` : "Cargando credenciales…"}</p>
        </div>
      </div>
    );
  }

  const credOf = (host: HubCredentialsHost, key: CredentialKey): CredentialStatus | undefined =>
    host.credentials.find((c) => c.key === key);

  const localHost = data.hosts.find((h) => h.isLocal);

  return (
    <div className="set-section">
      <div className="set-head">
        <div className="set-head-row">
          <h2>Credenciales por servidor</h2>
          {feedback !== "" && <span className="mn-saved-pill">{feedback}</span>}
        </div>
        <p className="sub">
          Administrá tokens de cada servidor sin editar <span className="mono">.env</span> ni reiniciar. Al copiar
          entre servidores, el secreto viaja directo por Tailscale HTTPS sin pasar por el navegador.
        </p>
      </div>

      {error !== "" && <div className="mn-banner err">{error}</div>}

      {data.catalog.map((meta) => {
        const copyableHosts = data.hosts.filter((h) => h.online && credOf(h, meta.key)?.copyable);
        const primarySource =
          (localHost && credOf(localHost, meta.key)?.copyable ? localHost : copyableHosts[0]) ?? null;
        const primaryFp = primarySource ? credOf(primarySource, meta.key)?.fingerprint ?? "" : "";
        const outOfSyncTargets =
          primarySource !== null
            ? data.hosts.filter(
                (h) =>
                  h.online &&
                  h.id !== primarySource.id &&
                  (credOf(h, meta.key)?.fingerprint ?? "") !== primaryFp
              )
            : [];

        return (
          <section key={meta.key} className="set-card">
            <div className="set-card-head rm-card-head">
              <div>
                <h3 className="set-inline-head">
                  {meta.label}
                  <span className="mn-chip mono">{meta.key}</span>
                  {meta.optional && <span className="optional">Opcional</span>}
                </h3>
                <p>{meta.description}</p>
              </div>
              {primarySource && outOfSyncTargets.length > 1 && (
                <button
                  type="button"
                  className="mini-btn"
                  disabled={Boolean(busyKey)}
                  onClick={() => void handleCopy(meta, primarySource, outOfSyncTargets)}
                >
                  Replicar de {primarySource.name} a todos
                </button>
              )}
            </div>

            <div className="cred-list">
              {data.hosts.map((host) => {
                const st = credOf(host, meta.key);
                const cell = `${host.id}:${meta.key}`;
                const isEditing = editing?.hostId === host.id && editing?.key === meta.key;
                const testFb = testResults[cell];

                // Find another online host that has a copyable credential with a different fingerprint.
                const copySource =
                  host.online
                    ? copyableHosts.find(
                        (src) =>
                          src.id !== host.id &&
                          (credOf(src, meta.key)?.fingerprint ?? "") !== (st?.fingerprint ?? "")
                      ) ?? null
                    : null;

                // Show match badge when this host shares the exact same credential hash as Mac (local).
                const localFp = localHost ? credOf(localHost, meta.key)?.fingerprint ?? "" : "";
                const matchesLocal =
                  !host.isLocal &&
                  host.online &&
                  localFp !== "" &&
                  st?.fingerprint !== "" &&
                  st?.fingerprint === localFp;
                const differsLocal =
                  !host.isLocal &&
                  host.online &&
                  localFp !== "" &&
                  st?.fingerprint !== "" &&
                  st?.fingerprint !== localFp;

                return (
                  <div key={host.id} className={`cred-row${host.online ? "" : " offline"}`}>
                    <div className="cred-row-top">
                      <div className="cred-host-info">
                        <div className="cred-host-line">
                          <i
                            className={`rm-dot ${
                              !host.online ? "err" : st?.configured ? "ok" : "muted"
                            }`}
                          />
                          <strong className="rm-name">{host.name}</strong>
                          {!host.online ? (
                            <span className="rm-badge err" title={host.error}>
                              offline
                            </span>
                          ) : st?.configured ? (
                            <>
                              <span className="rm-badge ok">{st.sourceLabel}</span>
                              {st.masked && <span className="cred-mask mono">{st.masked}</span>}
                              {matchesLocal && (
                                <span
                                  className="cred-sync ok mono"
                                  title={`Mismo hash (${st.fingerprint}) que ${localHost?.name}`}
                                >
                                  = {localHost?.name}
                                </span>
                              )}
                              {differsLocal && (
                                <span
                                  className="cred-sync diff mono"
                                  title={`Hash distinto al de ${localHost?.name}`}
                                >
                                  ≠ {localHost?.name}
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="rm-badge">Sin configurar</span>
                          )}
                        </div>
                        {!host.online && host.error && <div className="rm-sub-err">{host.error}</div>}
                      </div>

                      {host.online && (
                        <div className="cred-acts">
                          {meta.key === "GMAIL_OAUTH_JSON" && host.isLocal && (
                            <button
                              type="button"
                              className="mini-btn primary"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleConnectGmail()}
                              title="Autoriza Gmail en modo solo lectura usando tus credenciales de Google OAuth"
                            >
                              {busyKey === "oauth:gmail"
                                ? "Abriendo…"
                                : st?.configured
                                  ? "Reconectar Google"
                                  : "Conectar con Google"}
                            </button>
                          )}
                          {copySource && (
                            <button
                              type="button"
                              className="mini-btn primary"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleCopy(meta, copySource, [host])}
                              title={`Copia ${meta.key} desde ${copySource.name} hacia ${host.name} directo por servidor`}
                            >
                              {busyKey.startsWith(`copy:${meta.key}:`)
                                ? "Copiando…"
                                : `Usar la de ${copySource.name}`}
                            </button>
                          )}
                          {meta.testable && st?.configured && (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleTest(host, meta.key)}
                            >
                              {busyKey === `test:${cell}` ? "Probando…" : "Probar"}
                            </button>
                          )}
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={Boolean(busyKey)}
                            onClick={() =>
                              isEditing ? setEditing(null) : startEdit(host.id, meta.key)
                            }
                          >
                            {isEditing ? "Cerrar" : st?.hasStoreOverride ? "Cambiar" : "Editar"}
                          </button>
                          {st?.hasStoreOverride && (
                            <button
                              type="button"
                              className="mini-btn danger"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleClear(host, meta.key)}
                            >
                              Quitar
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {testFb && (
                      <div className={`rm-test-fb ${testFb.ok ? "ok" : "err"}`}>{testFb.detail}</div>
                    )}

                    {isEditing && (
                      <form className="cred-edit" onSubmit={handleSave}>
                        <input
                          type="password"
                          className="mono"
                          placeholder={meta.placeholder}
                          value={draftValue}
                          onChange={(e) => setDraftValue(e.target.value)}
                          autoFocus
                          {...NO_AUTOFILL}
                        />
                        <button
                          type="submit"
                          className="mini-btn primary"
                          disabled={Boolean(busyKey) || draftValue.trim() === ""}
                        >
                          {busyKey === `save:${cell}` ? "Guardando…" : "Guardar"}
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => {
                            setEditing(null);
                            setDraftValue("");
                          }}
                        >
                          Cancelar
                        </button>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      <section className="set-card">
        <div className="set-card-head">
          <h3>Almacenamiento y sesiones CLI</h3>
          <p>
            Los valores guardados desde acá viven en <span className="mono">~/.agent-board/credentials.json</span>{" "}
            (permisos <span className="mono">0600</span>, fuera de git) y tienen prioridad sobre{" "}
            <span className="mono">server/.env</span> y el Llavero de macOS, con efecto inmediato.
            <br />
            <b>Claude CLI</b> usa autenticación OAuth local por terminal (<span className="mono">claude login</span>); su estado en cada servidor se verifica en <b>Ajustes → Procesos</b>.
          </p>
        </div>
      </section>
    </div>
  );
}
