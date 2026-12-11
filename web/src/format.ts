export function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!isFinite(ms)) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function duration(fromIso: string, toIso: string): string {
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime();
  if (!isFinite(ms) || ms < 0) return "—";
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(1)}B`;
}

export function usd(n: number): string {
  if (n === 0) return "—";
  if (n < 1) return `$${n.toFixed(2)}`;
  if (n < 1000) return `$${n.toFixed(n < 100 ? 1 : 0)}`;
  return `$${(n / 1000).toFixed(1)}k`;
}

export function clock(iso: string): string {
  if (iso === "") return "";
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function shortModel(m: string): string {
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

export function projectName(p: string | null, slug: string): string {
  const base = (p ?? "").split("/").filter(Boolean).pop();
  return base ?? slug;
}

// Status colours live under their own token names (--wait/--ok/--idle/--ended), so a
// status string is never a variable name on its own.
export function statusVar(status: string, dismissed = false): string {
  if (dismissed) return "var(--ended)";
  if (status === "waiting_input") return "var(--wait)";
  if (status === "working") return "var(--ok)";
  if (status === "idle") return "var(--idle)";
  return "var(--ended)";
}

export function statusClass(status: string, dismissed = false): string {
  return dismissed ? "ended" : status;
}

export function altTarget(s: { provider: string; client: string }): string {
  if (s.provider === "codex") return s.client === "desktop" ? "codex-cli" : "codex-desktop";
  if (s.provider === "antigravity") return "antigravity-desktop";
  return s.client === "desktop" ? "claude-cli" : "claude-desktop";
}

export function formatDurationMs(ms: number): string {
  if (!isFinite(ms) || ms <= 0) return "0m";
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 1) return "<1m";
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${String(m).padStart(2, "0")}m`;
}

export function formatClockMs(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function localYmd(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function parseLocalYmd(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

const WEEKDAYS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

export function dayHeading(ymd: string): string {
  const today = localYmd(new Date());
  const yestDate = new Date();
  yestDate.setDate(yestDate.getDate() - 1);
  const yesterday = localYmd(yestDate);
  const d = parseLocalYmd(ymd);
  const base = `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (ymd === today) return `Hoy · ${base}`;
  if (ymd === yesterday) return `Ayer · ${base}`;
  return base;
}

export function shortDay(ymd: string): string {
  const d = parseLocalYmd(ymd);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}`;
}

export function compactDay(ymd: string): string {
  const d = parseLocalYmd(ymd);
  return `${d.getDate()}/${d.getMonth() + 1}`;
}

export function combineDateAndTime(ymd: string, hhmm: string): number {
  const [y, m, day] = ymd.split("-").map(Number);
  const [h, min] = hhmm.split(":").map(Number);
  return new Date(y, (m || 1) - 1, day || 1, h || 0, min || 0, 0, 0).getTime();
}
