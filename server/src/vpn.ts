import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";

export type VpnAction = "up" | "down" | "sync";

export interface NodeVpnState {
  available: boolean;
  connected: boolean;
  iface: string | null;
  handshake: number | null;
  rx: number | null;
  tx: number | null;
  endpoint: string | null;
  routes: number;
  appConflict: boolean;
  needsHelper: boolean;
  platform: string;
  hostname: string;
  error?: string;
  warning?: string;
}

export interface VpnHostEntry {
  id: string;
  name: string;
  isLocal: boolean;
  online: boolean;
  vpn: NodeVpnState | null;
  error?: string;
}

export interface VpnFleetState {
  activeHostId: string | null;
  activeHostIds: string[];
  conflict: boolean;
  hosts: VpnHostEntry[];
  switching: boolean;
  checkedAt: string;
}

export interface VpnSwitchResult {
  ok: true;
  target: string;
  disconnected: string[];
  connected: string | null;
  warnings: string[];
  state: VpnFleetState;
}

export class VpnActionError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = "VpnActionError";
    this.status = status;
  }
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  file: string,
  args: string[],
  timeoutMs: number
) => Promise<ExecOutput>;

export interface VpnDeps {
  platform?: NodeJS.Platform;
  hostname?: string;
  run?: ExecRunner;
  fileExists?: (path: string) => boolean;
  fetchFn?: typeof fetch;
  darwinUrl?: string;
  darwinHelper?: string;
  darwinCli?: string;
  linuxHelper?: string;
  linuxIface?: string;
}

const DEFAULT_DARWIN_URL = "http://127.0.0.1:7171";
const DEFAULT_DARWIN_HELPER = "/usr/local/libexec/picallex-vpn-helper";
const DEFAULT_DARWIN_CLI = "/usr/local/bin/picallex-vpn";
const DEFAULT_LINUX_HELPER = "/usr/local/libexec/picallex-vpn-linux-helper";
const DEFAULT_LINUX_IFACE = "picallex";

function defaultRun(file: string, args: string[], timeoutMs: number): Promise<ExecOutput> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr?.trim() || stdout?.trim() || err.message;
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export function parseVpnAction(raw: unknown): VpnAction | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  if (clean === "up" || clean === "connect") return "up";
  if (clean === "down" || clean === "disconnect") return "down";
  if (clean === "sync") return "sync";
  return null;
}

export function parseHelperShowOutput(stdout: string): {
  handshake: number | null;
  rx: number | null;
  tx: number | null;
  endpoint: string | null;
  routes: number | null;
} {
  let handshake: number | null = null;
  let rx: number | null = null;
  let tx: number | null = null;
  let endpoint: string | null = null;
  let routes: number | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const [kind, ...vals] = parts;
    if (kind === "handshake") {
      const n = Number(vals[0]);
      if (Number.isFinite(n) && n > 0) handshake = n;
    } else if (kind === "transfer" && vals.length >= 2) {
      const r = Number(vals[0]);
      const t = Number(vals[1]);
      if (Number.isFinite(r) && Number.isFinite(t)) {
        rx = r;
        tx = t;
      }
    } else if (kind === "endpoint") {
      endpoint = vals[0];
    } else if (kind === "routes") {
      const n = Number(vals[0]);
      if (Number.isFinite(n) && n >= 0) routes = Math.trunc(n);
    }
  }

  return { handshake, rx, tx, endpoint, routes };
}

export function parseLinuxStatusOutput(stdout: string): {
  connected: boolean;
  iface: string | null;
  configured: boolean;
  routes: number;
} {
  let connected = false;
  let iface: string | null = null;
  let configured = false;
  let routes = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const [key, val] = parts;
    if (key === "connected") connected = val === "1" || val === "true";
    else if (key === "iface") iface = val || null;
    else if (key === "configured") configured = val === "1" || val === "true";
    else if (key === "routes") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0) routes = Math.trunc(n);
    }
  }

  return { connected, iface, configured, routes };
}

function isSudoPasswordError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("password is required") ||
    lower.includes("no tty present") ||
    lower.includes("terminal is required") ||
    lower.includes("not allowed to execute")
  );
}

async function checkLinuxLinkUp(iface: string, run: ExecRunner): Promise<boolean> {
  try {
    const out = await run("ip", ["link", "show", iface], 2000);
    return out.stdout.includes(iface);
  } catch {
    return false;
  }
}

interface PvpnApiState {
  connected?: boolean;
  iface?: string | null;
  app_conflict?: boolean;
  tunnel?: {
    handshake?: number;
    rx?: number;
    tx?: number;
    endpoint?: string;
  };
  routes?: number;
  error?: string | null;
  warning?: string | null;
}

