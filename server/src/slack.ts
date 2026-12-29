import { resolveCredentialValue } from "./credentials.js";

// Priority: ~/.agent-board/credentials.json → SLACK_USER_TOKEN (server/.env) → macOS Keychain.
async function userToken(): Promise<string> {
  return resolveCredentialValue("SLACK_USER_TOKEN");
}

export async function slackConfigured(): Promise<boolean> {
  return (await userToken()) !== "";
}

export interface SlackTarget {
  workspace: string;
  channel: string;
  threadTs: string;
}

// A permalink names the message to answer. Inside a thread it carries thread_ts; a channel
// message starts a thread under itself; in a DM the reply goes to the conversation, as you
// would answer it by hand.
export function targetOf(permalink: string): SlackTarget | null {
  let u: URL;
  try {
    u = new URL(permalink);
  } catch {
    return null;
  }
  const m = u.pathname.match(/^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})$/i);
  if (m === null || !u.hostname.endsWith(".slack.com")) return null;
  const [, channel, sec, micro] = m;
  const inThread = u.searchParams.get("thread_ts") ?? "";
  const isDm = channel.startsWith("D");
  const threadTs = inThread !== "" ? inThread : isDm ? "" : `${sec}.${micro}`;
  return { workspace: u.hostname, channel, threadTs };
}

export interface Sent {
  at: string;
  text: string;
  permalink: string;
}

export interface SlackDmPeer {
  channel: string;
  userId: string;
  username: string;
  realName?: string;
  email?: string;
}

export interface ResolvedSlackDm {
  channel: string;
  userId: string;
  username: string;
  workspace: string;
}

let authInfoCache: { token: string; workspace: string; userId: string } | null = null;

async function slackAuthInfo(token: string): Promise<{ workspace: string; userId: string }> {
  if (authInfoCache !== null && authInfoCache.token === token) {
    return { workspace: authInfoCache.workspace, userId: authInfoCache.userId };
  }
  try {
    const r = await fetch("https://slack.com/api/auth.test", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { ok?: boolean; url?: string; user_id?: string };
    if (body.ok && typeof body.url === "string") {
      const workspace = new URL(body.url).hostname;
      const userId = typeof body.user_id === "string" ? body.user_id : "";
      authInfoCache = { token, workspace, userId };
      return { workspace, userId };
    }
  } catch {
    // Fallback below if auth.test fails.
  }
  return { workspace: "slack.com", userId: "" };
}

export async function sendReply(target: SlackTarget, text: string): Promise<Sent> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const r = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      channel: target.channel,
      text,
      ...(target.threadTs !== "" ? { thread_ts: target.threadTs } : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await r.json()) as { ok: boolean; error?: string; ts?: string };
  if (!body.ok || body.ts === undefined) throw new Error(`Slack: ${body.error ?? r.status}`);
  const id = body.ts.replace(".", "");
  const thread = target.threadTs !== "" ? `?thread_ts=${target.threadTs}&cid=${target.channel}` : "";
  const workspace = target.workspace || (await slackAuthInfo(token)).workspace;
  return {
    at: new Date().toISOString(),
    text,
    permalink: `https://${workspace}/archives/${target.channel}/p${id}${thread}`,
  };
}

export async function sendDmToChannel(channel: string, text: string, workspace = ""): Promise<Sent> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const ws = workspace || (await slackAuthInfo(token)).workspace;
  return sendReply({ workspace: ws, channel, threadTs: "" }, text);
}

function normalizeHandle(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "")
    .trim();
}

