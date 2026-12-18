import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const GIB = 1024 ** 3;
const SAMPLE_INTERVAL_MS = 15_000;
const HISTORY_WINDOW_SEC = 15 * 60;
const MAX_SAMPLES = 70;

export interface NodeMetricsLive {
  ts: number;
  hostname: string;
  platform: string;
  cpus: number;
  load: [number, number, number];
  cpu_pct: number | null;
  uptime_sec: number;
  memory: {
    total_gb: number;
    used_gb: number;
    available_gb: number;
    used_pct: number;
    cached_gb: number;
    swap_total_gb: number;
    swap_used_gb: number;
  };
  disk: {
    mount: string;
    total_gb: number;
    used_gb: number;
    free_gb: number;
    used_pct: number;
  };
  temp: {
    cpu_c: number | null;
    sensor: string | null;
  };
  network: {
    iface: string | null;
    rx_bps: number | null;
    tx_bps: number | null;
    ping_ms: number | null;
    loss_pct: number | null;
    jitter_ms: number | null;
  };
}

export interface NodeMetricsSample {
  t: number;
  mem: number | null;
  load: number | null;
  swap: number | null;
  disk: number | null;
  temp: number | null;
  ping: number | null;
}

export interface NodeMetricsPayload {
  live: NodeMetricsLive;
  history: {
    since: number;
    now: number;
    samples: NodeMetricsSample[];
  };
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
const round2 = (v: number): number => Math.round(v * 100) / 100;

export function parseMeminfo(text: string): NodeMetricsLive["memory"] | null {
  const kv: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)\s*kB/i);
    if (m) kv[m[1]] = Number(m[2]) * 1024;
  }
  const totalBytes = kv.MemTotal;
  if (!totalBytes || totalBytes <= 0) return null;
  const availBytes =
    kv.MemAvailable ??
    (kv.MemFree ?? 0) + (kv.Buffers ?? 0) + (kv.Cached ?? 0) + (kv.SReclaimable ?? 0);
  const clampedAvail = Math.max(0, Math.min(totalBytes, availBytes));
  const usedBytes = Math.max(0, totalBytes - clampedAvail);
  const cachedBytes = (kv.Buffers ?? 0) + (kv.Cached ?? 0) + (kv.SReclaimable ?? 0);
  const swapTotalBytes = kv.SwapTotal ?? 0;
  const swapFreeBytes = kv.SwapFree ?? swapTotalBytes;
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);

  return {
    total_gb: round2(totalBytes / GIB),
    used_gb: round2(usedBytes / GIB),
    available_gb: round2(clampedAvail / GIB),
    used_pct: Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100))),
    cached_gb: round2(cachedBytes / GIB),
    swap_total_gb: round2(swapTotalBytes / GIB),
    swap_used_gb: round2(swapUsedBytes / GIB),
  };
}

export function parseProcStatCpu(text: string): { total: number; idle: number } | null {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const nums = line
    .trim()
    .split(/\s+/)
    .slice(1)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  if (nums.length < 4) return null;
  const idle = (nums[3] ?? 0) + (nums[4] ?? 0); // idle + iowait
  const total = nums.reduce((a, b) => a + b, 0);
  return { total, idle };
}

export function parseDefaultRouteIface(text: string): string | null {
  let bestIface: string | null = null;
  let bestMetric = Infinity;
  const lines = text.trim().split("\n").slice(1);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 7) continue;
    const [iface, dest, , flagsHex, , , metricStr] = cols;
    const flags = parseInt(flagsHex, 16);
    if (dest !== "00000000" || !(flags & 0x1)) continue;
    const metric = Number(metricStr);
    const score = Number.isFinite(metric) ? metric : 0;
    if (score < bestMetric) {
      bestMetric = score;
      bestIface = iface;
    }
  }
  return bestIface;
}

export function parseProcNetDev(text: string): Map<string, { rx: number; tx: number }> {
  const map = new Map<string, { rx: number; tx: number }>();
  for (const line of text.split("\n").slice(2)) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const iface = line.slice(0, idx).trim();
    const cols = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (cols.length >= 9 && Number.isFinite(cols[0]) && Number.isFinite(cols[8])) {
      map.set(iface, { rx: cols[0], tx: cols[8] });
    }
  }
  return map;
}

