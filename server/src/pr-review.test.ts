import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultMentionsConfig } from "./config.js";
import { gateOf, parsePrReview, prLinksIn, type PrReview } from "./pr-review.js";

const cfg = defaultMentionsConfig();
const HEAD = "189a3b8662aa";

const okReview: PrReview = {
  title: "picallex#32029 · algo",
  priority: "green",
  summary: "s",
  risk: "low",
  findings: [{ severity: "P2", location: "a.ts:1", text: "menor" }],
  verdict: "approve",
  comment: "Dale, aprobado",
};

function pr(over: Record<string, unknown> = {}) {
  return {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    headRefOid: HEAD,
    author: { login: "irastorzatobias" },
    statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "SKIPPED" }],
    reviews: [],
    ...over,
  };
}

test("only PR links of the configured owner count, once each", () => {
  const text =
    "<https://github.com/picallex/picallex/pull/32029> y <https://github.com/picallex/picallex/pull/32029|otra vez> " +
    "<https://github.com/other/repo/pull/1> <https://github.com/picallex/api-picallex/pull/1174>";
  assert.deepEqual(prLinksIn(text, "picallex"), [
    { repo: "picallex/picallex", number: 32029 },
    { repo: "picallex/api-picallex", number: 1174 },
  ]);
});

test("a clean review of an allowed author with green CI can be approved", () => {
  const g = gateOf(pr(), okReview, HEAD, "francofl99", cfg);
  assert.equal(g.ok, true, g.reasons.join(", "));
});

test("each failing condition blocks the button with its reason", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ isDraft: true }, "es draft"],
    [{ mergeable: "CONFLICTING" }, "tiene conflictos"],
    [{ statusCheckRollup: [{ status: "IN_PROGRESS" }] }, "CI en curso"],
    [{ statusCheckRollup: [{ conclusion: "FAILURE" }] }, "CI en rojo"],
    [{ author: { login: "someone" } }, "someone no está en la lista de autores"],
    [{ headRefOid: "newsha" }, "hay commits nuevos desde el análisis"],
    [{ state: "MERGED" }, "ya está mergeado"],
    [{ reviews: [{ author: { login: "francofl99" }, state: "APPROVED", commit: { oid: HEAD } }] }, "ya lo aprobaste"],
  ];
  for (const [over, reason] of cases) {
    const g = gateOf(pr(over), okReview, HEAD, "francofl99", cfg);
    assert.equal(g.ok, false, reason);
    assert.ok(g.reasons.includes(reason), `${reason} not in ${g.reasons.join(", ")}`);
  }
});

test("the model's verdict alone never approves: P0/P1 findings block too", () => {
  const withP1 = { ...okReview, findings: [{ severity: "P1", location: "x:1", text: "bug" }] };
  assert.ok(gateOf(pr(), withP1, HEAD, "me", cfg).reasons.includes("hay hallazgos P0/P1"));
  const comment = { ...okReview, verdict: "comment" as const };
  assert.ok(gateOf(pr(), comment, HEAD, "me", cfg).reasons.includes("la review deja comentarios"));
  assert.ok(gateOf(pr(), null, HEAD, "me", cfg).reasons.includes("sin análisis"));
});

test("an unknown verdict is read as not approvable", () => {
  const r = parsePrReview({ ...okReview, verdict: "lgtm" });
  assert.equal(r?.verdict, "comment");
});