function nameTokensOf(name: string): string[] {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function stripSeparators(s: string): string {
  return s.replace(/[._-]+/g, "");
}

// Pure matcher for selecting a single unambiguous Slack DM peer from candidate peers.
export function matchSlackDmPeer(
  peers: readonly SlackDmPeer[],
  author: { login: string; name?: string; email?: string }
): SlackDmPeer | null {
  const login = normalizeHandle(author.login);
  const loginCompact = stripSeparators(login);
  const email = (author.email ?? "").trim().toLowerCase();
  const emailLocal = email.includes("@") ? normalizeHandle(email.split("@")[0]) : "";
  const tokens = nameTokensOf(author.name ?? "");
  const first = tokens[0] ?? "";
  const last = tokens.length > 1 ? tokens[tokens.length - 1] : "";
  const joinedFull = tokens.join("");
  const dottedFull = tokens.length >= 2 ? `${first}.${last}` : "";

  let bestScore = 0;
  let bestPeers: SlackDmPeer[] = [];

  for (const peer of peers) {
    const uname = normalizeHandle(peer.username);
    const unameCompact = stripSeparators(uname);
    const rnameTokens = nameTokensOf(peer.realName ?? "");
    const pEmail = (peer.email ?? "").trim().toLowerCase();
    let score = 0;

    if (email !== "" && pEmail !== "" && email === pEmail) score = Math.max(score, 120);
    if (login !== "" && (uname === login || unameCompact === loginCompact)) score = Math.max(score, 110);
    if (dottedFull !== "" && uname === dottedFull) score = Math.max(score, 105);
    if (joinedFull.length >= 4 && unameCompact === joinedFull) score = Math.max(score, 100);
    if (emailLocal.length >= 3 && uname === emailLocal) score = Math.max(score, 95);
    if (tokens.length >= 2 && rnameTokens.length >= 2 && tokens.every((t) => rnameTokens.includes(t))) {
      score = Math.max(score, 95);
    }
    if (first.length >= 3 && uname === first) score = Math.max(score, 85);
    if (first.length >= 3 && last.length >= 2 && unameCompact === `${first[0]}${last}`) score = Math.max(score, 85);
    if (first.length >= 3 && last.length >= 2 && unameCompact === `${first}${last[0]}`) score = Math.max(score, 85);
    if (loginCompact.length >= 4 && unameCompact.length >= 4 && (loginCompact.includes(unameCompact) || unameCompact.includes(loginCompact))) {
      score = Math.max(score, 75);
    }
    if (first.length >= 4 && unameCompact.length >= 4 && unameCompact.startsWith(first)) {
      score = Math.max(score, 65);
    }
    if (last.length >= 4 && uname === last) {
      score = Math.max(score, 55);
    }

    if (score === 0) continue;
    if (score > bestScore) {
      bestScore = score;
      bestPeers = [peer];
    } else if (score === bestScore) {
      if (!bestPeers.some((p) => p.channel === peer.channel)) bestPeers.push(peer);
    }
  }

  return bestPeers.length === 1 ? bestPeers[0] : null;
}

async function searchSinglePage(token: string, query: string, count = 20): Promise<SlackMatch[]> {
  const qs = new URLSearchParams({
    query,
    sort: "timestamp",
    sort_dir: "desc",
    count: String(count),
    page: "1",
  });
  const r = await fetch(`https://slack.com/api/search.messages?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json()) as {
    ok: boolean;
    error?: string;
    messages?: { matches?: RawMatch[] };
  };
  if (!body.ok) return [];
  const out: SlackMatch[] = [];
  for (const m of body.messages?.matches ?? []) {
    if (!m.ts || !m.permalink || !m.channel?.id) continue;
    out.push({
      ts: m.ts,
      text: m.text ?? "",
      user: m.user ?? "",
      username: m.username ?? "",
      bot: m.bot_id !== undefined || m.subtype === "bot_message",
      permalink: m.permalink,
      channel: { id: m.channel.id, name: m.channel.name ?? "" },
    });
  }
  return out;
}

async function openDmViaApi(token: string, userId: string): Promise<string | null> {
  try {
    const r = await fetch("https://slack.com/api/conversations.open", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ users: userId }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as { ok?: boolean; channel?: { id?: string } };
    return body.ok && typeof body.channel?.id === "string" ? body.channel.id : null;
  } catch {
    return null;
  }
}

async function lookupViaUsersApi(
  token: string,
  author: { login: string; name?: string; email?: string },
  selfUserId: string,
  ignored: Set<string>
): Promise<{ userId: string; username: string; channel: string } | null> {
  const email = (author.email ?? "").trim();
  if (email !== "") {
    try {
      const qs = new URLSearchParams({ email });
      const r = await fetch(`https://slack.com/api/users.lookupByEmail?${qs}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await r.json()) as {
        ok?: boolean;
        user?: { id?: string; name?: string; deleted?: boolean; is_bot?: boolean };
      };
      if (body.ok && body.user?.id && !body.user.deleted && !body.user.is_bot && body.user.id !== selfUserId) {
        const ch = await openDmViaApi(token, body.user.id);
        if (ch !== null) return { userId: body.user.id, username: body.user.name ?? author.login, channel: ch };
      }
    } catch {
      // Fall through to users.list / search.messages.
    }
  }
  try {
    const r = await fetch("https://slack.com/api/users.list?limit=500", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await r.json()) as {
      ok?: boolean;
      members?: {
        id?: string;
        name?: string;
        real_name?: string;
        deleted?: boolean;
        is_bot?: boolean;
        profile?: { display_name?: string; real_name?: string; email?: string };
      }[];
    };
    if (!body.ok || !Array.isArray(body.members)) return null;
    const peers: SlackDmPeer[] = [];
    for (const u of body.members) {
      if (!u.id || u.deleted || u.is_bot || u.id === selfUserId || u.id === "USLACKBOT") continue;
      const uname = u.name ?? u.profile?.display_name ?? "";
      if (ignored.has(u.id.toLowerCase()) || ignored.has(uname.toLowerCase())) continue;
      peers.push({
        channel: u.id,
        userId: u.id,
        username: uname,
        realName: u.profile?.real_name || u.real_name || "",
        email: u.profile?.email || "",
      });
    }
    const hit = matchSlackDmPeer(peers, author);
    if (hit === null) return null;
    const ch = await openDmViaApi(token, hit.userId);
    if (ch === null) return null;
    return { userId: hit.userId, username: hit.username, channel: ch };
  } catch {
    return null;
  }
}