export function parsePingOutput(output: string): {
  ping_ms: number | null;
  loss_pct: number | null;
  jitter_ms: number | null;
} {
  let loss_pct: number | null = null;
  const lossMatch = output.match(/(\d+(?:\.\d+)?)%\s+packet loss/i);
  if (lossMatch) loss_pct = round1(Number(lossMatch[1]));

  // Linux iputils: "rtt min/avg/max/mdev = 23.809/25.666/26.835/1.328 ms"
  // macOS BSD ping: "round-trip min/avg/max/stddev = ..."
  const rttMatch = output.match(
    /(?:rtt|round-trip)\s+min\/avg\/max\/(?:mdev|stddev)\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/([\d.]+)\s*ms/i
  );
  if (rttMatch) {
    return {
      ping_ms: round1(Number(rttMatch[2])),
      loss_pct,
      jitter_ms: round1(Number(rttMatch[4])),
    };
  }

  return { ping_ms: null, loss_pct, jitter_ms: null };
}

const CPU_HWMON_DRIVERS_PRIMARY = new Set([
  "k10temp",
  "zenpower",
  "coretemp",
  "cpu_thermal",
  "soc_thermal",
  "x86_pkg_temp",
  "fam15h_power",
  "k8temp",
]);

const CPU_HWMON_DRIVERS_SECONDARY = new Set([
  "thinkpad",
  "dell_smm",
  "asus-ec-sensors",
  "nct6775",
  "nct6779",
  "it87",
  "gigabyte_wmi",
  "acpi",
]);

const EXCLUDED_HWMON_DRIVERS = new Set([
  "amdgpu",
  "nouveau",
  "radeon",
  "nvme",
  "drivetemp",
  "iwlwifi_1",
  "iwlwifi",
  "mt7921",
  "r8169",
  "spd5118",
  "jc42",
  "acpitz",
]);

const PREFERRED_TEMP_LABELS = [
  /^tctl$/i,
  /^tdie$/i,
  /^package id 0$/i,
  /^cpu\b/i,
  /^tccd1$/i,
  /^core 0$/i,
];

function labelPriority(label: string): number {
  for (let i = 0; i < PREFERRED_TEMP_LABELS.length; i++) {
    if (PREFERRED_TEMP_LABELS[i].test(label)) return i;
  }
  return PREFERRED_TEMP_LABELS.length + 1;
}

async function readTrim(filePath: string): Promise<string> {
  try {
    return (await fs.readFile(filePath, "utf8")).trim();
  } catch {
    return "";
  }
}

export async function readCpuTempLinux(
  sysRoot = "/sys/class"
): Promise<{ cpu_c: number | null; sensor: string | null }> {
  interface Candidate {
    tier: number;
    labelRank: number;
    c: number;
    sensor: string;
  }
  const candidates: Candidate[] = [];

  // 1. Prefer hwmon CPU drivers (k10temp, coretemp, zenpower, etc.)
  const hwmonDir = path.join(sysRoot, "hwmon");
  try {
    const entries = await fs.readdir(hwmonDir);
    for (const entry of entries) {
      const dir = path.join(hwmonDir, entry);
      const driver = (await readTrim(path.join(dir, "name"))).toLowerCase();
      if (!driver || EXCLUDED_HWMON_DRIVERS.has(driver)) continue;

      let tier = 3;
      if (CPU_HWMON_DRIVERS_PRIMARY.has(driver)) tier = 1;
      else if (CPU_HWMON_DRIVERS_SECONDARY.has(driver)) tier = 2;
      else if (!driver.includes("cpu") && !driver.includes("temp")) continue;

      let files: string[];
      try {
        files = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!/^temp\d+_input$/.test(f)) continue;
        const raw = await readTrim(path.join(dir, f));
        const milli = Number(raw);
        if (!Number.isFinite(milli)) continue;
        const c = milli / 1000;
        if (c < 5 || c > 125) continue;
        const label = await readTrim(path.join(dir, f.replace("_input", "_label")));
        candidates.push({
          tier,
          labelRank: label ? labelPriority(label) : PREFERRED_TEMP_LABELS.length + 2,
          c,
          sensor: label ? `${driver} · ${label}` : driver,
        });
      }
    }
  } catch {
    // /sys/class/hwmon may not exist
  }

  // 2. Fallback to thermal_zone*
  if (candidates.length === 0) {
    const thermalDir = path.join(sysRoot, "thermal");
    try {
      const entries = await fs.readdir(thermalDir);
      for (const entry of entries) {
        if (!entry.startsWith("thermal_zone")) continue;
        const dir = path.join(thermalDir, entry);
        const type = await readTrim(path.join(dir, "type"));
        const raw = await readTrim(path.join(dir, "temp"));
        const milli = Number(raw);
        if (!Number.isFinite(milli)) continue;
        const c = milli / 1000;
        if (c < 5 || c > 125) continue;
        const lower = type.toLowerCase();
        const isPreferred =
          lower.includes("x86_pkg_temp") ||
          lower.includes("cpu") ||
          lower.includes("soc") ||
          lower.includes("tcpu");
        const isAcpi = lower === "acpitz";
        candidates.push({
          tier: isPreferred ? 4 : isAcpi ? 6 : 5,
          labelRank: 0,
          c,
          sensor: type || entry,
        });
      }
    } catch {
      // /sys/class/thermal may not exist
    }
  }

  if (candidates.length === 0) return { cpu_c: null, sensor: null };
  candidates.sort((a, b) => a.tier - b.tier || a.labelRank - b.labelRank);
  return {
    cpu_c: round1(candidates[0].c),
    sensor: candidates[0].sensor,
  };
}

