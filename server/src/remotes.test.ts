import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import type { RemoteHostConfig } from "./config.js";
import { remoteDefaultTarget, remoteOptionsFor } from "./open.js";
import {
  decodeRemoteId,
  encodeRemoteId,
  fetchRemoteDetail,
  fetchRemoteDispatchOptions,
  fetchRemoteFleet,
  fetchRemoteSessionHistory,
  fetchRemoteTimeEntries,
  maskRemote,
  proxyRemoteDispatchAction,
  proxyRemoteDispatchLaunch,
  proxyRemoteSessionResume,
  proxyRemoteSessionUser,
  sanitizeRemoteId,
  testRemoteConnection,
  triggerRemotePowerAction,
  validateRemoteUrl,
} from "./remotes.js";

test("encodeRemoteId and decodeRemoteId handle IDs with colons", () => {
  const encoded = encodeRemoteId("pop-os", "abc-123:1700000000000");
  assert.equal(encoded, "remote:pop-os:abc-123:1700000000000");
  assert.deepEqual(decodeRemoteId(encoded), {
    remoteId: "pop-os",
    rawId: "abc-123:1700000000000",
  });
  assert.equal(decodeRemoteId("abc-123"), null);
  assert.equal(decodeRemoteId("remote:"), null);
  assert.equal(decodeRemoteId("remote:pop-os:"), null);
});

test("sanitizeRemoteId, validateRemoteUrl, and maskRemote", () => {
  assert.equal(sanitizeRemoteId(" Pop OS Server #1 "), "pop-os-server-1");
  assert.equal(
    validateRemoteUrl("https://pop-os.tailc38b5d.ts.net:8443/"),
    "https://pop-os.tailc38b5d.ts.net:8443"
  );
  assert.throws(() => validateRemoteUrl("ftp://pop-os"));
  assert.throws(() => validateRemoteUrl("not-a-url"));

  const masked = maskRemote({
    id: "pop-os",
    name: "pop-os",
    url: "https://pop-os.ts.net:8443",
    token: "secret-token",
    sshHost: "franco@pop-os",
    enabled: true,
  });
  assert.equal(masked.hasToken, true);
  assert.equal(masked.token, "••••••••");
});

test("remoteOptionsFor returns SSH options only when sshHost is configured", () => {
  assert.deepEqual(remoteOptionsFor("antigravity", "s1", "", "/home/u/proj"), []);
  assert.equal(remoteDefaultTarget("antigravity", ""), "");

  const opts = remoteOptionsFor("antigravity", "s1", "franco@pop-os", "/home/u/proj");
  assert.equal(opts.length, 2);
  assert.equal(opts[0].target, "ssh-antigravity-cli");
  assert.equal(opts[1].target, "ssh-shell");
  assert.equal(remoteDefaultTarget("antigravity", "franco@pop-os"), "ssh-antigravity-cli");
  assert.equal(remoteDefaultTarget("claude", "franco@pop-os"), "ssh-claude-cli");
  assert.equal(remoteDefaultTarget("codex", "franco@pop-os"), "ssh-codex-cli");
});

