import { useEffect, useState } from "react";
import { getMobileSetup, getSettings, rotateMobileToken } from "./api";
import { CalendarPanel } from "./CalendarPanel";
import { CredentialsPanel } from "./CredentialsPanel";
import { ProcessesPanel } from "./ProcessesPanel";
import { RemotesPanel } from "./RemotesPanel";
import { AUTO } from "./useTheme";
import type { FleetResponse, MobileSetupInfo, Settings as AppSettings, Theme } from "./types";

const SHORTCUTS: [string, string][] = [
  ["Cambiar de vista (Sesiones / Bandeja / Tiempos)", "t"],
  ["Colapsar / expandir barra lateral", "["],
  ["Pantalla dividida", "v"],
  ["Mover la selección", "↑ / ↓"],
  ["Dar por cerrada / tratado", "x"],
  ["Buscar", "/"],
  ["Nueva entrada manual (en Tiempos)", "n"],
  ["Limpiar la búsqueda / volver", "Esc"],
  ["Anotar algo para la próxima corrida", "⌘⇧A"],
];

type SettingsTab = "mentions" | "credentials" | "appearance" | "integrations" | "mobile" | "remotes" | "system";
const TAB_KEY = "agent-board.settingsTab";

function readTab(): SettingsTab {
  try {
    const v = localStorage.getItem(TAB_KEY);
    if (
      v === "mentions" ||
      v === "credentials" ||
      v === "appearance" ||
      v === "integrations" ||
      v === "mobile" ||
      v === "remotes" ||
      v === "system"
    ) {
      return v;
    }
  } catch {
    /* ignore */
  }
  return "mentions";
}

interface Props {
  themes: Theme[];
  themesDir: string;
  themeId: string;
  onPickTheme: (id: string) => void;
  fleet: FleetResponse | null;
}