async function readMemory(): Promise<NodeMetricsLive["memory"]> {
  if (process.platform === "linux") {
    try {
      const raw = await fs.readFile("/proc/meminfo", "utf8");
      const parsed = parseMeminfo(raw);
      if (parsed) return parsed;
    } catch {
      // fall back to os module
    }
  }
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    total_gb: round2(totalBytes / GIB),
    used_gb: round2(usedBytes / GIB),
    available_gb: round2(freeBytes / GIB),
    used_pct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
    cached_gb: 0,
    swap_total_gb: 0,
    swap_used_gb: 0,
  };
}

async function readDisk(mount = "/"): Promise<NodeMetricsLive["disk"]> {
  try {
    const st = await fs.statfs(mount);
    const totalBytes = st.blocks * st.bsize;
    const freeBytes = st.bavail * st.bsize;
    const usedBytes = Math.max(0, (st.blocks - st.bfree) * st.bsize);
    const total_gb = round2(totalBytes / GIB);
    const used_gb = round2(usedBytes / GIB);
    const free_gb = round2(freeBytes / GIB);
    const used_pct = totalBytes > 0 ? round1((usedBytes / totalBytes) * 100) : 0;
    return { mount, total_gb, used_gb, free_gb, used_pct };
  } catch {
    return { mount, total_gb: 0, used_gb: 0, free_gb: 0, used_pct: 0 };
  }
}

function measurePing(host = "1.1.1.1"): Promise<{
  ping_ms: number | null;
  loss_pct: number | null;
  jitter_ms: number | null;
}> {
  return new Promise((resolve) => {
    const args =
      process.platform === "linux"
        ? ["-n", "-c", "3", "-i", "0.2", "-W", "1", host]
        : ["-n", "-c", "3", "-i", "0.2", "-t", "2", host];
    execFile("ping", args, { timeout: 3000 }, (_err, stdout) => {
      if (!stdout) {
        resolve({ ping_ms: null, loss_pct: null, jitter_ms: null });
        return;
      }
      resolve(parsePingOutput(stdout));
    });
  });
}

let prevCpu: { total: number; idle: number } | null = null;
let prevNet: { tsMs: number; iface: string; rx: number; tx: number } | null = null;

async function readCpuPct(): Promise<number | null> {
  if (process.platform !== "linux") return null;
  try {
    const raw = await fs.readFile("/proc/stat", "utf8");
    const cur = parseProcStatCpu(raw);
    if (!cur) return null;
    const prev = prevCpu;
    prevCpu = cur;
    if (!prev) return null;
    const dTotal = cur.total - prev.total;
    const dIdle = cur.idle - prev.idle;
    if (dTotal <= 0) return null;
    const busy = Math.max(0, Math.min(1, (dTotal - dIdle) / dTotal));
    return round1(busy * 100);
  } catch {
    return null;
  }
}

