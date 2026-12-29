import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultMentionsConfig } from "./config.js";
import {
  buildPrStatesQuery,
  buildReviewRequestedSearchArgs,
  canForceApprove,
  extractPrRefs,
  gateOf,
  latestChecks,
  linkedPrFromItem,
  parsePrReview,
  parsePrStatesResponse,
  pollMergeable,
  prBlockMessageForDev,
  prForceGateOf,
  prGateOf,
  prLinksIn,
  prReadinessReasons,
  prRefOf,
  type PrReview,
} from "./pr-review.js";
import { matchSlackDmPeer } from "./slack.js";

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
    baseRefName: "master",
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

test("a clean review of any external author with green CI can be approved", () => {
  const g = gateOf(pr({ author: { login: "monomono2" } }), okReview, HEAD, "francofl99", cfg);
  assert.equal(g.ok, true, g.reasons.join(", "));
});

test("each failing condition blocks the button with its reason", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ isDraft: true }, "es draft"],
    [{ mergeable: "CONFLICTING" }, "tiene conflictos"],
    [{ statusCheckRollup: [{ status: "IN_PROGRESS" }] }, "CI en curso"],
    [{ statusCheckRollup: [{ conclusion: "FAILURE" }] }, "CI en rojo"],
    [{ author: { login: "francofl99" } }, "es tu propio PR"],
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

test("prRefOf parses GitHub pull request URLs with or without suffixes", () => {
  assert.deepEqual(prRefOf("https://github.com/picallex/picallex/pull/32066"), {
    repo: "picallex/picallex",
    number: 32066,
  });
  assert.deepEqual(prRefOf("https://github.com/picallex/api-picallex/pull/42/files?w=1#diff-1"), {
    repo: "picallex/api-picallex",
    number: 42,
  });
  assert.equal(prRefOf("https://github.com/picallex/picallex/issues/12"), null);
  assert.equal(prRefOf("https://slack.com/archives/C1/p1"), null);
});

test("prGateOf applies the strict GitHub gate for routine and note PRs", () => {
  const ok = prGateOf(pr({ author: { login: "monomono2" } }), "francofl99", cfg, { reviewedSha: HEAD.slice(0, 8), findings: [] });
  assert.equal(ok.ok, true, ok.reasons.join(", "));

  const cases: [Record<string, unknown>, { reviewedSha?: string; findings?: { severity: string }[] }, string][] = [
    [{ isDraft: true }, {}, "es draft"],
    [{ mergeable: "CONFLICTING" }, {}, "tiene conflictos"],
    [{ statusCheckRollup: [{ status: "IN_PROGRESS" }] }, {}, "CI en curso"],
    [{ statusCheckRollup: [{ conclusion: "FAILURE" }] }, {}, "CI en rojo"],
    [{ author: { login: "francofl99" } }, {}, "es tu propio PR"],
    [{ state: "CLOSED" }, {}, "está cerrado"],
    [{ reviews: [{ author: { login: "francofl99" }, state: "APPROVED", commit: { oid: HEAD } }] }, {}, "ya lo aprobaste"],
    [{ headRefOid: "deadbeef1234" }, { reviewedSha: HEAD.slice(0, 8) }, "hay commits nuevos desde el análisis"],
    [{}, { findings: [{ severity: "P0", location: "a.ts:1", text: "crit" } as { severity: string }] }, "hay hallazgos P0/P1"],
  ];
  for (const [over, opts, reason] of cases) {
    const g = prGateOf(pr(over), "francofl99", cfg, opts);
    assert.equal(g.ok, false, reason);
    assert.ok(g.reasons.includes(reason), `${reason} not in ${g.reasons.join(", ")}`);
  }
});

