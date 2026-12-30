import type {
  CalendarConfigPatch,
  CalendarStatus,
  CredentialKey,
  CredentialStatus,
  CredentialTestResult,
  DetailResponse,
  DispatchAttachmentInput,
  DispatchOptionsResponse,
  DispatchProvider,
  DispatchRecord,
  EntryOverridePatch,
  FleetResponse,
  HubCredentialsOverview,
  HubProcessesOverview,
  InboxResponse,
  InboxStatus,
  ManagedProcessId,
  ManualEntryInput,
  MentionRun,
  MentionsConfig,
  MentionsResponse,
  MobileSetupInfo,
  ProcessScheduleConfig,
  RemoteHostItem,
  SentReply,
  SessionOverridePatch,
  Settings,
  Theme,
  TimeQueryParams,
  TimeReport,
} from "./types";

// The desktop shell serves the bundled page from its own origin, so it has to name
// the local API explicitly; the browser build is served by the API itself.
const BASE = "__TAURI__" in window ? "http://127.0.0.1:4319" : "";
const TOKEN_KEY = "agent-board.mobileToken";

export function getMobileToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setMobileToken(token: string): void {
  try {
    const clean = token.trim();
    if (clean) localStorage.setItem(TOKEN_KEY, clean);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body) headers["content-type"] = "application/json";
  const token = getMobileToken();
  if (token) headers["authorization"] = `Bearer ${token}`;

  const r = await fetch(BASE + url, {
    ...init,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      const text = await r.text();
      try {
        const parsed = JSON.parse(text) as { error?: string };
        msg = parsed.error || text || msg;
      } catch {
        msg = text || msg;
      }
    } catch {
      /* ignore */
    }
    throw new ApiError(r.status, msg);
  }
  return (await r.json()) as T;
}

export const getFleet = () => req<FleetResponse>("/api/fleet");
export const getThemes = () => req<{ themes: Theme[]; dir: string; selected: string }>("/api/themes");
export const saveTheme = (theme: string) =>
  req<Settings>("/api/settings", { method: "PATCH", body: JSON.stringify({ theme }) });
export const getSettings = () => req<Settings>("/api/settings");

export const getDetail = (id: string) => req<DetailResponse>(`/api/sessions/${encodeURIComponent(id)}`);

export const openSessionInApp = (id: string, target?: string) =>
  req<{ ok: boolean; ran?: string; error?: string }>(`/api/sessions/${encodeURIComponent(id)}/open`, {
    method: "POST",
    body: JSON.stringify(target ? { target } : {}),
  });

export const resumeSession = (id: string, opts: { force?: boolean } = {}) =>
  req<{
    ok: boolean;
    reused: boolean;
    forced?: boolean;
    killedTmuxSessions?: string[];
    dispatch: DispatchRecord;
  }>(`/api/sessions/${encodeURIComponent(id)}/resume`, {
    method: "POST",
    body: JSON.stringify(opts.force ? { force: true } : {}),
  });

export const revealSessionFile = (id: string) =>
  req<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/reveal`, {
    method: "POST",
    body: "{}",
  });


export const saveUser = (id: string, patch: { group?: string; notes?: string; dismissed?: boolean }) =>
  req<{ group: string; notes: string; dismissedAt: string }>(`/api/sessions/${encodeURIComponent(id)}/user`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const getInbox = () => req<InboxResponse>("/api/inbox");
export const saveDecision = (id: string, patch: { status?: InboxStatus; approve?: boolean; text?: string }) =>
  req<unknown>(`/api/inbox/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });

export const addNote = (note: { text: string; url: string; remindAt: string }) =>
  req<unknown>("/api/notes", { method: "POST", body: JSON.stringify(note) });

export const getSlack = () => req<{ configured: boolean }>("/api/slack");
export const sendReply = (id: string, text: string) =>
  req<SentReply>(`/api/inbox/${encodeURIComponent(id)}/send`, { method: "POST", body: JSON.stringify({ text }) });

export const openLink = (url: string) =>
  req<{ ok: boolean }>("/api/open-link", { method: "POST", body: JSON.stringify({ url }) });

export const launchAutopilot = () =>
  req<{ app: string; cwd: string; command: string }>("/api/autopilot/launch", { method: "POST", body: "{}" });

export function getTimeReport(params: TimeQueryParams = {}): Promise<TimeReport> {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.gap !== undefined) qs.set("gap", String(params.gap));
  if (params.project) qs.set("project", params.project);
  if (params.provider) qs.set("provider", params.provider);
  if (params.tag) qs.set("tag", params.tag);
  if (params.q) qs.set("q", params.q);
  if (params.includeHidden) qs.set("includeHidden", "1");
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return req<TimeReport>(`/api/time${suffix}`);
}

