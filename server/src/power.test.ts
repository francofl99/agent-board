import assert from "node:assert/strict";
import test from "node:test";
import {
  _resetPowerScheduleForTests,
  checkNodeSuspendSupport,
  parseLogindCapability,
  parseNodePowerAction,
  scheduleNodePowerAction,
} from "./power.js";

test("parseNodePowerAction only accepts suspend", () => {
  assert.equal(parseNodePowerAction("suspend"), "suspend");
  assert.equal(parseNodePowerAction("  SUSPEND "), "suspend");
  assert.equal(parseNodePowerAction("poweroff"), null);
  assert.equal(parseNodePowerAction("reboot"), null);
  assert.equal(parseNodePowerAction(""), null);
  assert.equal(parseNodePowerAction(null), null);
});

test("parseLogindCapability extracts quoted status from busctl output", () => {
  assert.equal(parseLogindCapability('s "yes"\n'), "yes");
  assert.equal(parseLogindCapability('s "challenge"'), "challenge");
  assert.equal(parseLogindCapability('s "no"'), "no");
  assert.equal(parseLogindCapability("unexpected"), null);
});

test("checkNodeSuspendSupport handles linux logind states and fallbacks", async () => {
  const yes = await checkNodeSuspendSupport({
    platform: "linux",
    run: async () => ({ stdout: 's "yes"\n', stderr: "" }),
  });
  assert.equal(yes.ok, true);
  assert.equal(yes.status, 200);

  const challenge = await checkNodeSuspendSupport({
    platform: "linux",
    run: async () => ({ stdout: 's "challenge"\n', stderr: "" }),
  });
  assert.equal(challenge.ok, false);
  assert.equal(challenge.status, 403);
  assert.match(challenge.error ?? "", /polkit/i);

  const unsupported = await checkNodeSuspendSupport({
    platform: "linux",
    run: async () => ({ stdout: 's "na"\n', stderr: "" }),
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.status, 501);

  const fallbackOk = await checkNodeSuspendSupport({
    platform: "linux",
    run: async (file) => {
      if (file === "busctl") throw new Error("ENOENT");
      return { stdout: "systemd 257\n", stderr: "" };
    },
  });
  assert.equal(fallbackOk.ok, true);

  const fallbackFail = await checkNodeSuspendSupport({
    platform: "linux",
    run: async () => {
      throw new Error("ENOENT");
    },
  });
  assert.equal(fallbackFail.ok, false);
  assert.equal(fallbackFail.status, 501);

  const mac = await checkNodeSuspendSupport({ platform: "darwin" });
  assert.equal(mac.ok, true);

  const win = await checkNodeSuspendSupport({ platform: "win32" });
  assert.equal(win.ok, false);
  assert.equal(win.status, 501);
});

test("scheduleNodePowerAction runs suspend after delay and deduplicates concurrent triggers", async () => {
  _resetPowerScheduleForTests();
  const calls: { file: string; args: string[] }[] = [];

  const first = scheduleNodePowerAction("suspend", {
    platform: "linux",
    delayMs: 15,
    nowMs: 1000,
    run: async (file, args) => {
      calls.push({ file, args });
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(first.scheduled, true);
  assert.equal(first.alreadyScheduled, false);

  const dup = scheduleNodePowerAction("suspend", {
    platform: "linux",
    delayMs: 15,
    nowMs: 1200,
    run: async (file, args) => {
      calls.push({ file, args });
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(dup.scheduled, true);
  assert.equal(dup.alreadyScheduled, true);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    file: "systemctl",
    args: ["suspend", "--no-ask-password"],
  });

  _resetPowerScheduleForTests();
});

test("scheduleNodePowerAction awaits beforeSuspend hook before running suspend command", async () => {
  _resetPowerScheduleForTests();
  const order: string[] = [];

  scheduleNodePowerAction("suspend", {
    platform: "linux",
    delayMs: 10,
    nowMs: 5000,
    beforeSuspend: async () => {
      order.push("hook-start");
      await new Promise((r) => setTimeout(r, 25));
      order.push("hook-end");
    },
    run: async (file) => {
      order.push(`run:${file}`);
      return { stdout: "", stderr: "" };
    },
  });

  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(order, ["hook-start", "hook-end", "run:systemctl"]);
  _resetPowerScheduleForTests();
});