// Resolves a PR author's 1-on-1 Slack DM channel. Works with only `search:read` (matching
// existing DM history) and automatically uses `users:read`/`im:write` if the token has them.
export async function resolveSlackDmForAuthor(opts: {
  login: string;
  name?: string;
  email?: string;
  selfUserId?: string;
  ignoredUsers?: string[];
  preferredChannel?: string;
  preferredUsername?: string;
}): Promise<ResolvedSlackDm | null> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const info = await slackAuthInfo(token);
  const selfId = (opts.selfUserId || info.userId || "").trim();
  const ignored = new Set((opts.ignoredUsers ?? []).map((u) => u.toLowerCase()));

  if (
    opts.preferredChannel &&
    opts.preferredChannel.startsWith("D") &&
    opts.preferredUsername &&
    !ignored.has(opts.preferredUsername.toLowerCase())
  ) {
    return {
      channel: opts.preferredChannel,
      userId: "",
      username: opts.preferredUsername,
      workspace: info.workspace,
    };
  }

  const viaUsers = await lookupViaUsersApi(token, opts, selfId, ignored);
  if (viaUsers !== null) {
    return { ...viaUsers, workspace: info.workspace };
  }

  const discovered = new Map<string, SlackDmPeer>();
  const collect = (matches: SlackMatch[]) => {
    for (const m of matches) {
      if (!m.channel.id.startsWith("D")) continue;
      if (m.bot || m.user === "" || m.user === selfId) continue;
      if (selfId !== "" && m.channel.name === selfId) continue;
      if (ignored.has(m.user.toLowerCase()) || ignored.has(m.username.toLowerCase())) continue;
      if (!discovered.has(m.channel.id)) {
        discovered.set(m.channel.id, {
          channel: m.channel.id,
          userId: m.user,
          username: m.username,
        });
      }
    }
  };

  const candidates: string[] = [];
  const addCandidate = (v: string) => {
    const clean = normalizeHandle(v);
    if (clean.length >= 3 && !candidates.includes(clean)) candidates.push(clean);
  };
  addCandidate(opts.login);
  if (opts.email && opts.email.includes("@")) addCandidate(opts.email.split("@")[0]);
  const tokens = nameTokensOf(opts.name ?? "");
  if (tokens.length >= 2) {
    addCandidate(`${tokens[0]}.${tokens[tokens.length - 1]}`);
    addCandidate(`${tokens[0]}${tokens[tokens.length - 1]}`);
  }
  for (const t of tokens) addCandidate(t);

  for (const cand of candidates.slice(0, 5)) {
    const hits = await searchSinglePage(token, `is:dm from:${cand}`, 15);
    collect(hits);
    const matched = matchSlackDmPeer([...discovered.values()], opts);
    if (matched !== null) {
      return {
        channel: matched.channel,
        userId: matched.userId,
        username: matched.username,
        workspace: info.workspace,
      };
    }
  }

  // Fallback: scan recent 1-on-1 DMs and full-name mentions inside DMs.
  const recentDms = await searchSinglePage(token, "is:dm", 100);
  collect(recentDms);
  if (tokens.length >= 2 && (opts.name ?? "").trim() !== "") {
    const byName = await searchSinglePage(token, `"${opts.name!.trim()}"`, 20);
    collect(byName);
  }

  const matched = matchSlackDmPeer([...discovered.values()], opts);
  if (matched === null) return null;
  return {
    channel: matched.channel,
    userId: matched.userId,
    username: matched.username,
    workspace: info.workspace,
  };
}