async function getDarwinVpnState(deps: Required<VpnDeps>): Promise<NodeVpnState> {
  const base: NodeVpnState = {
    available: false,
    connected: false,
    iface: null,
    handshake: null,
    rx: null,
    tx: null,
    endpoint: null,
    routes: 0,
    appConflict: false,
    needsHelper: false,
    platform: deps.platform,
    hostname: deps.hostname,
  };

  try {
    const res = await deps.fetchFn(`${deps.darwinUrl.replace(/\/+$/, "")}/api/state`, {
      method: "GET",
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data = (await res.json()) as PvpnApiState;
      const t = data.tunnel ?? {};
      return {
        ...base,
        available: true,
        connected: Boolean(data.connected),
        iface: typeof data.iface === "string" && data.iface ? data.iface : null,
        handshake: typeof t.handshake === "number" && t.handshake > 0 ? t.handshake : null,
        rx: typeof t.rx === "number" ? t.rx : null,
        tx: typeof t.tx === "number" ? t.tx : null,
        endpoint: typeof t.endpoint === "string" && t.endpoint ? t.endpoint : null,
        routes: typeof data.routes === "number" ? data.routes : 0,
        appConflict: Boolean(data.app_conflict),
        ...(data.error ? { error: String(data.error) } : {}),
        ...(data.warning ? { warning: String(data.warning) } : {}),
      };
    }
  } catch {
    // Fallback to helper below if local pvpn HTTP UI isn't running.
  }

  if (deps.fileExists(deps.darwinHelper)) {
    try {
      const ifOut = await deps.run("sudo", ["-n", deps.darwinHelper, "iface"], 2500);
      const dev = ifOut.stdout.trim() || null;
      let details = { handshake: null as number | null, rx: null as number | null, tx: null as number | null, endpoint: null as string | null, routes: null as number | null };
      if (dev) {
        const showOut = await deps.run("sudo", ["-n", deps.darwinHelper, "show"], 2500).catch(() => ({ stdout: "", stderr: "" }));
        details = parseHelperShowOutput(showOut.stdout);
      }
      return {
        ...base,
        available: true,
        connected: Boolean(dev),
        iface: dev,
        handshake: details.handshake,
        rx: details.rx,
        tx: details.tx,
        endpoint: details.endpoint,
        routes: details.routes ?? 0,
      };
    } catch (e) {
      const msg = (e as Error).message;
      return {
        ...base,
        available: false,
        needsHelper: isSudoPasswordError(msg),
        error: isSudoPasswordError(msg)
          ? "sudo pide contraseña para picallex-vpn en Mac (corré ./install.sh)"
          : msg,
      };
    }
  }

  return {
    ...base,
    available: false,
    error: "picallex-vpn no está instalado o no está corriendo en 127.0.0.1:7171",
  };
}

async function getLinuxVpnState(deps: Required<VpnDeps>): Promise<NodeVpnState> {
  const base: NodeVpnState = {
    available: false,
    connected: false,
    iface: null,
    handshake: null,
    rx: null,
    tx: null,
    endpoint: null,
    routes: 0,
    appConflict: false,
    needsHelper: false,
    platform: deps.platform,
    hostname: deps.hostname,
  };

  if (deps.fileExists(deps.linuxHelper)) {
    try {
      const stOut = await deps.run("sudo", ["-n", deps.linuxHelper, "status"], 2500);
      const parsed = parseLinuxStatusOutput(stOut.stdout);
      let details = {
        handshake: null as number | null,
        rx: null as number | null,
        tx: null as number | null,
        endpoint: null as string | null,
        routes: null as number | null,
      };
      if (parsed.connected) {
        const showOut = await deps
          .run("sudo", ["-n", deps.linuxHelper, "show"], 2500)
          .catch(() => ({ stdout: "", stderr: "" }));
        details = parseHelperShowOutput(showOut.stdout);
      }
      return {
        ...base,
        available: parsed.configured || parsed.connected,
        connected: parsed.connected,
        iface: parsed.connected ? (parsed.iface ?? deps.linuxIface) : null,
        handshake: details.handshake,
        rx: details.rx,
        tx: details.tx,
        endpoint: details.endpoint,
        routes: details.routes ?? parsed.routes,
        ...(!parsed.configured && !parsed.connected
          ? { error: "Falta configurar el túnel (/etc/wireguard/picallex.conf). Corré sudo linux/setup.sh <tunel.conf>." }
          : {}),
      };
    } catch (e) {
      const msg = (e as Error).message;
      const linkUp = await checkLinuxLinkUp(deps.linuxIface, deps.run);
      return {
        ...base,
        available: false,
        connected: linkUp,
        iface: linkUp ? deps.linuxIface : null,
        needsHelper: isSudoPasswordError(msg),
        error: isSudoPasswordError(msg)
          ? "Falta instalar sudoers para picallex-vpn (corré ./linux/install-helper.sh)"
          : msg,
      };
    }
  }

  const linkUp = await checkLinuxLinkUp(deps.linuxIface, deps.run);
  return {
    ...base,
    available: false,
    connected: linkUp,
    iface: linkUp ? deps.linuxIface : null,
    needsHelper: true,
    error: "Falta instalar el helper Linux de picallex-vpn (corré ./linux/install-helper.sh)",
  };
}

function resolveDeps(opts?: VpnDeps): Required<VpnDeps> {
  return {
    platform: opts?.platform ?? process.platform,
    hostname: opts?.hostname ?? os.hostname(),
    run: opts?.run ?? defaultRun,
    fileExists: opts?.fileExists ?? existsSync,
    fetchFn: opts?.fetchFn ?? fetch,
    darwinUrl: opts?.darwinUrl ?? (process.env.PICALLEX_VPN_URL || DEFAULT_DARWIN_URL),
    darwinHelper: opts?.darwinHelper ?? (process.env.PICALLEX_VPN_HELPER || DEFAULT_DARWIN_HELPER),
    darwinCli: opts?.darwinCli ?? (process.env.PICALLEX_VPN_CLI || DEFAULT_DARWIN_CLI),
    linuxHelper: opts?.linuxHelper ?? (process.env.PICALLEX_VPN_LINUX_HELPER || DEFAULT_LINUX_HELPER),
    linuxIface: opts?.linuxIface ?? (process.env.PICALLEX_VPN_IFACE || DEFAULT_LINUX_IFACE),
  };
}

export async function getNodeVpnState(opts?: VpnDeps): Promise<NodeVpnState> {
  const deps = resolveDeps(opts);
  if (deps.platform === "darwin") return getDarwinVpnState(deps);
  if (deps.platform === "linux") return getLinuxVpnState(deps);
  return {
    available: false,
    connected: false,
    iface: null,
    handshake: null,
    rx: null,
    tx: null,
    endpoint: null,
    routes: 0,
    appConflict: false,
    needsHelper: false,
    platform: deps.platform,
    hostname: deps.hostname,
    error: `picallex-vpn no soportado en ${deps.platform}`,
  };
}

export async function runNodeVpnAction(action: VpnAction, opts?: VpnDeps): Promise<NodeVpnState> {
  const deps = resolveDeps(opts);

  if (deps.platform === "darwin") {
    const endpointMap: Record<VpnAction, string> = {
      up: "/api/connect",
      down: "/api/disconnect",
      sync: "/api/sync",
    };
    const timeoutMs = action === "sync" ? 25_000 : 15_000;
    try {
      const res = await deps.fetchFn(`${deps.darwinUrl.replace(/\/+$/, "")}${endpointMap[action]}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        let msg = `picallex-vpn HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (typeof data.error === "string" && data.error) msg = data.error;
        } catch {
          /* ignore */
        }
        throw new VpnActionError(msg, res.status >= 400 && res.status < 500 ? 400 : 502);
      }
      return getDarwinVpnState(deps);
    } catch (e) {
      if (e instanceof VpnActionError) throw e;
      // Fallback to CLI when pvpn HTTP UI isn't running.
      if (deps.fileExists(deps.darwinCli)) {
        try {
          await deps.run(deps.darwinCli, [action], timeoutMs);
          return getDarwinVpnState(deps);
        } catch (cliErr) {
          throw new VpnActionError((cliErr as Error).message, 502);
        }
      }
      throw new VpnActionError(
        `No se pudo contactar a picallex-vpn en ${deps.darwinUrl}: ${(e as Error).message}`,
        502
      );
    }
  }

  if (deps.platform === "linux") {
    if (!deps.fileExists(deps.linuxHelper)) {
      throw new VpnActionError(
        "Falta instalar el helper Linux de picallex-vpn (corré ./linux/install-helper.sh)",
        501
      );
    }
    const timeoutMs = action === "sync" ? 25_000 : 15_000;
    try {
      await deps.run("sudo", ["-n", deps.linuxHelper, action], timeoutMs);
    } catch (e) {
      const msg = (e as Error).message;
      if (isSudoPasswordError(msg)) {
        throw new VpnActionError(
          "sudo pide contraseña: corré ./linux/install-helper.sh en este servidor",
          403
        );
      }
      throw new VpnActionError(msg || `picallex-vpn ${action} falló`, 502);
    }
    return getLinuxVpnState(deps);
  }

  throw new VpnActionError(`picallex-vpn no soportado en ${deps.platform}`, 501);
}

