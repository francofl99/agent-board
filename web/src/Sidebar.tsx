import { ago, formatDurationMs } from "./format";
import { projectOf } from "./sessions";
import type { Session } from "./types";

export type AppView = "sessions" | "inbox" | "time" | "split" | "settings";

interface SidebarProps {
  view: AppView;
  onView: (v: AppView) => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  waitingCount: number;
  workingSessions: Session[];
  inboxCount: number;
  todayRealMs: number | null;
}

export function Sidebar({
  view,
  onView,
  collapsed,
  onToggleCollapsed,
  waitingCount,
  workingSessions,
  inboxCount,
  todayRealMs,
}: SidebarProps) {
  const active = workingSessions[0] ?? null;

  return (
    <aside className={`crail${collapsed ? " col" : ""}`} aria-label="Navegación principal">
      <div className="crail-head">
        <button
          type="button"
          className="crail-brand"
          onClick={() => onView("sessions")}
          title="Agent Board"
        >
          <img src="/logo.png" alt="" width="20" height="20" />
          {!collapsed && <b>Agent Board</b>}
        </button>
        <button
          type="button"
          className="crail-collapse"
          onClick={onToggleCollapsed}
          title={collapsed ? "Expandir barra lateral ([)" : "Colapsar barra lateral ([)"}
          aria-label={collapsed ? "Expandir barra lateral" : "Colapsar barra lateral"}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="currentColor" strokeWidth="2" />
            <path d="M9 4v16" stroke="currentColor" strokeWidth="2" />
          </svg>
        </button>
      </div>

      <nav className="crail-nav" aria-label="Vistas">
        <button
          type="button"
          className="crail-item"
          aria-current={view === "sessions" ? "page" : undefined}
          onClick={() => onView("sessions")}
          title="Sesiones"
        >
          <span className="crail-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="4" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="M7.5 10l2.5 2-2.5 2M12.5 14h4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          {!collapsed && <span className="crail-lbl">Sesiones</span>}
          {!collapsed && (waitingCount > 0 || workingSessions.length > 0) && (
            <span className="crail-badges mono">
              {waitingCount > 0 && <b className="wait" title="Te esperan">{waitingCount}</b>}
              {workingSessions.length > 0 && <b className="work" title="Trabajando">{workingSessions.length}</b>}
            </span>
          )}
          {collapsed && waitingCount > 0 && <i className="crail-pip wait" />}
        </button>

        <button
          type="button"
          className="crail-item"
          aria-current={view === "inbox" ? "page" : undefined}
          onClick={() => onView("inbox")}
          title="Bandeja"
        >
          <span className="crail-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M4 13V6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5V13m-16 0v4.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V13m-16 0h4.8l1.6 2.5h3.2L15.2 13H20"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          {!collapsed && <span className="crail-lbl">Bandeja</span>}
          {!collapsed && inboxCount > 0 && (
            <span className="crail-badges mono">
              <b className="wait">{inboxCount}</b>
            </span>
          )}
          {collapsed && inboxCount > 0 && <i className="crail-pip wait" />}
        </button>

        <button
          type="button"
          className="crail-item"
          aria-current={view === "time" ? "page" : undefined}
          onClick={() => onView("time")}
          title="Tiempos (Clockify)"
        >
          <span className="crail-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="M12 7v5l3.5 2" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          {!collapsed && <span className="crail-lbl">Tiempos</span>}
          {!collapsed && todayRealMs !== null && todayRealMs > 0 && (
            <span className="crail-badges mono">
              <b className="ok">{formatDurationMs(todayRealMs)}</b>
            </span>
          )}
        </button>

        <button
          type="button"
          className="crail-item"
          aria-current={view === "split" ? "page" : undefined}
          onClick={() => onView("split")}
          title="Pantalla dividida: Sesiones + Bandeja (v)"
        >
          <span className="crail-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="4.5" width="18" height="15" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="M12 4.5v15" stroke="currentColor" strokeWidth="2" />
            </svg>
          </span>
          {!collapsed && <span className="crail-lbl">Dividida</span>}
          {!collapsed && <kbd className="crail-kbd">v</kbd>}
        </button>
      </nav>

      <div className="crail-foot">
        {active !== null && !collapsed && (
          <button
            type="button"
            className="crail-live"
            onClick={() => onView("time")}
            title="Ver actividad en Tiempos"
          >
            <div className="crail-live-top">
              <i className="tm-live-dot" />
              <span>
                Trackeando{workingSessions.length > 1 ? ` · ${workingSessions.length}` : ""}
              </span>
            </div>
            <div className="crail-live-nm">{active.name}</div>
            <div className="crail-live-meta mono">
              <span>{projectOf(active)}</span>
              <span>hace {ago(active.lastActivity)}</span>
            </div>
          </button>
        )}

        {active !== null && collapsed && (
          <button
            type="button"
            className="crail-item"
            onClick={() => onView("time")}
            title={`Trackeando: ${active.name}`}
          >
            <span className="crail-ico">
              <i className="tm-live-dot" />
            </span>
          </button>
        )}

        <button
          type="button"
          className="crail-item"
          aria-current={view === "settings" ? "page" : undefined}
          onClick={() => onView("settings")}
          title="Ajustes"
        >
          <span className="crail-ico">
            <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" strokeWidth="2" />
              <path
                d="M12 2.8v2.6M12 18.6v2.6M21.2 12h-2.6M5.4 12H2.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8M18.5 18.5l-1.8-1.8M7.3 7.3 5.5 5.5"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </span>
          {!collapsed && <span className="crail-lbl">Ajustes</span>}
        </button>
      </div>
    </aside>
  );
}
