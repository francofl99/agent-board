export type LiveStatus = "working" | "waiting_input" | "idle" | "ended";
export type Provider = "claude" | "codex" | "antigravity" | "opencode";
export type Client = "cli" | "desktop" | "";

export interface PendingQuestionOption {
  label: string;
  description?: string;
}

export interface PendingQuestionItem {
  header?: string;
  question: string;
  multiSelect: boolean;
  options: PendingQuestionOption[];
}

export interface PendingQuestion {
  toolUseId?: string;
  kind: "ask_user" | "prompt";
  questions: PendingQuestionItem[];
  activeIndex?: number;
  allowCustom: boolean;
  at?: string;
}

export interface Session {
  id: string;
  name: string;
  processName: string;
  provider: Provider;
  client: Client;
  liveStatus: LiveStatus;
  waitingReason?: string;
  pid: number | null;
  projectPath: string | null;
  projectSlug: string;
  gitBranch: string | null;
  model: string;
  messageCount: number;
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  startedAt: string;
  lastActivity: string;
  pullRequests: string[];
  running: { id: string; name: string; kind: "agent" | "background"; startedAt: string }[];
  pendingQuestion?: PendingQuestion | null;
  preview: string;
  recentMessages: { role: string; text: string }[];
  filePath: string;
  group: string;
  notes: string;
  dismissed: boolean;
  dismissedAt: string;
  tmuxSession?: string;
  inboxProcess?: ManagedProcessId;
  hostId?: string;
  hostName?: string;
  sshHost?: string;
}

export interface RemoteHostStatus {
  id: string;
  name: string;
  url: string;
  sshHost: string;
  enabled: boolean;
  online: boolean;
  sessionCount: number;
  error?: string;
  lastOkAt?: string;
}

export interface RemoteActiveProcessesInfo {
  assigned: { id: ManagedProcessId; name: string }[];
  enabled: { id: ManagedProcessId; name: string }[];
  running: { id: ManagedProcessId; name: string }[];
}

export interface RemoteHostItem {
  id: string;
  name: string;
  url: string;
  token: string;
  hasToken: boolean;
  sshHost: string;
  enabled: boolean;
  status: RemoteHostStatus;
  activeProcesses?: RemoteActiveProcessesInfo;
}

export interface FleetResponse {
  sessions: Session[];
  scannedAt: string;
  paths: { path: string; found: number }[];
  groups: string[];
  dispatches?: DispatchRecord[];
  remotes?: RemoteHostStatus[];
  refreshMs: number;
}

export interface TimelineQuestionItem {
  header?: string;
  question: string;
  options?: string[];
  answer?: string;
}

export interface TimelineEvent {
  at: string;
  kind: "prompt" | "assistant" | "tool";
  text: string;
  meta: string;
  qa?: TimelineQuestionItem[];
}

export interface OpenOption {
  target: string;
  label: string;
  hint: string;
}

export interface DetailResponse {
  session: Session;
  timeline: TimelineEvent[];
  totalEvents: number;
  files: string[];
  prs: string[];
  openOptions: OpenOption[];
  defaultTarget: string;
}

export interface Theme {
  id: string;
  name: string;
  desc: string;
  fonts: string;
  source: "built-in" | "file";
  scheme: "dark" | "light";
  tokens: Record<string, string>;
}

export interface Settings {
  claudeProjectsDir: string;
  claudeSessionsDir: string;
  codexDir: string;
  codexIndexFile: string;
  antigravityDir: string;
  refreshMs: number;
  fleetWindowHours: number;
  timeWindowDays: number;
  timeGapMinutes: number;
  port: number;
}

export type InboxSource = "pr" | "jira" | "slack" | "mail" | "alert" | "note";
export type InboxPriority = "red" | "orange" | "green" | "info";
export type InboxStatus = "pending" | "done" | "dismissed" | "snoozed";

export interface InboxAction {
  kind: string;
  label: string;
  target: string;
  text: string;
  hash: string;
}

export interface LinkedPr {
  repo: string;
  number: number;
  url: string;
  approved?: { at: string; url: string; text: string };
}