export const saveTimeSessionOverride = (sessionId: string, patch: SessionOverridePatch) =>
  req<{ ok: boolean }>(`/api/time/sessions/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const saveTimeEntryOverride = (entryId: string, patch: EntryOverridePatch) =>
  req<{ ok: boolean }>(`/api/time/entries/${encodeURIComponent(entryId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const addManualTimeEntry = (input: ManualEntryInput) =>
  req<unknown>("/api/time/manual", {
    method: "POST",
    body: JSON.stringify(input),
  });

export const updateManualTimeEntry = (id: string, input: Partial<ManualEntryInput>) =>
  req<unknown>(`/api/time/manual/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });

export const deleteManualTimeEntry = (id: string) =>
  req<{ ok: boolean }>(`/api/time/manual/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });

export const getCalendarStatus = () => req<CalendarStatus>("/api/calendar/status");

export const saveCalendarConfig = (patch: CalendarConfigPatch) =>
  req<CalendarStatus>("/api/calendar/config", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

export const startCalendarAuth = (open = true) =>
  req<{ url: string; redirectUri: string }>("/api/calendar/auth-url", {
    method: "POST",
    body: JSON.stringify({ open }),
  });

export const syncCalendarNow = (full = false) =>
  req<CalendarStatus>("/api/calendar/sync", {
    method: "POST",
    body: JSON.stringify({ full }),
  });

export const disconnectCalendar = () =>
  req<CalendarStatus>("/api/calendar/disconnect", {
    method: "POST",
    body: "{}",
  });

export const getMentions = () => req<MentionsResponse>("/api/mentions");
export const runMentions = () => req<MentionRun>("/api/mentions/run", { method: "POST", body: "{}" });
export const saveMentionsConfig = (patch: Partial<MentionsConfig>) =>
  req<MentionsConfig>("/api/mentions/config", { method: "PATCH", body: JSON.stringify(patch) });
export const retryMention = (key: string) =>
  req<{ ok: boolean }>(`/api/mentions/threads/${encodeURIComponent(key)}/retry`, { method: "POST", body: "{}" });
export const getMentionLog = (key: string) =>
  req<{ log: string }>(`/api/mentions/threads/${encodeURIComponent(key)}/log`);

export const getProcesses = () => req<HubProcessesOverview>("/api/processes");
export const runProcess = (id: ManagedProcessId) =>
  req<MentionRun>(`/api/processes/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" });
export const saveProcessConfig = (
  id: ManagedProcessId,
  patch: { schedule?: Partial<ProcessScheduleConfig>; mentions?: Partial<MentionsConfig> }
) =>
  req<{ status: unknown; config: MentionsConfig }>(`/api/processes/${encodeURIComponent(id)}/config`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
export const switchProcessHost = (id: ManagedProcessId, hostId: string, force = false) =>
  req<HubProcessesOverview>(`/api/processes/${encodeURIComponent(id)}/host`, {
    method: "POST",
    body: JSON.stringify({ hostId, force }),
  });
export const retryProcessThread = (id: ManagedProcessId, key: string) =>
  req<{ ok: boolean }>(
    `/api/processes/${encodeURIComponent(id)}/threads/${encodeURIComponent(key)}/retry`,
    { method: "POST", body: "{}" }
  );
export const getProcessThreadLog = (id: ManagedProcessId, key: string) =>
  req<{ log: string }>(
    `/api/processes/${encodeURIComponent(id)}/threads/${encodeURIComponent(key)}/log`
  );
export const suspendRemoteHost = (id: string) =>
  req<{ ok: boolean; scheduled: boolean; alreadyScheduled?: boolean; hostname?: string }>(
    `/api/remotes/${encodeURIComponent(id)}/power`,
    { method: "POST", body: JSON.stringify({ action: "suspend" }) }
  );

export const getCredentials = () => req<HubCredentialsOverview>("/api/credentials");

export const saveHostCredential = (hostId: string, key: CredentialKey, value: string) =>
  req<CredentialStatus>(`/api/credentials/${encodeURIComponent(hostId)}/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });

export const testHostCredential = (hostId: string, key: CredentialKey) =>
  req<CredentialTestResult>(
    `/api/credentials/${encodeURIComponent(hostId)}/${encodeURIComponent(key)}/test`,
    { method: "POST", body: "{}" }
  );

export const copyCredential = (key: CredentialKey, fromHostId: string, toHostIds: string[]) =>
  req<{
    copied: string[];
    failed: { hostId: string; error: string }[];
    overview: HubCredentialsOverview;
  }>("/api/credentials/copy", {
    method: "POST",
    body: JSON.stringify({ key, fromHostId, toHostIds }),
  });

export const startGmailAuth = (open = true) =>
  req<{ url: string; redirectUri: string }>("/api/gmail/auth-url", {
    method: "POST",
    body: JSON.stringify({ open }),
  });
export const approvePrFromInbox = (
  itemId: string,
  text: string,
  force = false,
  opts: { prUrl?: string; keepPending?: boolean } = {}
) =>
  req<{ ok: boolean; url: string }>(`/api/inbox/${encodeURIComponent(itemId)}/approve`, {
    method: "POST",
    body: JSON.stringify({
      text,
      ...(force ? { force: true } : {}),
      ...(opts.prUrl ? { prUrl: opts.prUrl } : {}),
      ...(opts.keepPending ? { keepPending: true } : {}),
    }),
  });
export const notifyPrAuthor = (itemId: string, payload: { text?: string; reasons?: string[] }) =>
  req<{
    ok: boolean;
    sent: SentReply;
    recipient: { username: string; channel: string; authorLogin: string; authorName: string };
  }>(`/api/inbox/${encodeURIComponent(itemId)}/notify-author`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
export const postAllCandidates = () =>
  req<{ posted: string[]; failed: { id: string; error: string }[] }>("/api/autopilot/post-candidates", {
    method: "POST",
    body: "{}",
  });
export const postToAutopilot = (itemId: string) =>
  req<{ ok: boolean; did?: string[]; error?: string }>(`/api/inbox/${encodeURIComponent(itemId)}/autopilot`, {
    method: "POST",
    body: "{}",
  });
export const openMentionSession = (itemId: string) =>
  req<{ app: string; sessionId: string }>(`/api/inbox/${encodeURIComponent(itemId)}/session`, {
    method: "POST",
    body: "{}",
  });
export const getDispatchOptions = () => req<DispatchOptionsResponse>("/api/dispatch/options");

export const launchDispatchSession = (input: {
  hostId?: string;
  provider: DispatchProvider;
  environmentId: string;
  name?: string;
  prompt: string;
  url?: string;
  links?: string[];
  attachments?: DispatchAttachmentInput[];
}) =>
  req<{ ok: boolean; dispatch: DispatchRecord }>("/api/dispatch", {
    method: "POST",
    body: JSON.stringify(input),
  });

export const getRemotes = () => req<{ remotes: RemoteHostItem[] }>("/api/remotes");

export const addRemoteHost = (input: {
  id?: string;
  name: string;
  url: string;
  token: string;
  sshHost: string;
  enabled?: boolean;
}) =>
  req<{ remote: RemoteHostItem; remotes: RemoteHostItem[] }>("/api/remotes", {
    method: "POST",
    body: JSON.stringify(input),
  });

export const updateRemoteHost = (
  id: string,
  patch: { name?: string; url?: string; token?: string; sshHost?: string; enabled?: boolean }
) =>
  req<{ remote: RemoteHostItem; remotes: RemoteHostItem[] }>(
    `/api/remotes/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    }
  );

export const deleteRemoteHost = (id: string) =>
  req<{ ok: boolean; remotes: RemoteHostItem[] }>(`/api/remotes/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });

export const testRemoteHost = (input: { id?: string; url: string; token: string }) =>
  req<{
    ok: boolean;
    hostname?: string;
    platform?: string;
    sessionCount?: number;
    error?: string;
  }>("/api/remotes/test", {
    method: "POST",
    body: JSON.stringify(input),
  });

export const getMobileSetup = () => req<MobileSetupInfo>("/api/mobile/setup");

export const rotateMobileToken = () =>
  req<MobileSetupInfo>("/api/mobile/rotate-token", {
    method: "POST",
    body: "{}",
  });

export const attachDispatch = (tmuxSession: string) =>
  req<{ ok: boolean; app: string; tmuxSession: string }>(
    `/api/dispatches/${encodeURIComponent(tmuxSession)}/attach`,
    { method: "POST", body: "{}" }
  );

export const killDispatch = (tmuxSession: string) =>
  req<{ ok: boolean; tmuxSession: string }>(
    `/api/dispatches/${encodeURIComponent(tmuxSession)}/kill`,
    { method: "POST", body: "{}" }
  );

export const replyToDispatch = (tmuxSession: string, text: string) =>
  req<{ ok: boolean; tmuxSession: string; sentAt: string }>(
    `/api/dispatches/${encodeURIComponent(tmuxSession)}/reply`,
    { method: "POST", body: JSON.stringify({ text }) }
  );

export const respondToDispatchTrust = (tmuxSession: string, allow: boolean) =>
  req<{ ok: boolean; tmuxSession: string; action: "trusted" | "cancelled"; tmuxState: string }>(
    `/api/dispatches/${encodeURIComponent(tmuxSession)}/trust`,
    { method: "POST", body: JSON.stringify({ allow }) }
  );

export const answerDispatchPrompt = (
  tmuxSession: string,
  payload: {
    optionIndex?: number;
    optionIndices?: number[];
    customText?: string;
    cancel?: boolean;
  }
) =>
  req<{ ok: boolean; tmuxSession: string; answeredAt: string }>(
    `/api/dispatches/${encodeURIComponent(tmuxSession)}/answer`,
    { method: "POST", body: JSON.stringify(payload) }
  );