test("pollMergeable retries while GitHub returns UNKNOWN on an open PR", async () => {
  const replies = [pr({ mergeable: "UNKNOWN" }), pr({ mergeable: "UNKNOWN" }), pr({ mergeable: "MERGEABLE" })];
  const slept: number[] = [];
  let calls = 0;
  const settled = await pollMergeable(
    async () => replies[calls++],
    [100, 200, 300],
    async (ms) => {
      slept.push(ms);
    }
  );
  assert.equal(settled.mergeable, "MERGEABLE");
  assert.equal(calls, 3);
  assert.deepEqual(slept, [100, 200]);

  let closedCalls = 0;
  const closed = await pollMergeable(
    async () => {
      closedCalls++;
      return pr({ state: "MERGED", mergeable: "UNKNOWN" });
    },
    [100, 200],
    async () => {
      assert.fail("should not retry merged PRs");
    }
  );
  assert.equal(closed.state, "MERGED");
  assert.equal(closedCalls, 1);
});

test("latestChecks ignores superseded failed runs when a later run of the same check succeeded", () => {
  const rollup = [
    {
      __typename: "CheckRun",
      workflowName: "Check pull request conventions",
      name: "build",
      status: "COMPLETED",
      conclusion: "FAILURE",
      startedAt: "2026-12-17T16:03:02Z",
      completedAt: "2026-12-17T16:03:18Z",
    },
    {
      __typename: "CheckRun",
      workflowName: "Check pull request conventions",
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-12-17T16:11:03Z",
      completedAt: "2026-12-17T16:11:21Z",
    },
    {
      __typename: "StatusContext",
      context: "ci/backend",
      state: "SUCCESS",
      startedAt: "2026-12-17T16:08:50Z",
    },
  ];
  assert.equal(latestChecks(rollup).length, 2);
  const g = prGateOf(pr({ statusCheckRollup: rollup }), "francofl99", cfg);
  assert.equal(g.ok, true, g.reasons.join(", "));

  const regressed = [
    ...rollup,
    {
      __typename: "CheckRun",
      workflowName: "Check pull request conventions",
      name: "build",
      status: "IN_PROGRESS",
      conclusion: "",
      startedAt: "2026-12-17T16:15:00Z",
      completedAt: "",
    },
  ];
  const g2 = prGateOf(pr({ statusCheckRollup: regressed }), "francofl99", cfg);
  assert.equal(g2.ok, false);
  assert.ok(g2.reasons.includes("CI en curso"), g2.reasons.join(", "));
});

test("buildPrStatesQuery batches and deduplicates PRs across repos while rejecting invalid refs", () => {
  const { query, aliases } = buildPrStatesQuery([
    { repo: "picallex/picallex", number: 31908 },
    { repo: "picallex/picallex", number: 31908 },
    { repo: "picallex/picallex", number: 32088 },
    { repo: "picallex/api-picallex", number: 42 },
    { repo: "bad/repo/extra", number: 1 },
    { repo: "picallex/picallex", number: 0 },
  ]);
  assert.equal(aliases.length, 3);
  assert.match(query, /viewer \{ login \}/);
  assert.match(query, /r0: repository\(owner: "picallex", name: "picallex"\)/);
  assert.match(query, /r1: repository\(owner: "picallex", name: "api-picallex"\)/);
  assert.match(query, /pullRequest\(number: 31908\)/);
  assert.match(query, /pullRequest\(number: 32088\)/);
  assert.match(query, /pullRequest\(number: 42\)/);
  assert.deepEqual(buildPrStatesQuery([]), { query: "", aliases: [] });
});

