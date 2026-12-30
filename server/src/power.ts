import { execFile } from "node:child_process";

export type NodePowerAction = "suspend" | "poweroff";

export interface ExecOutput {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  file: string,
  args: string[],
  timeoutMs: number
) => Promise<ExecOutput>;

export interface PowerCheckResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface SchedulePowerResult {
  scheduled: boolean;
  alreadyScheduled: boolean;
}

const DEFAULT_DELAY_MS = 350;
const DEDUPE_WINDOW_MS = 5000;

let pendingUntilMs = 0;

function defaultRun(file: string, args: string[], timeoutMs: number): Promise<ExecOutput> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr?.trim() || err.message;
        reject(new Error(msg));
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export function parseNodePowerAction(raw: unknown): NodePowerAction | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean === "suspend" || clean === "poweroff" ? clean : null;
}

export function parseLogindCapability(stdout: string): string | null {
  const m = stdout.match(/"([^"]+)"/);
  return m ? m[1].trim().toLowerCase() : null;
}

export async function checkNodePowerSupport(
  action: NodePowerAction,
  opts?: {
    platform?: NodeJS.Platform;
    run?: ExecRunner;
  }
): Promise<PowerCheckResult> {
  const platform = opts?.platform ?? process.platform;
  const run = opts?.run ?? defaultRun;
  const isPoweroff = action === "poweroff";

  if (platform === "darwin") {
    if (isPoweroff) {
      return {
        ok: false,
        status: 501,
        error: "Apagado remoto no soportado en macOS",
      };
    }
    return { ok: true, status: 200 };
  }

  if (platform !== "linux") {
    return {
      ok: false,
      status: 501,
      error: `${isPoweroff ? "Apagado" : "Suspensión"} no soportado en ${platform}`,
    };
  }

  try {
    const out = await run(
      "busctl",
      [
        "call",
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
        isPoweroff ? "CanPowerOff" : "CanSuspend",
      ],
      2500
    );
    const cap = parseLogindCapability(out.stdout);
    if (cap === "yes") return { ok: true, status: 200 };
    if (cap === "challenge") {
      return {
        ok: false,
        status: 403,
        error: isPoweroff
          ? "Apagar requiere permisos sin contraseña (polkit) en este servidor"
          : "Suspender requiere permisos sin contraseña (polkit) en este servidor",
      };
    }
    if (cap === "no" || cap === "na") {
      return {
        ok: false,
        status: 501,
        error: isPoweroff
          ? "Este servidor no soporta apagado remoto"
          : "Este servidor no soporta suspensión",
      };
    }
  } catch {
    // Fallback below if busctl isn't available.
  }

  try {
    await run("systemctl", ["--version"], 2000);
    return { ok: true, status: 200 };
  } catch {
    return {
      ok: false,
      status: 501,
      error: "No se encontró systemctl en este servidor",
    };
  }
}

export async function checkNodeSuspendSupport(opts?: {
  platform?: NodeJS.Platform;
  run?: ExecRunner;
}): Promise<PowerCheckResult> {
  return checkNodePowerSupport("suspend", opts);
}

export function scheduleNodePowerAction(
  action: NodePowerAction,
  opts?: {
    delayMs?: number;
    platform?: NodeJS.Platform;
    run?: ExecRunner;
    beforeAction?: () => Promise<void>;
    beforeSuspend?: () => Promise<void>;
    onError?: (err: Error) => void;
    nowMs?: number;
  }
): SchedulePowerResult {
  const now = opts?.nowMs ?? Date.now();
  if (now < pendingUntilMs) {
    return { scheduled: true, alreadyScheduled: true };
  }

  const delayMs = Math.max(0, opts?.delayMs ?? DEFAULT_DELAY_MS);
  const platform = opts?.platform ?? process.platform;
  const run = opts?.run ?? defaultRun;
  const beforeAction = opts?.beforeAction ?? opts?.beforeSuspend;
  const onError =
    opts?.onError ?? ((err: Error) => console.error(`[power] ${action} failed: ${err.message}`));

  // Reserve a generous dedupe window while optional pre-action hooks (e.g. turning off HA + BLE lights) run.
  pendingUntilMs = now + Math.max(DEDUPE_WINDOW_MS, delayMs + (beforeAction ? 25_000 : 1000));

  const timer = setTimeout(() => {
    void (async () => {
      if (beforeAction) {
        try {
          await beforeAction();
        } catch (err) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
      const cmd: [string, string[]] =
        action === "poweroff"
          ? ["systemctl", ["poweroff", "--no-ask-password"]]
          : platform === "darwin"
            ? ["pmset", ["sleepnow"]]
            : ["systemctl", ["suspend", "--no-ask-password"]];
      try {
        await run(cmd[0], cmd[1], 10_000);
      } catch (err) {
        pendingUntilMs = 0;
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }, delayMs);
  timer.unref?.();

  return { scheduled: true, alreadyScheduled: false };
}

export function _resetPowerScheduleForTests(): void {
  pendingUntilMs = 0;
}
