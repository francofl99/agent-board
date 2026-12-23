import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetHomeStateForTests,
  buildLightCall,
  parsePrepareForSleepLine,
  sanitizePreset,
} from "./home.js";

afterEach(() => {
  _resetHomeStateForTests();
});

describe("buildLightCall", () => {
  it("builds light/turn_off when on is false", () => {
    const [svc, data] = buildLightCall("light.desk", { on: false, bri: 80 });
    assert.equal(svc, "light/turn_off");
    assert.deepEqual(data, { entity_id: "light.desk" });
  });

  it("builds light/turn_on with clamped brightness and kelvin", () => {
    const [svc, data] = buildLightCall("light.desk", { on: true, bri: 150, k: 4000 });
    assert.equal(svc, "light/turn_on");
    assert.deepEqual(data, {
      entity_id: "light.desk",
      brightness_pct: 100,
      color_temp_kelvin: 4000,
    });
  });

  it("prefers hs_color over color_temp_kelvin when hue is set", () => {
    const [svc, data] = buildLightCall("light.strip", { on: true, bri: 50, k: 3000, hue: 210, sat: 80 });
    assert.equal(svc, "light/turn_on");
    assert.deepEqual(data, {
      entity_id: "light.strip",
      brightness_pct: 50,
      hs_color: [210, 80],
    });
  });
});

describe("sanitizePreset", () => {
  it("keeps HA, BLE, and HID lights while stripping invalid entries", () => {
    const p = sanitizePreset("p-12345678", {
      name: "  Noche  ",
      lights: [
        { id: "light.techo", on: true, bri: 40, k: 2700 },
        { id: "hid.keyboard", on: true, bri: 75, hue: 190, sat: 100, effect: "breathing", speed: 4 },
        { id: "ble.light", on: false },
        { id: "switch.invalid", on: true },
      ],
    });
    assert.ok(p);
    assert.equal(p.name, "Noche");
    assert.equal(p.lights.length, 3);
    assert.deepEqual(p.lights[0], { id: "light.techo", on: true, bri: 40, k: 2700 });
    assert.deepEqual(p.lights[1], {
      id: "hid.keyboard",
      on: true,
      bri: 75,
      hue: 190,
      sat: 100,
      effect: "breathing",
      speed: 4,
    });
    assert.deepEqual(p.lights[2], { id: "ble.light", on: false });
  });

  it("returns null when name or valid lights are missing", () => {
    assert.equal(sanitizePreset("p-1", { name: "", lights: [{ id: "light.a", on: true }] }), null);
    assert.equal(sanitizePreset("p-1", { name: "Test", lights: [{ id: "sensor.x", on: true }] }), null);
  });
});

describe("parsePrepareForSleepLine", () => {
  it("detects PrepareForSleep true and false signals from gdbus monitor", () => {
    assert.equal(
      parsePrepareForSleepLine(
        "/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)"
      ),
      true
    );
    assert.equal(
      parsePrepareForSleepLine(
        "/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (false,)"
      ),
      false
    );
    assert.equal(
      parsePrepareForSleepLine("/org/freedesktop/login1: org.freedesktop.login1.Manager.SessionNew ()"),
      null
    );
  });
});