async function readNetworkStats(nowMs: number): Promise<{
  iface: string | null;
  rx_bps: number | null;
  tx_bps: number | null;
}> {
  if (process.platform !== "linux") {
    return { iface: null, rx_bps: null, tx_bps: null };
  }
  try {
    const [routeRaw, devRaw] = await Promise.all([
      fs.readFile("/proc/net/route", "utf8").catch(() => ""),
      fs.readFile("/proc/net/dev", "utf8"),
    ]);
    const devs = parseProcNetDev(devRaw);
    let iface = parseDefaultRouteIface(routeRaw);
    if (!iface || !devs.has(iface)) {
      // Pick first active non-virtual interface with traffic
      for (const [name, counters] of devs) {
        if (/^(lo|docker\d*|br-|veth|virbr|tailscale\d*)/.test(name)) continue;
        if (counters.rx > 0 || counters.tx > 0) {
          iface = name;
          break;
        }
      }
    }
    if (!iface) return { iface: null, rx_bps: null, tx_bps: null };
    const cur = devs.get(iface);
    if (!cur) return { iface, rx_bps: null, tx_bps: null };

    const prev = prevNet;
    prevNet = { tsMs: nowMs, iface, rx: cur.rx, tx: cur.tx };
    if (!prev || prev.iface !== iface || nowMs <= prev.tsMs) {
      return { iface, rx_bps: null, tx_bps: null };
    }
    const dtSec = (nowMs - prev.tsMs) / 1000;
    const dRx = Math.max(0, cur.rx - prev.rx);
    const dTx = Math.max(0, cur.tx - prev.tx);
    return {
      iface,
      rx_bps: Math.round((dRx * 8) / dtSec),
      tx_bps: Math.round((dTx * 8) / dtSec),
    };
  } catch {
    return { iface: null, rx_bps: null, tx_bps: null };
  }
}

let latestLive: NodeMetricsLive | null = null;
const samples: NodeMetricsSample[] = [];
let samplerTimer: NodeJS.Timeout | null = null;
let inflightSample: Promise<NodeMetricsLive> | null = null;

async function collectSample(): Promise<NodeMetricsLive> {
  const nowMs = Date.now();
  const ts = Math.floor(nowMs / 1000);
  const [memory, disk, temp, cpu_pct, netRates, ping] = await Promise.all([
    readMemory(),
    readDisk("/"),
    process.platform === "linux"
      ? readCpuTempLinux()
      : Promise.resolve({ cpu_c: null, sensor: null }),
    readCpuPct(),
    readNetworkStats(nowMs),
    measurePing(),
  ]);

  const rawLoad = os.loadavg();
  const load: [number, number, number] = [
    round2(rawLoad[0] ?? 0),
    round2(rawLoad[1] ?? 0),
    round2(rawLoad[2] ?? 0),
  ];

  const live: NodeMetricsLive = {
    ts,
    hostname: os.hostname(),
    platform: process.platform,
    cpus: Math.max(1, os.cpus().length),
    load,
    cpu_pct,
    uptime_sec: Math.floor(os.uptime()),
    memory,
    disk,
    temp,
    network: {
      iface: netRates.iface,
      rx_bps: netRates.rx_bps,
      tx_bps: netRates.tx_bps,
      ping_ms: ping.ping_ms,
      loss_pct: ping.loss_pct,
      jitter_ms: ping.jitter_ms,
    },
  };

  latestLive = live;
  samples.push({
    t: ts,
    mem: memory.used_pct,
    load: load[0],
    swap: memory.swap_used_gb,
    disk: disk.free_gb,
    temp: temp.cpu_c,
    ping: ping.ping_ms,
  });

  const cutoff = ts - HISTORY_WINDOW_SEC;
  while (samples.length > MAX_SAMPLES || (samples.length > 0 && samples[0].t < cutoff)) {
    samples.shift();
  }

  return live;
}

function triggerSample(): Promise<NodeMetricsLive> {
  if (!inflightSample) {
    inflightSample = collectSample().finally(() => {
      inflightSample = null;
    });
  }
  return inflightSample;
}

export function startMetricsSampler(): void {
  if (samplerTimer) return;
  void triggerSample();
  samplerTimer = setInterval(() => {
    void triggerSample();
  }, SAMPLE_INTERVAL_MS);
  samplerTimer.unref?.();
}

export async function getNodeMetrics(): Promise<NodeMetricsPayload> {
  startMetricsSampler();
  const live = latestLive ?? (await triggerSample());
  const now = Math.floor(Date.now() / 1000);
  const since = now - HISTORY_WINDOW_SEC;
  return {
    live,
    history: {
      since,
      now,
      samples: samples.filter((s) => s.t >= since),
    },
  };
}
