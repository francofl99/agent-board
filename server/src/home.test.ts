import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  _resetHomeStateForTests,
  buildBarCommands,
  buildLightCall,
  callHaServiceWithRetry,
  parsePrepareForSleepLine,
  sanitizePreset,
  toLight,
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

describe("toLight", () => {
  it("rounds fractional hs_color and kelvin values to integers for strict mobile JSON parsers", () => {
    const light = toLight(
      {
        entity_id: "light.yeelink_us_134224033_color3_s_2_light",
        state: "on",
        attributes: {
          friendly_name: "Mi LED Smart Bulb",
          supported_color_modes: ["color_temp", "rgb"],
          color_mode: "rgb",
          brightness: 255,
          hs_color: [223.294, 99.6],
          min_color_temp_kelvin: 1700,
          max_color_temp_kelvin: 6500,
        },
      },
      "Living room",
      "entry-1",
      null
    );
    assert.equal(light.hue, 223);
    assert.equal(light.sat, 100);
    assert.equal(light.bri, 100);
  });
});

describe("callHaServiceWithRetry", () => {
  it("retries once on transient Tuya cloud errors and succeeds", async () => {
    const prevUrl = process.env.HA_URL;
    const prevTok = process.env.HA_TOKEN;
    process.env.HA_URL = "http://127.0.0.1:8123";
    process.env.HA_TOKEN = "test-token";
    let attempts = 0;
    try {
      const mockFetch = (async () => {
        attempts++;
        if (attempts === 1) {
          return new Response(
            JSON.stringify({ message: "Failed to send the command to the Tuya cloud" }),
            { status: 500, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      await callHaServiceWithRetry("light/turn_off", { entity_id: "light.tuya_1" }, 2000, 1, mockFetch, 10);
      assert.equal(attempts, 2);
    } finally {
      if (prevUrl === undefined) delete process.env.HA_URL;
      else process.env.HA_URL = prevUrl;
      if (prevTok === undefined) delete process.env.HA_TOKEN;
      else process.env.HA_TOKEN = prevTok;
    }
  });
});

describe("buildBarCommands", () => {
  it("encodes Raingel off and RGB/brightness commands for VC-BLELIGHT", () => {
    const prev = { on: false, bri: 100, k: 4000, hue: null, sat: 100 };
    const off = buildBarCommands({ ...prev, on: true }, { on: false });
    assert.equal(off.cmd, "0100");
    assert.equal(off.next.on, false);

    const red = buildBarCommands(prev, { on: true, hue: 0, sat: 100, bri: 50 });
    assert.equal(red.cmd, "0101 03ff0000000000 0232");
    assert.equal(red.next.on, true);
    assert.equal(red.next.bri, 50);
    assert.equal(red.next.hue, 0);
  });
});