export interface InboxItem {
  id: string;
  label: string;
  source: InboxSource;
  priority: InboxPriority;
  now: boolean;
  title: string;
  hint: string;
  where: string;
  who: string;
  since: string;
  url: string;
  fingerprint: string;
  summary: string;
  suggestion: string;
  findings: { severity: string; location: string; text: string }[];
  action: InboxAction | null;
  executed: { at: string; result: string } | null;
  // "autopilot" = a Jira issue labelled Claude; the routine says whether /jira-autopilot would take it.
  group?: "autopilot";
  autopilot?: { ready: boolean; reason: string };
  mention?: MentionAnalysis;
  status: InboxStatus;
  approved: boolean;
  approvedText: string;
  pinned: boolean;
  remindAt: string;
  noteText: string;
  canSend: boolean;
  canApprove: boolean;
  linkedPr?: LinkedPr | null;
  sent: SentReply | null;
  processId?: ManagedProcessId;
  hostId?: string;
  hostName?: string;
}

export interface SentReply {
  at: string;
  text: string;
  permalink: string;
}

export interface InboxResponse {
  report: {
    generatedAt: string | null;
    nextRunAt: string | null;
    sourcesDown: { source: string; error: string }[];
    notes: Partial<Record<InboxSource | "autopilot", string>>;
  };
  items: InboxItem[];
}

export type TimeProvider = Provider | "manual" | "calendar";

export interface TimeEntry {
  id: string;
  sessionId: string | null;
  kind: "auto" | "manual";
  provider: TimeProvider;
  title: string;
  originalTitle: string;
  project: string;
  originalProject: string;
  gitBranch: string | null;
  model: string;
  tags: string[];
  notes: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  originalStartMs: number;
  originalEndMs: number;
  date: string;
  edited: boolean;
  hidden: boolean;
  live: boolean;
  costUsd: number;
  hostId?: string;
  hostName?: string;
}

export interface TimeSessionSummary {
  sessionId: string;
  provider: TimeProvider;
  title: string;
  originalTitle: string;
  project: string;
  originalProject: string;
  gitBranch: string | null;
  model: string;
  tags: string[];
  notes: string;
  totalMs: number;
  blockCount: number;
  firstStartMs: number;
  lastEndMs: number;
  costUsd: number;
  edited: boolean;
  hidden: boolean;
  live: boolean;
  entries: TimeEntry[];
  hostId?: string;
  hostName?: string;
}

export interface DailyBucket {
  date: string;
  totalMs: number;
  wallClockMs: number;
  byProject: Record<string, number>;
}

export interface ProjectBreakdown {
  project: string;
  totalMs: number;
  wallClockMs: number;
  share: number;
  sessionCount: number;
  entryCount: number;
  costUsd: number;
}

export interface ProviderBreakdown {
  provider: TimeProvider;
  totalMs: number;
  sessionCount: number;
  entryCount: number;
  costUsd: number;
}

export interface TagBreakdown {
  tag: string;
  totalMs: number;
  entryCount: number;
}

export interface CalendarTimeSummary {
  configured: boolean;
  connected: boolean;
  accountEmail: string;
  eventCount: number;
  lastSyncAt: string | null;
  syncing: boolean;
  error: string;
}

export interface CalendarStatus extends CalendarTimeSummary {
  clientId: string;
  hasClientSecret: boolean;
  calendarId: string;
  defaultProject: string;
  historyDays: number;
  autoSyncMinutes: number;
  redirectUri: string;
  connectedAt: string;
}

export interface CalendarConfigPatch {
  credentialsJson?: string;
  clientId?: string;
  clientSecret?: string;
  clearClientSecret?: boolean;
  calendarId?: string;
  defaultProject?: string;
  historyDays?: number;
  autoSyncMinutes?: number;
}

export interface TimeReport {
  range: { from: string; to: string; fromMs: number; toMs: number };
  summary: {
    totalMs: number;
    wallClockMs: number;
    overlapMs: number;
    parallelism: number;
    entryCount: number;
    sessionCount: number;
    projectCount: number;
    activeDays: number;
    totalCostUsd: number;
    activeNowCount: number;
    hiddenCount: number;
  };
  daily: DailyBucket[];
  byProject: ProjectBreakdown[];
  byProvider: ProviderBreakdown[];
  byTag: TagBreakdown[];
  entries: TimeEntry[];
  sessions: TimeSessionSummary[];
  facets: {
    projects: string[];
    tags: string[];
    providers: TimeProvider[];
  };
  meta: {
    windowDays: number;
    maxRangeDays: number;
    gapMinutes: number;
    cachedFiles: number;
    scannedAt: string;
    calendar: CalendarTimeSummary;
    remotes?: RemoteHostStatus[];
  };
}