export function Settings({ themes, themesDir, themeId, onPickTheme, fleet }: Props) {
  const dark = themes.find((t) => t.id === "grafito");
  const light = themes.find((t) => t.id === "papel");
  const [tab, setTabState] = useState<SettingsTab>(readTab);
  const [cfg, setCfg] = useState<AppSettings | null>(null);
  const [mobile, setMobile] = useState<MobileSetupInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [rotating, setRotating] = useState(false);

  useEffect(() => {
    getSettings().then(setCfg).catch(() => setCfg(null));
    getMobileSetup().then(setMobile).catch(() => setMobile(null));
  }, []);

  const setTab = (next: SettingsTab) => {
    setTabState(next);
    try {
      localStorage.setItem(TAB_KEY, next);
    } catch {
      /* ignore */
    }
  };

  // If saved tab was "mobile" but mobile setup isn't available, fall back cleanly.
  const activeTab: SettingsTab = tab === "mobile" && mobile === null ? "mentions" : tab;

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? "" : cur)), 1800);
    } catch {
      /* ignore */
    }
  };

  const rotate = async () => {
    if (rotating) return;
    setRotating(true);
    try {
      setMobile(await rotateMobileToken());
    } finally {
      setRotating(false);
    }
  };

  const found = new Map((fleet?.paths ?? []).map((p) => [p.path, p.found]));
  const paths: [string, string][] =
    cfg === null
      ? []
      : [
          ["Claude", cfg.claudeProjectsDir],
          ["Claude live", cfg.claudeSessionsDir],
          ["Codex", cfg.codexDir],
          ["Codex índice", cfg.codexIndexFile],
          ["Antigravity", cfg.antigravityDir],
        ];

  const navItems: { id: SettingsTab; label: string; desc: string; dot?: "ok"; icon: JSX.Element }[] = [
    {
      id: "mentions",
      label: "Procesos",
      desc: "Slack, PRs, Mirror y nodos",
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M12 3a9 9 0 0 0-7.7 13.7L3 21l4.5-1.2A9 9 0 1 0 12 3Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>
      ),
    },
    {
      id: "credentials",
      label: "Credenciales",
      desc: "Tokens por servidor",
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="8" cy="14" r="4.5" fill="none" stroke="currentColor" strokeWidth="2" />
          <path
            d="M11.5 11.5 20 3m-3 3 2.5 2.5m-4.5-.5 2 2"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ),
    },
    {
      id: "appearance",
      label: "Apariencia",
      desc: "Tema y tipografía",
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M12 3v18a9 9 0 0 0 0-18Z" fill="currentColor" opacity="0.28" />
        </svg>
      ),
    },
    {
      id: "integrations",
      label: "Integraciones",
      desc: "Calendar y Notion",
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="5" width="18" height="16" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
          <path d="M8 3v4M16 3v4M3 10h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      ),
    },
    ...(mobile !== null
      ? [
          {
            id: "mobile" as const,
            label: "Acceso mobile",
            desc: "PWA + Tailscale",
            dot: mobile.serveActive ? ("ok" as const) : undefined,
            icon: (
              <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
                <rect x="7" y="2.5" width="10" height="19" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
                <path d="M11 18h2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            ),
          },
        ]
      : []),
    {
      id: "remotes",
      label: "Servidores remotos",
      desc: "Nodos por Tailscale",
      dot: (fleet?.remotes ?? []).some((r) => r.enabled && r.online) ? ("ok" as const) : undefined,
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="4" width="18" height="6.5" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
          <rect x="3" y="13.5" width="18" height="6.5" rx="2" fill="none" stroke="currentColor" strokeWidth="2" />
          <circle cx="7" cy="7.25" r="1" fill="currentColor" />
          <circle cx="7" cy="16.75" r="1" fill="currentColor" />
        </svg>
      ),
    },
    {
      id: "system",
      label: "Sistema y atajos",
      desc: "Rutas, refresco y teclas",
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M4 7h16M4 12h10M4 17h13"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      ),
    },
  ];

  return (
    <div className="settings">
      <div className="settings-shell">
        <nav className="setnav" aria-label="Categorías de ajustes">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`setnav-item${activeTab === item.id ? " on" : ""}`}
              aria-current={activeTab === item.id ? "page" : undefined}
              onClick={() => setTab(item.id)}
            >
              <span className="setnav-ico">{item.icon}</span>
              <span className="setnav-txt">
                <span className="setnav-lbl">{item.label}</span>
                <span className="setnav-desc">{item.desc}</span>
              </span>
              {item.dot === "ok" && <i className="setnav-dot ok" title="Activo" />}
            </button>
          ))}
        </nav>

        <div className="setpane">
          {activeTab === "mentions" && <ProcessesPanel onOpenCredentials={() => setTab("credentials")} />}
          {activeTab === "credentials" && <CredentialsPanel />}

          {activeTab === "appearance" && (
            <div className="set-section">
              <div className="set-head">
                <h2>Apariencia</h2>
                <p className="sub">
                  Cambia toda la paleta y la tipografía de la web, el riel y el notch. No afecta tus datos.
                </p>
              </div>
              <section className="set-card">
                <div className="themegrid">
                  {dark !== undefined && light !== undefined && (
                    <button
                      type="button"
                      className={`themecard${themeId === AUTO ? " on" : ""}`}
                      onClick={() => onPickTheme(AUTO)}
                    >
                      <span className="swatch" style={{ border: `1px solid ${dark.tokens["--line2"]}` }}>
                        <span style={{ background: dark.tokens["--page"] }} />
                        <span style={{ background: dark.tokens["--acc"] }} />
                        <span style={{ background: light.tokens["--page"] }} />
                        <span style={{ background: light.tokens["--acc"] }} />
                      </span>
                      <span className="nm">
                        <i />
                        Automático
                      </span>
                      <span className="desc">
                        Sigue la apariencia de macOS: {dark.name} con el modo oscuro, {light.name} con el claro.
                      </span>
                      <span className="fonts">{dark.fonts}</span>
                    </button>
                  )}
                  {themes.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`themecard${t.id === themeId ? " on" : ""}`}
                      onClick={() => onPickTheme(t.id)}
                    >
                      <span className="swatch" style={{ border: `1px solid ${t.tokens["--page"]}` }}>
                        <span style={{ background: t.tokens["--page"] }} />
                        <span style={{ background: t.tokens["--bg"] }} />
                        <span style={{ background: t.tokens["--line2"] }} />
                        <span style={{ background: t.tokens["--txt"] }} />
                        <span style={{ background: t.tokens["--acc"] }} />
                      </span>
                      <span className="nm">
                        <i />
                        {t.name}
                      </span>
                      <span className="desc">{t.desc}</span>
                      <span className="fonts">{t.fonts}</span>
                    </button>
                  ))}
                </div>
                <div className="note">
                  <span style={{ flex: 1 }}>Los temas son archivos de tokens. Agregá uno nuevo y aparece acá.</span>
                  <span className="path">{themesDir}</span>
                </div>
              </section>
            </div>
          )}

          {activeTab === "integrations" && (
            <div className="set-section">
              <div className="set-head">
                <h2>Integraciones</h2>
                <p className="sub">Conexiones externas opcionales para enriquecer Tiempos o exportar reportes.</p>
              </div>
              <section className="set-card">
                <CalendarPanel />
              </section>
              <section className="set-card">
                <div className="set-card-head">
                  <h3 className="set-inline-head">
                    Export a Notion <span className="optional">Opcional</span>
                  </h3>
                  <p>
                    Agent Board funciona 100% offline. El export a Notion es la única excepción: vive en{" "}
                    <span className="mono">server/</span> y se corre a mano con{" "}
                    <span className="mono">npm run sync</span>. Nada sale de tu máquina hasta que lo ejecutás.
                  </p>
                </div>
              </section>
            </div>
          )}

          {activeTab === "mobile" && mobile !== null && (
            <div className="set-section">
              <div className="set-head">
                <div className="set-head-row">
                  <h2>Acceso mobile (PWA + Tailscale)</h2>
                  <span className={`mn-pill ${mobile.serveActive ? "on" : "off"}`}>
                    <i />
                    {mobile.serveActive ? "Activo" : "Sin exponer"}
                  </span>
                </div>
                <p className="sub">
                  Delegá sesiones desde Android compartiendo un mensaje o link a la PWA. El servidor sigue
                  escuchando sólo en loopback y se expone por Tailscale con Bearer token.
                </p>
              </div>

              <section className="set-card">
                <div className="rows">
                  <div className="r2 set-r2-wide">
                    <span>Tailscale serve</span>
                    <span className="p" title={mobile.serveCommand}>
                      {mobile.serveActive ? mobile.shareUrl : mobile.serveCommand}
                    </span>
                    <span className="n">
                      {mobile.serveActive ? (
                        "Activo"
                      ) : (
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => copyText("cmd", mobile.serveCommand)}
                        >
                          {copiedKey === "cmd" ? "Copiado" : "Copiar comando"}
                        </button>
                      )}
                    </span>
                  </div>
                  {mobile.pairUrl && (
                    <div className="r2 set-r2-wide">
                      <span>Link de vinculación</span>
                      <span className="p">{mobile.shareUrl}</span>
                      <span className="n">
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => copyText("pair", mobile.pairUrl)}
                        >
                          {copiedKey === "pair" ? "Copiado" : "Copiar link"}
                        </button>
                      </span>
                    </div>
                  )}
                  <div className="r2 set-r2-wide">
                    <span>Bearer token</span>
                    <span className="p mono">
                      {mobile.token.slice(0, 8)}••••••••{mobile.token.slice(-4)}
                    </span>
                    <span className="n" style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="mini-btn"
                        onClick={() => copyText("tok", mobile.token)}
                      >
                        {copiedKey === "tok" ? "Copiado" : "Copiar"}
                      </button>
                      <button type="button" className="mini-btn" onClick={rotate} disabled={rotating}>
                        {rotating ? "…" : "Regenerar"}
                      </button>
                    </span>
                  </div>
                </div>
                <div className="note">
                  <span style={{ flex: 1 }}>
                    Abrí el link de vinculación una vez en Chrome de Android y tocá{" "}
                    <strong>Instalar app</strong> para habilitarla en el menú Compartir.
                  </span>
                </div>
              </section>
            </div>
          )}

          {activeTab === "remotes" && <RemotesPanel fleetRemotes={fleet?.remotes} />}

          {activeTab === "system" && (
            <div className="set-section">
              <div className="set-head">
                <h2>Sistema y atajos</h2>
                <p className="sub">Parámetros de escaneo local, carpetas monitoreadas y atajos de teclado.</p>
              </div>

              <section className="set-card">
                <div className="set-card-head">
                  <h3>Refresco y ventanas de tiempo</h3>
                  <p>Valores activos en el backend para Fleet y el tracker de Tiempos.</p>
                </div>
                <div className="mn-kpis">
                  <div className="mn-kpi">
                    <span className="mn-kpi-lbl">Escaneo Fleet</span>
                    <div className="mn-kpi-val mono">
                      <strong>{((cfg?.refreshMs ?? 5000) / 1000).toFixed(0)}s</strong>
                      <span>intervalo</span>
                    </div>
                  </div>
                  <div className="mn-kpi">
                    <span className="mn-kpi-lbl">Ventana Fleet</span>
                    <div className="mn-kpi-val mono">
                      <strong>{cfg?.fleetWindowHours ?? 24}h</strong>
                      <span>recientes</span>
                    </div>
                  </div>
                  <div className="mn-kpi">
                    <span className="mn-kpi-lbl">Historial Tiempos</span>
                    <div className="mn-kpi-val mono">
                      <strong>{cfg?.timeWindowDays ?? 30}d</strong>
                      <span>transcripts</span>
                    </div>
                  </div>
                  <div className="mn-kpi">
                    <span className="mn-kpi-lbl">Corte de bloque</span>
                    <div className="mn-kpi-val mono">
                      <strong>{cfg?.timeGapMinutes ?? 15}m</strong>
                      <span>pausa</span>
                    </div>
                  </div>
                </div>
              </section>

              <section className="set-card">
                <div className="set-card-head">
                  <h3>Rutas de descubrimiento</h3>
                  <p>Sólo lectura. Agent Board nunca escribe en estos directorios.</p>
                </div>
                <div className="rows">
                  {paths.map(([label, p]) => (
                    <div className="r2" key={p}>
                      <span>{label}</span>
                      <span className="p" title={p}>
                        {p}
                      </span>
                      <span className="n">{found.has(p) ? `${found.get(p)} archivos` : ""}</span>
                    </div>
                  ))}
                </div>
                <div className="note">
                  <span style={{ flex: 1 }}>Se editan en el config del backend.</span>
                  <span className="path">~/.agent-board/app.json</span>
                </div>
              </section>

              <section className="set-card">
                <div className="set-card-head">
                  <h3>Atajos de teclado</h3>
                  <p>Disponibles desde cualquier vista principal.</p>
                </div>
                <div className="shortcuts">
                  {SHORTCUTS.map(([label, key]) => (
                    <div key={key}>
                      <span style={{ flex: 1 }}>{label}</span>
                      <kbd>{key}</kbd>
                    </div>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
