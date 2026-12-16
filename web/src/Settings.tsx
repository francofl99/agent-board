import { useEffect, useState } from "react";
import { getMobileSetup, getSettings, rotateMobileToken } from "./api";
import { CalendarPanel } from "./CalendarPanel";
import { MentionsPanel } from "./MentionsPanel";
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
  const [cfg, setCfg] = useState<AppSettings | null>(null);
  const [mobile, setMobile] = useState<MobileSetupInfo | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [rotating, setRotating] = useState(false);

  useEffect(() => {
    getSettings().then(setCfg).catch(() => setCfg(null));
    getMobileSetup().then(setMobile).catch(() => setMobile(null));
  }, []);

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
  const paths: [string, string][] = cfg === null
    ? []
    : [
        ["Claude", cfg.claudeProjectsDir],
        ["Claude live", cfg.claudeSessionsDir],
        ["Codex", cfg.codexDir],
        ["Codex índice", cfg.codexIndexFile],
        ["Antigravity", cfg.antigravityDir],
      ];

  return (
    <div className="settings">
      <div className="inner">
        <div>
          <h2>Tema</h2>
          <div className="sub">
            Cambia toda la paleta y la tipografía de la web, el riel y el notch. No afecta los datos.
          </div>
          <div className="themegrid">
            {dark !== undefined && light !== undefined && (
              <button className={`themecard${themeId === AUTO ? " on" : ""}`} onClick={() => onPickTheme(AUTO)}>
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
        </div>

        <MentionsPanel />

        <div>
          <h2>Rutas de descubrimiento</h2>
          <div className="sub">Sólo lectura. Agent Board nunca escribe en estos directorios.</div>
          <div className="rows">
            {paths.map(([label, p]) => (
              <div className="r2" key={p}>
                <span>{label}</span>
                <span className="p" title={p}>{p}</span>
                <span className="n">{found.has(p) ? `${found.get(p)} archivos` : ""}</span>
              </div>
            ))}
          </div>
          <div className="note">
            <span style={{ flex: 1 }}>Se editan en el config del backend.</span>
            <span className="path">~/.agent-board/app.json</span>
          </div>
        </div>

        <div>
          <h2>Refresco y tiempos</h2>
          <div className="sub">
            Escaneo cada {((cfg?.refreshMs ?? 5000) / 1000).toFixed(0)}s · el Fleet muestra lo vivo y lo
            tocado en las últimas {cfg?.fleetWindowHours ?? 24}h · Tiempos cubre los últimos{" "}
            {cfg?.timeWindowDays ?? 30} días agrupando bloques con pausas de {cfg?.timeGapMinutes ?? 15}m.
          </div>
        </div>

        <CalendarPanel />

        <div>
          <h2>Atajos</h2>
          <div className="shortcuts">
            {SHORTCUTS.map(([label, key]) => (
              <div key={key}>
                <span style={{ flex: 1 }}>{label}</span>
                <kbd>{key}</kbd>
              </div>
            ))}
          </div>
        </div>

        {mobile !== null && (
          <div>
            <h2>Acceso mobile (PWA + Tailscale)</h2>
            <div className="sub">
              Delegá sesiones desde Android compartiendo un mensaje o link a la PWA. El servidor sigue
              escuchando sólo en loopback y se expone por Tailscale con Bearer token.
            </div>
            <div className="rows">
              <div className="r2">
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
                <div className="r2">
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
              <div className="r2">
                <span>Bearer token</span>
                <span className="p mono">
                  {mobile.token.slice(0, 8)}••••••••{mobile.token.slice(-4)}
                </span>
                <span className="n" style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => copyText("tok", mobile.token)}
                  >
                    {copiedKey === "tok" ? "Copiado" : "Copiar"}
                  </button>
                  <button type="button" className="mini-btn" onClick={rotate} disabled={rotating}>
                    {rotating ? "..." : "Regenerar"}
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
          </div>
        )}

        <div style={{ borderTop: "1px solid var(--line)", paddingTop: 18 }}>
          <h2 style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--dim)" }}>
            Integraciones <span className="optional">Opcional</span>
          </h2>
          <div className="sub">
            Agent Board funciona 100% offline. El export a Notion es la única excepción: vive en{" "}
            <span className="mono">server/</span> y se corre a mano con{" "}
            <span className="mono">npm run sync</span>. Nada sale de tu máquina hasta que lo ejecutás.
          </div>
        </div>
      </div>
    </div>
  );
}