export interface TimeQueryParams {
  from?: string;
  to?: string;
  gap?: number;
  project?: string;
  provider?: string;
  tag?: string;
  q?: string;
  includeHidden?: boolean;
}

export interface SessionOverridePatch {
  title?: string | null;
  project?: string | null;
  tags?: string[] | null;
  notes?: string | null;
  hidden?: boolean | null;
  reset?: boolean;
}

export interface EntryOverridePatch {
  title?: string | null;
  project?: string | null;
  tags?: string[] | null;
  notes?: string | null;
  startMs?: number | null;
  endMs?: number | null;
  hidden?: boolean | null;
  reset?: boolean;
}

export interface ManualEntryInput {
  title: string;
  project: string;
  tags: string[];
  notes: string;
  startMs: number;
  endMs: number;
}

export type MentionThreadStatus = "queued" | "running" | "done" | "failed";

export interface MentionAnalysis {
  status: MentionThreadStatus;
  sessionId: string;
  startedAt: string;
  finishedAt: string;
  error: string;
  canApprove?: boolean;
  gateReasons?: string[];
  canPost?: boolean;
}

export interface MentionsConfig {
  enabled: boolean;
  intervalSec: number;
  lookbackHours: number;
  userId: string;
  cwd: string;
  claudeBin: string;
  model: string;
  maxConcurrent: number;
  maxBudgetUsd: number;
  fromHour: number;
  toHour: number;
  weekdaysOnly: boolean;
  ignoredChannels: string[];
  ignoredUsers: string[];
  includeDms?: boolean;
  maxDailyUsd: number;
  sessionTimeoutMin: number;
  allowedTools: string[];
  disallowedTools: string[];
  extraInstructions: string;
  prReviewEnabled: boolean;
  prReviewRequestedEnabled?: boolean;
  prMaxReviewsPerTick?: number;
  prRepoOwner: string;
  prBaseBranch?: string;
  prApproveAuthors: string[];
  prReviewSkill: string;
  prReviewAddDirs: string[];
  prMaxLinksPerMessage: number;
  issueReviewEnabled: boolean;
  issueIntervalMin: number;
  issueQuery: string;
  issueAddDirs: string[];
  mirrorBin: string;
  mirrorUserId?: string;
  mirrorUpdatesEnabled?: boolean;
  mirrorDueWindowDays?: number;
  mailLookbackDays?: number;
  mailIgnoredSenders?: string[];
}

export interface MentionThread {
  key: string;
  channel: string;
  channelName: string;
  threadTs: string;
  mentionTs: string;
  permalink: string;
  who: string;
  text: string;
  status: MentionThreadStatus;
  queuedAt: string;
  startedAt: string;
  finishedAt: string;
  sessionId: string;
  costUsd: number;
  error: string;
  result: { title: string; priority: InboxPriority } | null;
}

export interface MentionRun {
  at: string;
  process?: ManagedProcessId;
  trigger: "auto" | "manual" | "session";
  durationMs: number;
  found: number;
  queued: string[];
  updated: string[];
  skipped: { key: string; reason: string }[];
  launched: string[];
  finished: { key: string; status: MentionThreadStatus; error?: string }[];
  error: string;
}

export type ManagedProcessId = "slack" | "prs" | "mirror" | "mail" | "notes";

export interface ProcessScheduleConfig {
  enabled: boolean;
  intervalSec: number;
  fromHour: number;
  toHour: number;
  days: number[];
}

export interface PreflightCheck {
  id: string;
  label: string;
  ok: boolean;
  severity: "error" | "warn";
  detail: string;
}

export interface ProcessPreflight {
  ok: boolean;
  checks: PreflightCheck[];
}

export interface HubHostInfo {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  platform: string;
  hostname: string;
  error?: string;
  hostSpentToday: number;
  maxDailyUsd: number;
  runningTotal: number;
  preflight?: Record<ManagedProcessId, ProcessPreflight>;
}

