import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-board-creds-"));
process.env.AGENT_BOARD_DIR = tmpDir;
const prevSlackEnv = process.env.SLACK_USER_TOKEN;
delete process.env.SLACK_USER_TOKEN;

const [
  { saveAppConfig },
  {
    copyCredentialBetweenHosts,
    fingerprintOf,
    getCredentialStatus,
    getHubCredentialsOverview,
    maskSecret,
    resolveCredentialValue,
    setLocalCredential,
  },
  { slackConfigured },
] = await Promise.all([
  import("./config.js"),
  import("./credentials.js"),
  import("./slack.js"),
]);

after(async () => {
  if (prevSlackEnv !== undefined) process.env.SLACK_USER_TOKEN = prevSlackEnv;
  else delete process.env.SLACK_USER_TOKEN;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

test("maskSecret and fingerprintOf hide secrets while enabling hash comparison", () => {
  assert.equal(maskSecret(""), "");
  assert.equal(maskSecret("short"), "••••••••");
  assert.equal(maskSecret("xoxp-1234567890-abcdef1234"), "xoxp-••••1234");
  assert.equal(fingerprintOf("xoxp-same"), fingerprintOf("xoxp-same"));
  assert.notEqual(fingerprintOf("xoxp-same"), fingerprintOf("xoxp-other"));
  assert.equal(fingerprintOf("xoxp-same").length, 10);
});

test("setLocalCredential persists with 0600, takes immediate effect, and respects priority over env", async () => {
  assert.equal(await slackConfigured(), false);
  process.env.SLACK_USER_TOKEN = "xoxp-env-token-9999";
  const fromEnv = await getCredentialStatus("SLACK_USER_TOKEN");
  assert.equal(fromEnv.configured, true);
  assert.equal(fromEnv.source, "env");
  assert.equal(fromEnv.hasStoreOverride, false);
  assert.equal(await slackConfigured(), true);

  const saved = await setLocalCredential("SLACK_USER_TOKEN", "xoxp-store-token-5555");
  assert.equal(saved.source, "store");
  assert.equal(saved.hasStoreOverride, true);
  assert.equal(saved.masked, "xoxp-••••5555");
  assert.equal(await resolveCredentialValue("SLACK_USER_TOKEN"), "xoxp-store-token-5555");

  const st = await fs.stat(path.join(tmpDir, "credentials.json"));
  assert.equal(st.mode & 0o777, 0o600);

  // Clearing override falls back cleanly to env.
  const cleared = await setLocalCredential("SLACK_USER_TOKEN", "");
  assert.equal(cleared.source, "env");
  assert.equal(cleared.hasStoreOverride, false);
  delete process.env.SLACK_USER_TOKEN;
});

test("copyCredentialBetweenHosts syncs secrets server-to-server without leaking plaintext to overview", async () => {
  const TOKEN = "cred-node-token";
  const remoteStore: Record<string, string> = {
    NOTION_TOKEN: "ntn_remote_secret_7777",
  };

  const mockNode = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const url = req.url ?? "/";
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const statusFor = (key: string) => {
      const v = remoteStore[key] ?? "";
      return {
        key,
        label: key,
        provider: key,
        description: "",
        placeholder: "",
        optional: true,
        testable: true,
        configured: v !== "",
        source: v !== "" ? "store" : "none",
        sourceLabel: v !== "" ? "credentials.json" : "Sin configurar",
        masked: maskSecret(v),
        fingerprint: fingerprintOf(v),
        copyable: v !== "",
        hasStoreOverride: v !== "",
        updatedAt: "",
      };
    };

    if (url === "/api/node/credentials" && req.method === "GET") {
      send(200, {
        hostname: "pop-os",
        platform: "linux",
        credentials: [
          "SLACK_USER_TOKEN",
          "MIRROR_TOKEN",
          "GMAIL_OAUTH_JSON",
          "GH_TOKEN",
          "NOTION_TOKEN",
          "SUMMARY_API_KEY",
        ].map(statusFor),
      });
      return;
    }

    const putMatch = url.match(/^\/api\/node\/credentials\/([^/]+)$/);
    if (putMatch && req.method === "PUT") {
      const k = decodeURIComponent(putMatch[1]);
      remoteStore[k] = String(body.value ?? "").trim();
      send(200, statusFor(k));
      return;
    }

    const copyMatch = url.match(/^\/api\/node\/credentials\/([^/]+)\/copy-raw$/);
    if (copyMatch && req.method === "POST") {
      const k = decodeURIComponent(copyMatch[1]);
      send(200, { value: remoteStore[k] ?? "" });
      return;
    }

    send(404, { error: "not found" });
  });

  await new Promise<void>((resolve) => mockNode.listen(0, "127.0.0.1", resolve));
  const addr = mockNode.address();
  assert.ok(addr && typeof addr === "object");

  try {
    await saveAppConfig({
      remotes: [
        {
          id: "pop-os",
          name: "Noxi",
          url: `http://127.0.0.1:${addr.port}`,
          token: TOKEN,
          sshHost: "franco-noxi@pop-os",
          enabled: true,
        },
      ],
    });
    await setLocalCredential("SLACK_USER_TOKEN", "xoxp-mac-secret-1234");

    // 1. Copy Mac -> Noxi
    const res1 = await copyCredentialBetweenHosts("SLACK_USER_TOKEN", "local", ["pop-os"]);
    assert.deepEqual(res1.copied, ["pop-os"]);
    assert.equal(res1.failed.length, 0);
    assert.equal(remoteStore.SLACK_USER_TOKEN, "xoxp-mac-secret-1234");

    const overview = await getHubCredentialsOverview();
    const localSlack = overview.hosts
      .find((h) => h.id === "local")
      ?.credentials.find((c) => c.key === "SLACK_USER_TOKEN");
    const remoteSlack = overview.hosts
      .find((h) => h.id === "pop-os")
      ?.credentials.find((c) => c.key === "SLACK_USER_TOKEN");
    assert.ok(localSlack && remoteSlack);
    assert.equal(localSlack.fingerprint, remoteSlack.fingerprint);
    assert.equal(JSON.stringify(overview).includes("xoxp-mac-secret-1234"), false, "never leaks plaintext");

    // 2. Reverse copy Noxi -> Mac
    const res2 = await copyCredentialBetweenHosts("NOTION_TOKEN", "pop-os", ["local"]);
    assert.deepEqual(res2.copied, ["local"]);
    assert.equal(await resolveCredentialValue("NOTION_TOKEN"), "ntn_remote_secret_7777");
  } finally {
    await new Promise<void>((resolve) => mockNode.close(() => resolve()));
  }
});
