import test from "node:test";
import assert from "node:assert/strict";
import {
  pickDecisionsForItems,
  resolveDecisionForItem,
  sanitizeDecisionMap,
  type Decision,
} from "./inbox.js";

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

test("resolveDecisionForItem uses remote host decision as sole source of truth for remote-owned items", () => {
  const local: Record<string, Decision> = {
    "pr:owner/repo#1": dec({ status: "done" }),
    "local:1": dec({ status: "done" }),
  };
  const remote: Record<string, Decision> = {
    "pr:owner/repo#2": dec({ status: "done" }),
  };

  // Remote-owned item marked done on remote -> done
  assert.equal(
    resolveDecisionForItem({ id: "pr:owner/repo#2", hostId: "pop-os" }, local, remote)?.status,
    "done"
  );
  // Remote-owned item NOT marked on remote ignores stale local entry -> undefined (pending)
  assert.equal(
    resolveDecisionForItem({ id: "pr:owner/repo#1", hostId: "pop-os" }, local, remote),
    undefined
  );
  // Local-owned item uses local decision -> done
  assert.equal(
    resolveDecisionForItem({ id: "local:1" }, local, remote)?.status,
    "done"
  );
});

test("pickDecisionsForItems exports only decisions belonging to the given process items", () => {
  const all: Record<string, Decision> = {
    "pr:1": dec({ status: "done" }),
    "slack:2": dec({ status: "snoozed" }),
    "mail:3": dec({ status: "done" }),
  };
  const picked = pickDecisionsForItems(all, [{ id: "pr:1" }, { id: "pr:999" }]);
  assert.deepEqual(Object.keys(picked), ["pr:1"]);
  assert.equal(picked["pr:1"]?.status, "done");
});

test("sanitizeDecisionMap keeps valid decisions and drops malformed entries", () => {
  const clean = sanitizeDecisionMap({
    "pr:1": dec({ status: "done" }),
    "bad:1": { status: "bogus", fingerprint: "fp", at: "2026-12-23T12:00:00.000Z" },
    "bad:2": null,
  });
  assert.deepEqual(Object.keys(clean), ["pr:1"]);
  assert.equal(clean["pr:1"]?.status, "done");
});