export interface HubProcessView {
  id: ManagedProcessId;
  name: string;
  shortName: string;
  description: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  hostError?: string;
  configured: boolean;
  preflight: ProcessPreflight;
  schedule: ProcessScheduleConfig;
  config: MentionsConfig;
  paused: boolean;
  inSchedule: boolean;
  ticking: boolean;
  lastTickAt: string;
  nextTickAt: string;
  running: number;
  queued: number;
  spentToday: number;
  hostSpentToday: number;
  threads: MentionThread[];
  runs: MentionRun[];
}

export interface ExternalProcessView {
  id: "triage";
  name: string;
  description: string;
  mode: "external";
  hostId: "local";
  hostName: string;
  generatedAt: string | null;
  nextRunAt: string | null;
  itemCount: number;
  sourcesDown: { source: string; error: string }[];
}

export interface HubProcessesOverview {
  hosts: HubHostInfo[];
  processes: HubProcessView[];
  external: ExternalProcessView[];
}

export interface MentionsResponse {
  configured: boolean;
  config: MentionsConfig;
  paused: boolean;
  inHours: boolean;
  ticking: boolean;
  lastTickAt: string;
  nextTickAt: string;
  running: number;
  queued: number;
  spentToday: number;
  threads: MentionThread[];
  runs: MentionRun[];
}

export type DispatchProvider = "antigravity" | "claude" | "codex";

export type TmuxDispatchState = "running" | "needs_trust" | "finished" | "ended";

export interface DispatchEnvironment {
  id: string;
  provider: DispatchProvider;
  name: string;
  cwd: string;
  additionalDirs: string[];
  meta?: {
    model?: string;
    effort?: string;
    branch?: string;
    projectId?: string;
    lastUsedAt?: number;
    cliTrusted?: boolean;
  };
}

export interface DispatchProviderInfo {
  id: DispatchProvider;
  label: string;
  available: boolean;
  binary: string;
  environments: DispatchEnvironment[];
}

export interface DispatchAttachmentInput {
  name: string;
  mimeType?: string;
  dataBase64: string;
}

export interface DispatchRecord {
  id: string;
  at: string;
  provider: DispatchProvider;
  environmentId: string;
  environmentName: string;
  name?: string;
  cwd: string;
  tmuxSession: string;
  promptPreview: string;
  url: string;
  links?: string[];
  attachments?: string[];
  alive?: boolean;
  tmuxState?: TmuxDispatchState;
  paneSnippet?: string;
  hostId?: string;
  hostName?: string;
}

export interface DispatchHostOptions {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  error?: string;
  tmuxAvailable: boolean;
  providers: DispatchProviderInfo[];
  recent: DispatchRecord[];
}

export interface DispatchOptionsResponse {
  providers: DispatchProviderInfo[];
  tmuxAvailable: boolean;
  recent: DispatchRecord[];
  hosts?: DispatchHostOptions[];
}

export interface MobileSetupInfo {
  token: string;
  dnsName: string;
  tailscalePort: number;
  serveActive: boolean;
  shareUrl: string;
  serveCommand: string;
  pairUrl: string;
}

export type CredentialKey =
  | "SLACK_USER_TOKEN"
  | "MIRROR_TOKEN"
  | "GMAIL_OAUTH_JSON"
  | "GH_TOKEN"
  | "NOTION_TOKEN"
  | "SUMMARY_API_KEY";
export type CredentialSource = "store" | "env" | "file" | "keychain" | "cli" | "none";

export interface CredentialMeta {
  key: CredentialKey;
  label: string;
  provider: string;
  description: string;
  placeholder: string;
  optional: boolean;
  testable: boolean;
}

export interface CredentialStatus extends CredentialMeta {
  configured: boolean;
  source: CredentialSource;
  sourceLabel: string;
  masked: string;
  fingerprint: string;
  copyable: boolean;
  hasStoreOverride: boolean;
  updatedAt: string;
}

export interface HubCredentialsHost {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  hostname: string;
  platform: string;
  error?: string;
  credentials: CredentialStatus[];
}

export interface HubCredentialsOverview {
  catalog: CredentialMeta[];
  hosts: HubCredentialsHost[];
}

export interface CredentialTestResult {
  ok: boolean;
  detail: string;
}