test("parsePrStatesResponse parses merged/closed/open states, partial nulls, and current-head approval", () => {
  const { aliases } = buildPrStatesQuery([
    { repo: "picallex/picallex", number: 1 },
    { repo: "picallex/picallex", number: 2 },
    { repo: "picallex/picallex", number: 3 },
    { repo: "picallex/picallex", number: 4 },
  ]);
  const res = parsePrStatesResponse(
    {
      data: {
        viewer: { login: "FrancoFL99" },
        r0: {
          p0: { state: "MERGED", headRefOid: "aaa1111", reviews: { nodes: [] } },
          p1: {
            state: "OPEN",
            headRefOid: "bbb2222",
            reviews: {
              nodes: [
                { author: { login: "francofl99" }, state: "APPROVED", commit: { oid: "bbb2222" } },
              ],
            },
          },
          p2: {
            state: "OPEN",
            headRefOid: "ccc3333",
            reviews: {
              nodes: [
                // Approved an older commit, or dismissed: must NOT count as approvedByMe.
                { author: { login: "francofl99" }, state: "APPROVED", commit: { oid: "oldsha1" } },
                { author: { login: "francofl99" }, state: "DISMISSED", commit: { oid: "ccc3333" } },
                { author: { login: "otherdev" }, state: "APPROVED", commit: { oid: "ccc3333" } },
              ],
            },
          },
          p3: null,
        },
      },
    },
    aliases
  );
  assert.deepEqual(res.get("pr:picallex/picallex#1"), { state: "MERGED", headRefOid: "aaa1111", approvedByMe: false });
  assert.deepEqual(res.get("pr:picallex/picallex#2"), { state: "OPEN", headRefOid: "bbb2222", approvedByMe: true });
  assert.deepEqual(res.get("pr:picallex/picallex#3"), { state: "OPEN", headRefOid: "ccc3333", approvedByMe: false });
  assert.equal(res.has("pr:picallex/picallex#4"), false);
});

test("buildReviewRequestedSearchArgs filters by owner and master base branch by default", () => {
  const args = buildReviewRequestedSearchArgs("picallex");
  assert.ok(args.includes("--review-requested=@me"));
  assert.ok(args.includes("--state=open"));
  assert.equal(args[args.indexOf("--owner") + 1], "picallex");
  assert.equal(args[args.indexOf("--base") + 1], "master");

  const custom = buildReviewRequestedSearchArgs("picallex", "main");
  assert.equal(custom[custom.indexOf("--base") + 1], "main");

  const anyBase = buildReviewRequestedSearchArgs("picallex", "");
  assert.equal(anyBase.includes("--base"), false);
});

test("prReadinessReasons rejects PRs not targeting the configured base branch", () => {
  assert.deepEqual(prReadinessReasons(pr({ baseRefName: "master" }), "francofl99"), []);
  const stacked = prReadinessReasons(
    pr({ baseRefName: "claude/ITWC-1868-suggested-response-agent" }),
    "francofl99"
  );
  assert.equal(stacked.length, 1);
  assert.match(stacked[0], /apunta a claude\/ITWC-1868-suggested-response-agent, no a master/);
  assert.deepEqual(
    prReadinessReasons(pr({ baseRefName: "claude/ITWC-1868-suggested-response-agent" }), "francofl99", ""),
    []
  );
});

test("prForceGateOf bypasses soft blockers (conflicts, CI, draft) but still enforces hard GitHub invariants", () => {
  const conflicting = prForceGateOf(
    pr({ mergeable: "CONFLICTING", isDraft: true, statusCheckRollup: [{ conclusion: "FAILURE" }] }),
    "francofl99"
  );
  assert.equal(conflicting.ok, true, conflicting.reasons.join(", "));

  assert.equal(prForceGateOf(pr({ state: "MERGED" }), "francofl99").ok, false);
  assert.equal(prForceGateOf(pr({ state: "CLOSED" }), "francofl99").ok, false);
  assert.equal(prForceGateOf(pr({ author: { login: "francofl99" } }), "francofl99").ok, false);
  assert.equal(
    prForceGateOf(
      pr({ reviews: [{ author: { login: "francofl99" }, state: "APPROVED", commit: { oid: HEAD } }] }),
      "francofl99"
    ).ok,
    false
  );
});

