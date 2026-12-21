import assert from "node:assert/strict";
import { test } from "node:test";
import { maskSecret } from "./credentials.js";
import { classifyGmailThread, parseGmailOAuthBundle, type GmailThread } from "./gmail.js";
import { prosemirrorHasMention } from "./issues.js";
import { isNoteDue, parseNoteEnrichment, type Note } from "./notes.js";
import { prReadinessReasons, type LivePr } from "./pr-review.js";

function makeThread(opts: {
  from: string;
  to?: string;
  subject: string;
  snippet?: string;
  labelIds?: string[];
  listUnsub?: string;
  ageHours?: number;
}): GmailThread {
  const internalDate = String(Date.now() - (opts.ageHours ?? 1) * 3_600_000);
  const headers = [
    { name: "From", value: opts.from },
    { name: "To", value: opts.to ?? "franco@picallex.com" },
    { name: "Subject", value: opts.subject },
    ...(opts.listUnsub ? [{ name: "List-Unsubscribe", value: opts.listUnsub }] : []),
  ];
  return {
    id: "th-1",
    snippet: opts.snippet ?? "Hola Franco, podés revisar esto?",
    messages: [
      {
        id: "msg-1",
        labelIds: opts.labelIds ?? ["INBOX"],
        snippet: opts.snippet ?? "Hola Franco, podés revisar esto?",
        internalDate,
        payload: { headers },
      },
    ],
  };
}

test("classifyGmailThread keeps real person mails and drops answered, duplicate-source, and newsletter noise", () => {
  const me = "franco@picallex.com";

  const person = classifyGmailThread(
    makeThread({ from: "Camila <camila@picallex.com>", subject: "Acceso a staging" }),
    me
  );
  assert.equal(person.relevant, true);
  assert.equal(person.isAlert, false);

  const answered = classifyGmailThread(
    makeThread({ from: "Franco <franco@picallex.com>", subject: "Re: Acceso", labelIds: ["SENT"] }),
    me
  );
  assert.equal(answered.relevant, false);
  assert.equal(answered.handled, true);

  const github = classifyGmailThread(
    makeThread({ from: "GitHub <notifications@github.com>", subject: "[picallex/picallex] PR #123" }),
    me
  );
  assert.equal(github.relevant, false);

  const mirror = classifyGmailThread(
    makeThread({ from: "Mirror <no-reply@mirror.picallex.com>", subject: "PCX-123 assigned" }),
    me
  );
  assert.equal(mirror.relevant, false);

  const news = classifyGmailThread(
    makeThread({
      from: "Digest <noreply@vendor.com>",
      subject: "Product update",
      listUnsub: "<mailto:unsub@vendor.com>",
    }),
    me
  );
  assert.equal(news.relevant, false);
});

test("classifyGmailThread detects infra alerts and Google Docs comments", () => {
  const me = "franco@picallex.com";

  const alarm = classifyGmailThread(
    makeThread({
      from: "AWS Notifications <no-reply@sns.amazonaws.com>",
      subject: 'ALARM: "prod-api-5xx" in US East',
    }),
    me
  );
  assert.equal(alarm.relevant, true);
  assert.equal(alarm.isAlert, true);

  const oldOk = classifyGmailThread(
    makeThread({
      from: "AWS Notifications <no-reply@sns.amazonaws.com>",
      subject: 'OK: "prod-api-5xx" in US East',
      ageHours: 30,
    }),
    me
  );
  assert.equal(oldOk.relevant, false);
  assert.equal(oldOk.handled, true);

  const docComment = classifyGmailThread(
    makeThread({
      from: "Ana (vía Documentos de Google) <comments-noreply@docs.google.com>",
      to: "franco@picallex.com",
      subject: "Arquitectura Q4",
      snippet: "Ana te mencionó: @franco confirmás esta parte?",
    }),
    me
  );
  assert.equal(docComment.relevant, true);

  const docCc = classifyGmailThread(
    makeThread({
      from: "Ana <drive-shares-noreply@google.com>",
      to: "alguien@picallex.com",
      subject: "Doc compartido",
    }),
    me
  );
  assert.equal(docCc.relevant, false);
});

test("parseGmailOAuthBundle and maskSecret handle Gmail OAuth JSON without exposing tokens", () => {
  const raw = JSON.stringify({
    clientId: "cid-123",
    clientSecret: "sec-456",
    refreshToken: "1//super-secret-refresh-9999",
    accountEmail: "franco@picallex.com",
  });
  const parsed = parseGmailOAuthBundle(raw);
  assert.equal(parsed?.accountEmail, "franco@picallex.com");
  assert.equal(maskSecret(raw), "franco@picallex.com");
  assert.equal(parseGmailOAuthBundle("{bad"), null);
});

test("prReadinessReasons enforces master base, non-draft, green CI, mergeable, and unreviewed current head", () => {
  const readyPr: LivePr = {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefOid: "abc1234",
    baseRefName: "master",
    author: { login: "teammate" },
    statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }],
    reviews: [],
  };
  assert.deepEqual(prReadinessReasons(readyPr, "francofl99"), []);
  assert.ok(
    prReadinessReasons({ ...readyPr, baseRefName: "feature/stacked" }, "francofl99").some((r) =>
      r.includes("no a master")
    )
  );
  assert.ok(prReadinessReasons({ ...readyPr, isDraft: true }, "francofl99").includes("es draft"));
  assert.ok(
    prReadinessReasons(
      { ...readyPr, statusCheckRollup: [{ name: "ci", status: "IN_PROGRESS" }] },
      "francofl99"
    ).includes("CI en curso")
  );
  assert.ok(
    prReadinessReasons(
      {
        ...readyPr,
        reviews: [{ author: { login: "francofl99" }, state: "COMMENTED", commit: { oid: "abc1234" } }],
      },
      "francofl99"
    ).includes("ya revisaste este head")
  );
});

test("prosemirrorHasMention, isNoteDue, and parseNoteEnrichment work cleanly", () => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hola " },
          { type: "mention", attrs: { id: "01a1fa5d-d91d-73a8-a49c-542cf206c512", label: "Franco" } },
        ],
      },
    ],
  };
  assert.equal(prosemirrorHasMention(doc, "01a1fa5d-d91d-73a8-a49c-542cf206c512"), true);
  assert.equal(prosemirrorHasMention(doc, "other-id"), false);

  const baseNote: Note = {
    id: "n1",
    text: "revisar",
    url: "",
    source: "note",
    ref: "",
    createdAt: "2026-12-21T10:00:00Z",
    remindAt: "",
    status: "open",
    closedAt: "",
  };
  assert.equal(isNoteDue(baseNote, Date.parse("2026-12-21T11:00:00Z")), true);
  assert.equal(
    isNoteDue({ ...baseNote, remindAt: "2026-12-22T09:00:00Z" }, Date.parse("2026-12-21T11:00:00Z")),
    false
  );
  assert.equal(isNoteDue({ ...baseNote, status: "done" }, Date.parse("2026-12-21T11:00:00Z")), false);

  const enriched = parseNoteEnrichment({
    title: "Revisar login",
    hint: "Pendiente",
    priority: "orange",
    summary: "- Falta respuesta",
    suggestion: "- Responder en hilo",
    reply: "Dale, ya lo veo",
    resolved: false,
  });
  assert.equal(enriched?.title, "Revisar login");
  assert.equal(enriched?.resolved, false);
});
