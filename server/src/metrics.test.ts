import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseDefaultRouteIface,
  parseMeminfo,
  parsePingOutput,
  parseProcNetDev,
  parseProcStatCpu,
  readCpuTempLinux,
} from "./metrics.js";
import { fetchAllRemoteMetrics } from "./remotes.js";

test("parseMeminfo computes used memory and swap from /proc/meminfo", () => {
  const sample = `
MemTotal:       16777216 kB
MemFree:         8388608 kB
MemAvailable:   12582912 kB
Buffers:          524288 kB
Cached:          3670016 kB
SReclaimable:     524288 kB
SwapTotal:       8388608 kB
SwapFree:        6291456 kB
`;
  const mem = parseMeminfo(sample);
  assert.ok(mem);
  assert.equal(mem.total_gb, 16);
  assert.equal(mem.available_gb, 12);
  assert.equal(mem.used_gb, 4);
  assert.equal(mem.used_pct, 25);
  assert.equal(mem.swap_total_gb, 8);
  assert.equal(mem.swap_used_gb, 2);
});

test("parseProcStatCpu parses aggregate cpu ticks", () => {
  const raw = "cpu  100 20 30 500 50 10 5 0 0 0\ncpu0 50 10 15 250 25 5 2 0 0 0\n";
  assert.deepEqual(parseProcStatCpu(raw), { total: 715, idle: 550 });
});

test("parseDefaultRouteIface picks the lowest metric default route", () => {
  const route = [
    "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
    "enp4s0\t00000000\t0100000A\t0003\t0\t0\t20100\t00000000\t0\t0\t0",
    "wlx0\t00000000\t0100A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0",
    "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  ].join("\n");
  assert.equal(parseDefaultRouteIface(route), "wlx0");
});

test("parseProcNetDev parses rx and tx bytes per interface", () => {
  const raw = [
    "Inter-|   Receive |  Transmit",
    " face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed",
    "    lo: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0",
    "  eth0: 123456 10 0 0 0 0 0 0 654321 20 0 0 0 0 0 0",
  ].join("\n");
  const devs = parseProcNetDev(raw);
  assert.deepEqual(devs.get("eth0"), { rx: 123456, tx: 654321 });
});

test("parsePingOutput extracts avg ms, loss pct, and jitter", () => {
  const linux = `
3 packets transmitted, 3 received, 0% packet loss, time 403ms
rtt min/avg/max/mdev = 23.809/25.666/26.835/1.328 ms
`;
  assert.deepEqual(parsePingOutput(linux), {
    ping_ms: 25.7,
    loss_pct: 0,
    jitter_ms: 1.3,
  });

  const allLost = "3 packets transmitted, 0 received, 100% packet loss, time 2040ms\n";
  assert.deepEqual(parsePingOutput(allLost), {
    ping_ms: null,
    loss_pct: 100,
    jitter_ms: null,
  });
});

test("readCpuTempLinux prefers k10temp Tctl over acpitz thermal_zone", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ab-metrics-"));
  try {
    await fs.mkdir(path.join(tmp, "thermal", "thermal_zone0"), { recursive: true });
    await fs.writeFile(path.join(tmp, "thermal", "thermal_zone0", "type"), "acpitz\n");
    await fs.writeFile(path.join(tmp, "thermal", "thermal_zone0", "temp"), "16800\n");

    await fs.mkdir(path.join(tmp, "hwmon", "hwmon0"), { recursive: true });
    await fs.writeFile(path.join(tmp, "hwmon", "hwmon0", "name"), "acpitz\n");
    await fs.writeFile(path.join(tmp, "hwmon", "hwmon0", "temp1_input"), "16800\n");

    await fs.mkdir(path.join(tmp, "hwmon", "hwmon1"), { recursive: true });
    await fs.writeFile(path.join(tmp, "hwmon", "hwmon1", "name"), "k10temp\n");
    await fs.writeFile(path.join(tmp, "hwmon", "hwmon1", "temp1_input"), "42500\n");
    await fs.writeFile(path.join(tmp, "hwmon", "hwmon1", "temp1_label"), "Tctl\n");

    const res = await readCpuTempLinux(tmp);
    assert.deepEqual(res, { cpu_c: 42.5, sensor: "k10temp · Tctl" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("fetchAllRemoteMetrics fetches enabled remotes and marks unreachable ones offline", async () => {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer secret") {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/api/node/metrics") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          live: {
            ts: 1700000000,
            hostname: "pop-os",
            platform: "linux",
            cpus: 12,
            load: [1.2, 0.9, 0.7],
            cpu_pct: 14.5,
            uptime_sec: 7200,
            memory: {
              total_gb: 16,
              used_gb: 4,
              available_gb: 12,
              used_pct: 25,
              cached_gb: 3,
              swap_total_gb: 8,
              swap_used_gb: 0,
            },
            disk: { mount: "/", total_gb: 430, used_gb: 24, free_gb: 385, used_pct: 6 },
            temp: { cpu_c: 39.2, sensor: "k10temp · Tctl" },
            network: { iface: "eth0", rx_bps: 10000, tx_bps: 5000, ping_ms: 21.4, loss_pct: 0, jitter_ms: 1.1 },
          },
          history: { since: 1699999100, now: 1700000000, samples: [] },
        })
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  try {
    const results = await fetchAllRemoteMetrics([
      {
        id: "pop-os",
        name: "Server Linux",
        url: `http://127.0.0.1:${port}`,
        token: "secret",
        sshHost: "",
        enabled: true,
      },
      {
        id: "bad-auth",
        name: "Bad Auth",
        url: `http://127.0.0.1:${port}`,
        token: "wrong",
        sshHost: "",
        enabled: true,
      },
      {
        id: "disabled",
        name: "Disabled",
        url: `http://127.0.0.1:${port}`,
        token: "secret",
        sshHost: "",
        enabled: false,
      },
    ]);

    assert.equal(results.length, 2);
    assert.equal(results[0].id, "pop-os");
    assert.equal(results[0].online, true);
    assert.equal(results[0].live?.temp.cpu_c, 39.2);
    assert.equal(results[1].id, "bad-auth");
    assert.equal(results[1].online, false);
    assert.ok(results[1].error);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