async function startMockNode(token: string) {
  const requests: { method: string; url: string; body?: any }[] = [];

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });

    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "application/json");

    if (u.pathname === "/api/node/info") {
      res.end(
        JSON.stringify({
          hostname: "pop-os",
          platform: "linux",
          nodeMode: true,
          tailscaleDnsName: "pop-os.tail.ts.net",
          timeWindowDays: 30,
        })
      );
      return;
    }

    if (u.pathname === "/api/fleet") {
      res.end(
        JSON.stringify({
          sessions: [
            {
              id: "agy-1",
              provider: "antigravity",
              client: "cli",
              status: "waiting_user",
              projectSlug: "agent-board",
              projectPath: "/home/franco/Projects/agent-board",
              gitBranch: "main",
              title: "Remote work",
              preview: "Done",
              lastMessage: "Done",
              lastMessageRole: "assistant",
              pullRequests: [],
              running: [],
              model: "gemini-pro",
              tokensOut: 100,
              tokensIn: 500,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              startedAt: "2026-12-18T19:00:00.000Z",
              recentMessages: [{ role: "assistant", text: "Done" }],
              scheduledTask: "",
              syncKey: "agy-1",
              messageCount: 2,
              lastActivity: "2026-12-18T19:10:00.000Z",
              sizeBytes: 1200,
              active: true,
              filePath: "/home/franco/.gemini/antigravity-cli/brain/agy-1/transcript.jsonl",
              name: "Remote work",
              processName: "",
              pid: null,
              liveStatus: "waiting_input",
              costUsd: 0.05,
              group: "",
              notes: "",
              dismissed: false,
              dismissedAt: "",
              tmuxSession: "ab-agy-agent-board-190000",
            },
          ],
          dispatches: [
            {
              id: "d-1",
              at: "2026-12-18T19:00:00.000Z",
              provider: "antigravity",
              environmentId: "dir:/home/franco/Projects/agent-board",
              environmentName: "agent-board",
              cwd: "/home/franco/Projects/agent-board",
              tmuxSession: "ab-agy-agent-board-190000",
              promptPreview: "Do task",
              url: "",
              alive: true,
              tmuxState: "running",
            },
          ],
          paths: [{ path: "/home/franco/.gemini/antigravity-cli", found: 1 }],
          scannedAt: "2026-12-18T19:11:00.000Z",
        })
      );
      return;
    }

    if (u.pathname === "/api/sessions/history") {
      res.end(
        JSON.stringify({
          sessions: [
            {
              id: "agy-old-10d",
              provider: "antigravity",
              client: "cli",
              status: "waiting_user",
              projectSlug: "agent-board",
              projectPath: "/home/franco/Projects/agent-board",
              gitBranch: "main",
              title: "Older remote task",
              preview: "All done",
              lastMessage: "All done",
              lastMessageRole: "assistant",
              pullRequests: [],
              running: [],
              model: "gemini-pro",
              tokensOut: 80,
              tokensIn: 300,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              startedAt: "2026-12-08T10:00:00.000Z",
              recentMessages: [{ role: "assistant", text: "All done" }],
              scheduledTask: "",
              syncKey: "agy-old-10d",
              messageCount: 2,
              lastActivity: "2026-12-08T10:15:00.000Z",
              sizeBytes: 900,
              active: false,
              filePath: "/home/franco/.gemini/antigravity-cli/brain/agy-old-10d/transcript.jsonl",
              name: "Older remote task",
              processName: "",
              pid: null,
              liveStatus: "ended",
              costUsd: 0.02,
              group: "",
              notes: "",
              dismissed: false,
              dismissedAt: "",
            },
          ],
          scannedAt: "2026-12-18T19:11:00.000Z",
          windowDays: Number(u.searchParams.get("days")) || 30,
        })
      );
      return;
    }

    if (u.pathname === "/api/sessions/agy-1") {
      res.end(
        JSON.stringify({
          session: {
            id: "agy-1",
            provider: "antigravity",
            client: "cli",
            status: "waiting_user",
            projectSlug: "agent-board",
            projectPath: "/home/franco/Projects/agent-board",
            gitBranch: "main",
            title: "Remote work",
            preview: "Done",
            lastMessage: "Done",
            lastMessageRole: "assistant",
            pullRequests: [],
            running: [],
            model: "gemini-pro",
            tokensOut: 100,
            tokensIn: 500,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            startedAt: "2026-12-18T19:00:00.000Z",
            recentMessages: [{ role: "assistant", text: "Done" }],
            scheduledTask: "",
            syncKey: "agy-1",
            messageCount: 2,
            lastActivity: "2026-12-18T19:10:00.000Z",
            sizeBytes: 1200,
            active: true,
            filePath: "/home/franco/.gemini/antigravity-cli/brain/agy-1/transcript.jsonl",
            name: "Remote work",
            processName: "",
            pid: null,
            liveStatus: "waiting_input",
            costUsd: 0.05,
            group: "",
            notes: "",
            dismissed: false,
            dismissedAt: "",
            tmuxSession: "ab-agy-agent-board-190000",
          },
          timeline: [{ at: "2026-12-18T19:10:00.000Z", kind: "assistant", text: "Done", meta: "" }],
          totalEvents: 1,
          files: ["server/src/remotes.ts"],
          prs: [],
          openOptions: [],
          defaultTarget: "antigravity-cli",
        })
      );
      return;
    }

    if (u.pathname === "/api/node/time-entries") {
      res.end(
        JSON.stringify({
          entries: [
            {
              id: "agy-1:1700000000000",
              sessionId: "agy-1",
              kind: "auto",
              provider: "antigravity",
              title: "Remote work",
              originalTitle: "Remote work",
              project: "agent-board",
              originalProject: "agent-board",
              gitBranch: "main",
              model: "gemini-pro",
              tags: [],
              notes: "",
              startMs: 1700000000000,
              endMs: 1700000600000,
              durationMs: 600000,
              originalStartMs: 1700000000000,
              originalEndMs: 1700000600000,
              date: "2026-12-18",
              edited: false,
              hidden: false,
              live: false,
              costUsd: 0.05,
            },
          ],
          cachedFiles: 1,
          windowDays: 30,
          scannedAt: "2026-12-18T19:11:00.000Z",
        })
      );
      return;
    }

    if (u.pathname === "/api/dispatch/options") {
      res.end(
        JSON.stringify({
          tmuxAvailable: true,
          providers: [
            {
              id: "antigravity",
              label: "Antigravity",
              available: true,
              binary: "/home/franco/.local/bin/agy",
              environments: [
                {
                  id: "dir:/home/franco/Projects/agent-board",
                  provider: "antigravity",
                  name: "agent-board",
                  cwd: "/home/franco/Projects/agent-board",
                  additionalDirs: [],
                },
              ],
            },
          ],
          recent: [
            {
              id: "d-1",
              at: "2026-12-18T19:00:00.000Z",
              provider: "antigravity",
              environmentId: "dir:/home/franco/Projects/agent-board",
              environmentName: "agent-board",
              cwd: "/home/franco/Projects/agent-board",
              tmuxSession: "ab-agy-agent-board-190000",
              promptPreview: "Do task",
              url: "",
              alive: true,
              tmuxState: "running",
            },
          ],
        })
      );
      return;
    }

    if (u.pathname === "/api/dispatch" && req.method === "POST") {
      res.writeHead(201);
      res.end(
        JSON.stringify({
          ok: true,
          dispatch: {
            id: "d-new",
            at: "2026-12-18T19:20:00.000Z",
            provider: body.provider,
            environmentId: body.environmentId,
            environmentName: "agent-board",
            cwd: "/home/franco/Projects/agent-board",
            tmuxSession: "ab-agy-agent-board-192000",
            promptPreview: body.prompt,
            url: "",
            alive: true,
          },
        })
      );
      return;
    }

    if (u.pathname === "/api/dispatches/ab-agy-agent-board-190000/reply" && req.method === "POST") {
      const parsed = typeof body === "string" ? JSON.parse(body) : ((body ?? {}) as Record<string, unknown>);
      const atts = Array.isArray(parsed.attachments)
        ? parsed.attachments.map((a: { name: string; mimeType?: string }) => ({
            name: a.name,
            mimeType: a.mimeType,
            size: 4,
            path: `/home/franco/.config/agent-board/dispatches/reply-1-files/${a.name}`,
          }))
        : undefined;
      res.end(
        JSON.stringify({
          ok: true,
          tmuxSession: "ab-agy-agent-board-190000",
          sentAt: "2026-12-18T19:21:00.000Z",
          ...(atts ? { sentText: `${String(parsed.text ?? "")}\n\nArchivos adjuntos:\n- ${atts[0].path}`, attachments: atts } : {}),
        })
      );
      return;
    }

    if (u.pathname === "/api/sessions/agy-1/user" && req.method === "PATCH") {
      res.end(
        JSON.stringify({
          group: body?.group ?? "",
          notes: body?.notes ?? "",
          dismissedAt: body?.dismissed ? "2026-12-18T19:10:00.000Z" : "",
        })
      );
      return;
    }

    if (u.pathname === "/api/sessions/agy-1/resume" && req.method === "POST") {
      const parsed = (body && typeof body === "object" ? body : {}) as { force?: boolean };
      const forced = parsed.force === true;
      res.end(
        JSON.stringify({
          ok: true,
          reused: false,
          forced,
          killedTmuxSessions: forced ? ["ab-agy-agent-board-190000"] : [],
          dispatch: {
            id: forced ? "d-resume-force-1" : "d-resume-1",
            at: "2026-12-19T19:45:00.000Z",
            provider: "antigravity",
            environmentId: "dir:/home/franco/Projects/agent-board",
            environmentName: "agent-board",
            sessionId: "agy-1",
            cwd: "/home/franco/Projects/agent-board",
            tmuxSession: forced ? "ab-agy-agent-board-194501" : "ab-agy-agent-board-194500",
            promptPreview: forced ? "Sesión reactivada forzosamente" : "Sesión reactivada",
            url: "",
            alive: true,
            tmuxState: "running",
          },
        })
      );
      return;
    }

    if (u.pathname === "/api/node/power" && req.method === "POST") {
      const parsed = (body && typeof body === "object" ? body : {}) as { action?: string };
      res.writeHead(202, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          action: parsed.action ?? "suspend",
          scheduled: true,
          hostname: "pop-os",
        })
      );
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("remote federation end-to-end against mock node server", async () => {
  const mock = await startMockNode("tok-123");
  const remote: RemoteHostConfig = {
    id: "pop-os",
    name: "pop-os",
    url: mock.url,
    token: "tok-123",
    sshHost: "franco@pop-os",
    enabled: true,
  };

  try {
    // 1. Test connection (good & bad token)
    const okTest = await testRemoteConnection(mock.url, "tok-123");
    assert.equal(okTest.ok, true);
    assert.equal(okTest.hostname, "pop-os");
    assert.equal(okTest.platform, "linux");
    assert.equal(okTest.sessionCount, 1);

    const badTest = await testRemoteConnection(mock.url, "wrong");
    assert.equal(badTest.ok, false);
    assert.match(badTest.error ?? "", /401/);

    // 2. Fleet fetch namespaces IDs, tmux, and sends ?localOnly=1
    const fleet = await fetchRemoteFleet(remote);
    assert.equal(fleet.status.online, true);
    assert.equal(fleet.sessions.length, 1);
    assert.equal(fleet.sessions[0].id, "remote:pop-os:agy-1");
    assert.equal(fleet.sessions[0].tmuxSession, "remote:pop-os:ab-agy-agent-board-190000");
    assert.equal(fleet.sessions[0].hostId, "pop-os");
    assert.equal(fleet.sessions[0].hostName, "pop-os");
    assert.equal(fleet.sessions[0].sshHost, "franco@pop-os");
    assert.equal(fleet.dispatches[0].tmuxSession, "remote:pop-os:ab-agy-agent-board-190000");
    assert.ok(mock.requests.some((r) => r.url === "/api/fleet?localOnly=1"));

    // 2b. Historical sessions fetch namespaces IDs and forwards days + localOnly=1
    const hist = await fetchRemoteSessionHistory(remote, 30);
    assert.equal(hist.status.online, true);
    assert.equal(hist.sessions.length, 1);
    assert.equal(hist.sessions[0].id, "remote:pop-os:agy-old-10d");
    assert.equal(hist.sessions[0].hostId, "pop-os");
    assert.equal(hist.sessions[0].liveStatus, "ended");
    assert.ok(mock.requests.some((r) => r.url === "/api/sessions/history?days=30&localOnly=1"));

    // 3. Detail fetch returns SSH open options
    const detail = await fetchRemoteDetail(remote, "agy-1");
    assert.equal(detail.session.id, "remote:pop-os:agy-1");
    assert.equal(detail.defaultTarget, "ssh-antigravity-cli");
    assert.equal(detail.openOptions[0].target, "ssh-antigravity-cli");
    assert.equal(detail.timeline.length, 1);

    // 4. Time entries fetch
    const time = await fetchRemoteTimeEntries(remote, { from: "2026-12-18", to: "2026-12-18", gap: 15 });
    assert.equal(time.status.online, true);
    assert.equal(time.entries.length, 1);
    assert.equal(time.entries[0].sessionId, "agy-1");

    // 5. Dispatch options + launch + reply proxy
    const opts = await fetchRemoteDispatchOptions(remote);
    assert.equal(opts.online, true);
    assert.equal(opts.tmuxAvailable, true);
    assert.equal(opts.recent[0].tmuxSession, "remote:pop-os:ab-agy-agent-board-190000");

    const launched = await proxyRemoteDispatchLaunch(remote, {
      provider: "antigravity",
      environmentId: "dir:/home/franco/Projects/agent-board",
      prompt: "Check build",
    });
    assert.equal(launched.hostId, "pop-os");
    assert.equal(launched.tmuxSession, "remote:pop-os:ab-agy-agent-board-192000");

    const replied = await proxyRemoteDispatchAction(remote, "ab-agy-agent-board-190000", "reply", {
      text: "Avanza",
      attachments: [{ name: "shot.png", mimeType: "image/png", dataBase64: "iVBORw==" }],
    });
    assert.equal(replied.tmuxSession, "remote:pop-os:ab-agy-agent-board-190000");
    assert.ok(Array.isArray(replied.attachments));
    assert.equal((replied.attachments as { name: string }[])[0].name, "shot.png");
    assert.match(String(replied.sentText ?? ""), /shot\.png/);

    const resumed = await proxyRemoteSessionResume(remote, "agy-1");
    assert.equal(resumed.reused, false);
    assert.equal(resumed.forced, false);
    assert.deepEqual(resumed.killedTmuxSessions, []);
    assert.equal(resumed.dispatch.hostId, "pop-os");
    assert.equal(resumed.dispatch.tmuxSession, "remote:pop-os:ab-agy-agent-board-194500");
    assert.equal(resumed.dispatch.sessionId, "remote:pop-os:agy-1");

    const forcedResume = await proxyRemoteSessionResume(remote, "agy-1", { force: true });
    assert.equal(forcedResume.reused, false);
    assert.equal(forcedResume.forced, true);
    assert.deepEqual(forcedResume.killedTmuxSessions, ["remote:pop-os:ab-agy-agent-board-190000"]);
    assert.equal(forcedResume.dispatch.tmuxSession, "remote:pop-os:ab-agy-agent-board-194501");
    assert.equal(forcedResume.dispatch.sessionId, "remote:pop-os:agy-1");

    const userSaved = await proxyRemoteSessionUser(remote, "agy-1", { dismissed: true });
    assert.equal(userSaved.dismissedAt, "2026-12-18T19:10:00.000Z");
    assert.ok(mock.requests.some((r) => r.method === "PATCH" && r.url === "/api/sessions/agy-1/user"));

    // 5b. Remote power actions (suspend & poweroff)
    const suspended = await triggerRemotePowerAction(remote, "suspend");
    assert.equal(suspended.ok, true);
    assert.equal(suspended.remoteId, "pop-os");
    assert.equal(suspended.action, "suspend");
    assert.equal(suspended.scheduled, true);
    assert.equal(suspended.hostname, "pop-os");

    const poweredOff = await triggerRemotePowerAction(remote, "poweroff");
    assert.equal(poweredOff.ok, true);
    assert.equal(poweredOff.action, "poweroff");
    assert.equal(poweredOff.scheduled, true);
    assert.ok(mock.requests.some((r) => r.method === "POST" && r.url === "/api/node/power"));

    // 6. Disabled remote returns empty without hitting network
    const disabled = await fetchRemoteFleet({ ...remote, enabled: false });
    assert.equal(disabled.status.enabled, false);
    assert.equal(disabled.status.online, false);
    assert.equal(disabled.sessions.length, 0);
  } finally {
    await mock.close();
  }
});