test("canForceApprove distinguishes overridable blockers from hard GitHub blockers", () => {
  assert.equal(canForceApprove(["tiene conflictos"]), true);
  assert.equal(canForceApprove(["CI en rojo", "es draft"]), true);
  assert.equal(canForceApprove(["ya está mergeado"]), false);
  assert.equal(canForceApprove(["tiene conflictos", "es tu propio PR"]), false);
  assert.equal(canForceApprove([]), false);
});

test("prBlockMessageForDev builds a clear DM with PR link and actionable bullets", () => {
  const msg = prBlockMessageForDev(
    { repo: "picallex/picallex-admin", number: 5104 },
    ["tiene conflictos", "CI en rojo"]
  );
  assert.match(msg, /https:\/\/github\.com\/picallex\/picallex-admin\/pull\/5104/);
  assert.match(msg, /- Resolver los conflictos de merge con la rama base/);
  assert.match(msg, /- Arreglar los checks de CI que están fallando/);
});

test("matchSlackDmPeer resolves PR authors unambiguously and refuses ties", () => {
  const peers = [
    { channel: "D1", userId: "U1", username: "federico" },
    { channel: "D2", userId: "U2", username: "tobias" },
    { channel: "D3", userId: "U3", username: "diegonalvarez" },
  ];
  assert.equal(
    matchSlackDmPeer(peers, { login: "federf", name: "Federico Franco" })?.channel,
    "D1"
  );
  assert.equal(
    matchSlackDmPeer(peers, { login: "irastorzatobias", name: "Tobías Irastorza" })?.channel,
    "D2"
  );
  assert.equal(
    matchSlackDmPeer(peers, { login: "diegonalvarez" })?.channel,
    "D3"
  );
  assert.equal(
    matchSlackDmPeer(peers, { login: "unknownuser", name: "Alguien Inexistente" }),
    null
  );
  // Ambiguous tie between two different DMs with same username score must return null.
  assert.equal(
    matchSlackDmPeer(
      [
        { channel: "D1", userId: "U1", username: "federico" },
        { channel: "D9", userId: "U9", username: "federico" },
      ],
      { login: "federf", name: "Federico Franco" }
    ),
    null
  );
});

test("extractPrRefs and linkedPrFromItem resolve PR links in Slack items safely", () => {
  assert.deepEqual(
    extractPrRefs(
      "Mirar [PR #32199](https://github.com/picallex/picallex/pull/32199) y github.com/picallex/picallex/pull/32199"
    ),
    [{ repo: "picallex/picallex", number: 32199 }]
  );

  // Single PR in summary -> resolves directly.
  assert.deepEqual(
    linkedPrFromItem({
      source: "slack",
      title: "Facundo pide review del PR #32199",
      summary: "El PR pasó el CI: github.com/picallex/picallex/pull/32199",
    }),
    { repo: "picallex/picallex", number: 32199 }
  );

  // Multiple PRs in summary, disambiguated by title #32199 -> picks #32199.
  assert.deepEqual(
    linkedPrFromItem({
      source: "slack",
      title: "Facundo pide review del PR #32199",
      summary:
        "Nuevo PR https://github.com/picallex/picallex/pull/32199 sigue el patrón de https://github.com/picallex/picallex/pull/31000",
    }),
    { repo: "picallex/picallex", number: 32199 }
  );

  // Multiple PRs with no disambiguation in title -> null (refuses to guess).
  assert.equal(
    linkedPrFromItem({
      source: "slack",
      title: "Revisar estos PRs",
      summary:
        "https://github.com/picallex/picallex/pull/32199 y https://github.com/picallex/picallex/pull/32200",
    }),
    null
  );

  // Owner preference filters to configured org when available.
  assert.deepEqual(
    linkedPrFromItem(
      {
        source: "slack",
        title: "Revisar",
        summary:
          "Upstream https://github.com/other/lib/pull/12 y nuestro https://github.com/picallex/picallex/pull/32199",
      },
      "picallex"
    ),
    { repo: "picallex/picallex", number: 32199 }
  );
});
