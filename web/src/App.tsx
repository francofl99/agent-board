import { useCallback, useEffect, useState } from "react";
import { getFleet, getInbox, getTimeReport, saveDecision, saveUser, sendReply } from "./api";
import { localYmd } from "./format";
import { type Decide, Inbox } from "./Inbox";
import { List } from "./List";
import { groupByStatus, projectOf } from "./sessions";
import { Settings } from "./Settings";
import { type AppView, Sidebar } from "./Sidebar";
import { TimeTracker } from "./TimeTracker";
import { useTheme } from "./useTheme";
import type { InboxItem, InboxResponse, Session } from "./types";

type Pane = "sessions" | "inbox";
const VIEW_KEY = "agent-board.view";
const RAIL_KEY = "agent-board.railCollapsed";

function readView(): AppView {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "inbox" || v === "time" || v === "split" ? v : "sessions";
  } catch {
    return "sessions";
  }
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(RAIL_KEY) === "1";
  } catch {
    return false;
  }
}

function usePoll<T>(load: () => Promise<T>, every: (d: T) => number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const refreshNow = useCallback(() => {
    load()
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(() => {
    let stop = false;
    let timer: number;
    const tick = async () => {
      let next = 5000;
      try {
        const d = await load();
        if (!stop) {
          setData(d);
          setError("");
        }
        next = every(d);
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
      if (!stop) timer = window.setTimeout(tick, next);
    };
    tick();
    return () => {
      stop = true;
      window.clearTimeout(timer);
    };
  }, []);
  return { data, setData, error, refreshNow };
}

export function App() {
  const fleet = usePoll(getFleet, (d) => d.refreshMs);
  const inbox = usePoll<InboxResponse>(getInbox, () => 10_000);
  const todayTime = usePoll(
    () => {
      const today = localYmd(new Date());
      return getTimeReport({ from: today, to: today });
    },
    () => 30_000
  );

  const [view, setViewState] = useState<AppView>(readView);
  const [prevView, setPrevView] = useState<AppView>("sessions");
  const [pane, setPane] = useState<Pane>("inbox");
  const [railCollapsed, setRailCollapsed] = useState(readCollapsed);
  const [timeJumpProject, setTimeJumpProject] = useState("");
  const { themes, themesDir, themeId, setThemeId } = useTheme();

  const setView = useCallback((v: AppView) => {
    setViewState((cur) => {
      if (cur !== "settings" && v === "settings") setPrevView(cur);
      return v;
    });
    if (v !== "settings") {
      try {
        localStorage.setItem(VIEW_KEY, v);
      } catch {
        // Private windows may refuse storage; the tab still switches for this visit.
      }
    }
  }, []);

  const toggleRail = useCallback(() => {
    setRailCollapsed((c) => {
      const next = !c;
      try {
        localStorage.setItem(RAIL_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const patch = useCallback((id: string, p: Partial<Session>) => {
    fleet.setData((d) =>
      d === null ? d : { ...d, sessions: d.sessions.map((s) => (s.id === id ? { ...s, ...p } : s)) }
    );
  }, []);

  const dismiss = useCallback(
    (s: Session, dismissed: boolean) => {
      patch(s.id, { dismissed, dismissedAt: dismissed ? s.lastActivity : "" });
      saveUser(s.id, { dismissed }).catch(() => patch(s.id, { dismissed: !dismissed }));
    },
    [patch]
  );

  const decide = useCallback((item: InboxItem, p: Decide) => {
    const apply = (changes: Partial<InboxItem>) =>
      inbox.setData((d) =>
        d === null ? d : { ...d, items: d.items.map((i) => (i.id === item.id ? { ...i, ...changes } : i)) }
      );
    apply({
      ...(p.status !== undefined ? { status: p.status } : {}),
      ...(p.approve !== undefined ? { approved: p.approve, approvedText: p.approve ? p.text ?? "" : "" } : {}),
    });
    saveDecision(item.id, p).catch(() =>
      apply({ status: item.status, approved: item.approved, approvedText: item.approvedText })
    );
  }, []);

  const send = useCallback(async (item: InboxItem, text: string) => {
    const sent = await sendReply(item.id, text);
    inbox.setData((d) =>
      d === null
        ? d
        : { ...d, items: d.items.map((i) => (i.id === item.id ? { ...i, status: "done" as const, sent } : i)) }
    );
  }, []);

  const openSessionInTime = useCallback(
    (s: Session) => {
      setTimeJumpProject(projectOf(s));
      setView("time");
    },
    [setView]
  );

  const consumeInitialTime = useCallback(() => setTimeJumpProject(""), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if (view === "settings" && e.key === "Escape") {
        if (typing) target?.blur();
        else setView(prevView);
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "[") {
        e.preventDefault();
        toggleRail();
      } else if (e.key === "t") {
        if (view === "split") setPane(pane === "inbox" ? "sessions" : "inbox");
        else if (view === "sessions") setView("inbox");
        else if (view === "inbox") setView("time");
        else setView("sessions");
      } else if (e.key === "v") {
        setView(view === "split" ? pane : "split");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view, prevView, pane, setView, toggleRail]);

  const grouped = groupByStatus(fleet.data?.sessions ?? []);
  const pending = (inbox.data?.items ?? []).filter((i) => i.status === "pending" && i.executed === null).length;

  return (
    <div className="appshell">
      <Sidebar
        view={view}
        onView={setView}
        collapsed={railCollapsed}
        onToggleCollapsed={toggleRail}
        waitingCount={grouped.waiting.length}
        workingSessions={grouped.working}
        inboxCount={pending}
        todayRealMs={todayTime.data?.summary.wallClockMs ?? null}
      />

      <main className="appmain">
        {view === "settings" ? (
          <div className="list">
            <div className="lhead">
              <b className="lbrand">Ajustes</b>
              <span className="grow" />
              <button className="lbyproj" onClick={() => setView(prevView)}>
                ← Volver <kbd>Esc</kbd>
              </button>
            </div>
            <Settings
              themes={themes}
              themesDir={themesDir}
              themeId={themeId}
              onPickTheme={setThemeId}
              fleet={fleet.data}
            />
          </div>
        ) : view === "split" ? (
          <div className="splitapp">
            <div className="lhead apphead">
              <b className="lbrand">Pantalla dividida</b>
              <span className="grow" />
              <span className="lmuted mono">
                <b>t</b> cambia de panel · <b>v</b> vuelve a una sola
              </span>
            </div>
            <div className="split">
              <div className={`pane${pane === "sessions" ? " active" : ""}`} onMouseDown={() => setPane("sessions")}>
                <List
                  data={fleet.data}
                  error={fleet.error}
                  onDismiss={dismiss}
                  onRefresh={fleet.refreshNow}
                  active={pane === "sessions"}
                  compact
                />
              </div>
              <div className={`pane${pane === "inbox" ? " active" : ""}`} onMouseDown={() => setPane("inbox")}>
                <Inbox
                  data={inbox.data}
                  error={inbox.error}
                  onDecide={decide}
                  onSend={send}
                  active={pane === "inbox"}
                  compact
                />
              </div>
            </div>
          </div>
        ) : view === "time" ? (
          <TimeTracker initialProject={timeJumpProject} onConsumeInitial={consumeInitialTime} />
        ) : view === "inbox" ? (
          <Inbox data={inbox.data} error={inbox.error} onDecide={decide} onSend={send} />
        ) : (
          <List
            data={fleet.data}
            error={fleet.error}
            onDismiss={dismiss}
            onRefresh={fleet.refreshNow}
            onOpenInTime={openSessionInTime}
          />
        )}
      </main>
    </div>
  );
}
