import test from "node:test";
import assert from "node:assert/strict";
import { mergeDecisionMaps, type Decision } from "./inbox.js";

function dec(overrides: Partial<Decision>): Decision {
  return {
    status: "done",
    fingerprint: "fp-1",
    at: "2026-12-23T12:00:00.000Z",
    snoozeUntil: "",
    approvedFor: "",
    approvedText: "",
    ...overrides,
  };
}

test("mergeDecisionMaps merges disjoint entries and picks newer timestamp on conflicts", () => {
  const local: Record<string, Decision> = {
    "slack:1": dec({ status: "done", at: "2026-12-23T10:00:00.000Z" }),
    "pr:2": dec({ status: "pending", at: "2026-12-23T09:00:00.000Z" }),
    "mail:3": dec({ status: "done", at: "2026-12-23T15:00:00.000Z" }),
  };

  const incoming: Record<string, unknown> = {
    "pr:2": dec({ status: "done", at: "2026-12-23T11:00:00.000Z" }), // newer -> wins
    "mail:3": dec({ status: "pending", at: "2026-12-23T14:00:00.000Z" }), // older -> ignored
    "slack:4": dec({ status: "snoozed", at: "2026-12-23T12:00:00.000Z", snoozeUntil: "2026-12-24T12:00:00.000Z" }), // new -> added
    "invalid:5": { status: "bogus", fingerprint: "fp", at: "2026-12-23T12:00:00.000Z" }, // invalid -> ignored
  };

  const { merged, changed } = mergeDecisionMaps(local, incoming);
  assert.equal(changed, true);
  assert.equal(merged["slack:1"]?.status, "done");
  assert.equal(merged["pr:2"]?.status, "done");
  assert.equal(merged["mail:3"]?.status, "done");
  assert.equal(merged["slack:4"]?.status, "snoozed");
  assert.equal(merged["invalid:5"], undefined);
});

test("mergeDecisionMaps reports changed=false when incoming has no newer or unseen decisions", () => {
  const local: Record<string, Decision> = {
    "slack:1": dec({ status: "done", at: "2026-12-23T12:00:00.000Z" }),
  };
  const { merged, changed } = mergeDecisionMaps(local, {
    "slack:1": dec({ status: "done", at: "2026-12-23T12:00:00.000Z" }),
  });
  assert.equal(changed, false);
  assert.equal(merged["slack:1"]?.status, "done");
});

test("mergeDecisionMaps prefers non-pending on equal timestamp tie", () => {
  const local: Record<string, Decision> = {
    "slack:1": dec({ status: "pending", at: "2026-12-23T12:00:00.000Z" }),
  };
  const { merged, changed } = mergeDecisionMaps(local, {
    "slack:1": dec({ status: "done", at: "2026-12-23T12:00:00.000Z" }),
  });
  assert.equal(changed, true);
  assert.equal(merged["slack:1"]?.status, "done");
});