export function buildVpnFleetState(hosts: VpnHostEntry[], switching: boolean): VpnFleetState {
  const activeHostIds = hosts
    .filter((h) => h.online && h.vpn?.connected)
    .map((h) => h.id);
  return {
    activeHostId: activeHostIds.length === 1 ? activeHostIds[0] : null,
    activeHostIds,
    conflict: activeHostIds.length > 1,
    hosts,
    switching,
    checkedAt: new Date().toISOString(),
  };
}

let vpnSwitchInFlight = false;

export function isVpnSwitchInFlight(): boolean {
  return vpnSwitchInFlight;
}

export interface VpnSwitchOps {
  readHosts: () => Promise<VpnHostEntry[]>;
  runAction: (hostId: string, action: VpnAction) => Promise<NodeVpnState>;
}

export async function orchestrateVpnSwitch(
  rawTarget: string,
  ops: VpnSwitchOps
): Promise<VpnSwitchResult> {
  const target = rawTarget.trim();
  if (!target) {
    throw new VpnActionError("Falta indicar el servidor destino (target)", 400);
  }
  if (vpnSwitchInFlight) {
    throw new VpnActionError("Ya hay un cambio de VPN en curso", 409);
  }

  vpnSwitchInFlight = true;
  try {
    const hosts = await ops.readHosts();
    const warnings: string[] = [];
    const disconnected: string[] = [];
    let connected: string | null = null;

    if (target === "off") {
      const activeOnline = hosts.filter((h) => h.online && h.vpn?.connected);
      for (const h of activeOnline) {
        if (!h.vpn?.available) {
          throw new VpnActionError(
            h.vpn?.error || `No se puede desconectar la VPN en ${h.name}`,
            h.vpn?.needsHelper ? 501 : 502
          );
        }
        await ops.runAction(h.id, "down");
        disconnected.push(h.id);
      }
      const nextHosts = await ops.readHosts();
      return {
        ok: true,
        target: "off",
        disconnected,
        connected: null,
        warnings,
        state: buildVpnFleetState(nextHosts, false),
      };
    }

    const targetHost = hosts.find((h) => h.id === target);
    if (!targetHost) {
      throw new VpnActionError(`Servidor no encontrado: ${target}`, 404);
    }
    if (!targetHost.online) {
      throw new VpnActionError(`${targetHost.name} está offline`, 503);
    }
    if (!targetHost.vpn?.available) {
      throw new VpnActionError(
        targetHost.vpn?.error || `picallex-vpn no está disponible en ${targetHost.name}`,
        targetHost.vpn?.needsHelper ? 501 : 503
      );
    }
    if (targetHost.vpn.appConflict) {
      throw new VpnActionError(
        `Desconectá primero el túnel de la app oficial de WireGuard en ${targetHost.name}`,
        409
      );
    }

    // 1. Validate & disconnect EVERY OTHER online host that currently has the VPN connected,
    //    BEFORE bringing up the target host (same WireGuard key cannot be active on two hosts).
    const others = hosts.filter((h) => h.id !== targetHost.id);
    for (const other of others) {
      if (!other.online) {
        warnings.push(`${other.name} está offline (se omitió desconexión)`);
        continue;
      }
      if (other.vpn?.connected) {
        if (!other.vpn.available) {
          throw new VpnActionError(
            `La VPN está activa en ${other.name} pero no se puede desconectar automáticamente: ${other.vpn.error || "helper faltante"}`,
            other.vpn.needsHelper ? 501 : 502
          );
        }
      }
    }

    for (const other of others) {
      if (other.online && other.vpn?.connected) {
        try {
          await ops.runAction(other.id, "down");
          disconnected.push(other.id);
        } catch (e) {
          throw new VpnActionError(
            `No se pudo desconectar la VPN en ${other.name}: ${(e as Error).message}`,
            e instanceof VpnActionError ? e.status : 502
          );
        }
      }
    }

    // 2. Connect the target host (or bounce if there was a dual-key conflict so handshake refreshes).
    if (!targetHost.vpn.connected) {
      await ops.runAction(targetHost.id, "up");
      connected = targetHost.id;
    }

    const nextHosts = await ops.readHosts();
    return {
      ok: true,
      target: targetHost.id,
      disconnected,
      connected,
      warnings,
      state: buildVpnFleetState(nextHosts, false),
    };
  } finally {
    vpnSwitchInFlight = false;
  }
}

export function _resetVpnSwitchLockForTests(): void {
  vpnSwitchInFlight = false;
}