// reactions.get needs reactions:read; without it Slack answers missing_scope and the caller
// falls back to replies only.
export async function myReaction(channel: string, ts: string, userId: string): Promise<boolean> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const qs = new URLSearchParams({ channel, timestamp: ts, full: "true" });
  const r = await fetch(`https://slack.com/api/reactions.get?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await r.json()) as {
    ok: boolean;
    error?: string;
    needed?: string;
    message?: { reactions?: { users?: string[] }[] };
  };
  if (!body.ok) {
    if (body.error === "message_not_found") return false;
    throw new Error(`Slack: ${body.error ?? r.status}${body.needed ? ` (falta ${body.needed})` : ""}`);
  }
  return (body.message?.reactions ?? []).some((x) => (x.users ?? []).includes(userId));
}

export interface SlackMatch {
  ts: string;
  text: string;
  user: string;
  username: string;
  bot: boolean;
  permalink: string;
  channel: { id: string; name: string };
}

interface RawMatch {
  ts?: string;
  text?: string;
  user?: string;
  username?: string;
  bot_id?: string;
  subtype?: string;
  permalink?: string;
  channel?: { id?: string; name?: string };
}

const SEARCH_PAGE = 100;
const SEARCH_MAX_PAGES = 3;

// search.messages needs the search:read user scope; without it Slack answers missing_scope.
export async function searchMessages(query: string): Promise<SlackMatch[]> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const out: SlackMatch[] = [];
  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const qs = new URLSearchParams({
      query,
      sort: "timestamp",
      sort_dir: "desc",
      count: String(SEARCH_PAGE),
      page: String(page),
    });
    const r = await fetch(`https://slack.com/api/search.messages?${qs}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await r.json()) as {
      ok: boolean;
      error?: string;
      needed?: string;
      messages?: { matches?: RawMatch[]; paging?: { pages?: number } };
    };
    if (!body.ok) throw new Error(`Slack: ${body.error ?? r.status}${body.needed ? ` (falta ${body.needed})` : ""}`);
    for (const m of body.messages?.matches ?? []) {
      if (!m.ts || !m.permalink || !m.channel?.id) continue;
      out.push({
        ts: m.ts,
        text: m.text ?? "",
        user: m.user ?? "",
        username: m.username ?? "",
        bot: m.bot_id !== undefined || m.subtype === "bot_message",
        permalink: m.permalink,
        channel: { id: m.channel.id, name: m.channel.name ?? "" },
      });
    }
    if (page >= (body.messages?.paging?.pages ?? 1)) break;
  }
  return out;
}

// Single-page recent channel search using the existing search:read scope (works for public,
// private, and group-DM channels via <#CHANNEL_ID>). Used to detect third-party follow-up
// replies in tracked threads without polling multi-page channel histories.
export async function searchChannelMessages(
  channelId: string,
  afterDate: string,
  count = 50
): Promise<SlackMatch[]> {
  const token = await userToken();
  if (token === "") throw new Error("Falta el token de Slack (SLACK_USER_TOKEN o el Llavero)");
  const qs = new URLSearchParams({
    query: `in:<#${channelId}> after:${afterDate}`,
    sort: "timestamp",
    sort_dir: "desc",
    count: String(Math.max(1, Math.min(100, Math.round(count)))),
    page: "1",
  });
  const r = await fetch(`https://slack.com/api/search.messages?${qs}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json()) as {
    ok: boolean;
    error?: string;
    needed?: string;
    messages?: { matches?: RawMatch[] };
  };
  if (!body.ok) throw new Error(`Slack: ${body.error ?? r.status}${body.needed ? ` (falta ${body.needed})` : ""}`);
  const out: SlackMatch[] = [];
  for (const m of body.messages?.matches ?? []) {
    if (!m.ts || !m.permalink || !m.channel?.id) continue;
    out.push({
      ts: m.ts,
      text: m.text ?? "",
      user: m.user ?? "",
      username: m.username ?? "",
      bot: m.bot_id !== undefined || m.subtype === "bot_message",
      permalink: m.permalink,
      channel: { id: m.channel.id, name: m.channel.name ?? "" },
    });
  }
  return out;
}
