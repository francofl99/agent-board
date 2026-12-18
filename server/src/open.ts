import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { LinkBrowser } from "./config.js";
import type { Client, Provider } from "./types.js";

const run = promisify(execFile);

export type OpenTarget =
  | "claude-cli"
  | "claude-desktop"
  | "codex-cli"
  | "codex-desktop"
  | "antigravity-desktop"
  | "antigravity-cli"
  | "ssh-claude-cli"
  | "ssh-codex-cli"
  | "ssh-antigravity-cli"
  | "ssh-shell";

export interface OpenOption {
  target: OpenTarget;
  label: string;
  hint: string; // the actual command/URL, shown in the menu so nothing is magic
}

export function optionsFor(provider: Provider, sessionId: string): OpenOption[] {
  if (provider === "codex") {
    return [
      { target: "codex-cli", label: "Codex CLI", hint: `codex resume ${sessionId}` },
      { target: "codex-desktop", label: "Codex Desktop", hint: `codex://threads/${sessionId}` },
    ];
  }
  if (provider === "antigravity") {
    return [
      { target: "antigravity-desktop", label: "Antigravity", hint: "open -a Gemini" },
      { target: "antigravity-cli", label: "Antigravity CLI", hint: `agy --resume ${sessionId}` },
    ];
  }
  return [
    { target: "claude-cli", label: "Claude CLI", hint: `claude --resume ${sessionId}` },
    { target: "claude-desktop", label: "Claude Desktop", hint: "claude://resume" },
  ];
}

export function defaultTarget(provider: Provider, client: Client): OpenTarget {
  const desktop = client === "desktop";
  if (provider === "codex") return desktop ? "codex-desktop" : "codex-cli";
  if (provider === "antigravity") return desktop ? "antigravity-desktop" : "antigravity-cli";
  return desktop ? "claude-desktop" : "claude-cli";
}

export function remoteOptionsFor(
  provider: Provider,
  rawSessionId: string,
  sshHost: string,
  cwd: string
): OpenOption[] {
  const host = sshHost.trim();
  if (host === "") return [];
  const shellOpt: OpenOption = {
    target: "ssh-shell",
    label: "Terminal SSH",
    hint: cwd ? `ssh -t ${host} (cd ${cwd})` : `ssh -t ${host}`,
  };
  if (provider === "codex") {
    return [
      { target: "ssh-codex-cli", label: "Codex CLI (SSH)", hint: `ssh -t ${host} codex resume ${rawSessionId}` },
      shellOpt,
    ];
  }
  if (provider === "antigravity") {
    return [
      {
        target: "ssh-antigravity-cli",
        label: "Antigravity CLI (SSH)",
        hint: `ssh -t ${host} agy --resume ${rawSessionId}`,
      },
      shellOpt,
    ];
  }
  return [
    { target: "ssh-claude-cli", label: "Claude CLI (SSH)", hint: `ssh -t ${host} claude --resume ${rawSessionId}` },
    shellOpt,
  ];
}

export function remoteDefaultTarget(provider: Provider, sshHost: string): OpenTarget | "" {
  if (sshHost.trim() === "") return "";
  if (provider === "codex") return "ssh-codex-cli";
  if (provider === "antigravity") return "ssh-antigravity-cli";
  return "ssh-claude-cli";
}

function appleScriptString(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function shQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// A CLI session resumes in a real terminal: there is no URL scheme for it, and
// spawning the agent headless would defeat the point (the work happens in the CLI).
async function openTerminal(cwd: string, command: string): Promise<void> {
  const shell = `cd ${JSON.stringify(cwd || process.env.HOME || "~")} && ${command}`;
  const script = `tell application "Terminal"\nactivate\ndo script ${appleScriptString(shell)}\nend tell`;
  await run("osascript", ["-e", script]);
}

async function itermRunning(): Promise<boolean> {
  return run("pgrep", ["-x", "iTerm2"]).then(
    () => true,
    () => false
  );
}

// jira-autopilot dispatches its workers as iTerm tabs, so it starts in one too; Terminal can
// only open a window without accessibility permission, hence the fallback stays a window.
// Launching via `create tab/window ... command` (instead of `write text` on `current session`)
// guarantees the command runs inside the newly created tab and never types into an existing session.
export async function openTerminalTab(cwd: string, command: string): Promise<"iTerm" | "Terminal"> {
  if (!(await itermRunning())) {
    await openTerminal(cwd, command);
    return "Terminal";
  }
  const scriptPath = path.join(os.tmpdir(), `agent-board-tab-${crypto.randomBytes(6).toString("hex")}.sh`);
  const targetDir = cwd || os.homedir();
  const lines = [
    "#!/bin/zsh",
    'rm -f "$0"',
    "unset TMUX",
    '[ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile" 2>/dev/null || true',
    '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" 2>/dev/null || true',
    `cd ${shQuote(targetDir)} && ${command}`,
    "exec /bin/zsh -l",
  ];
  await fs.writeFile(scriptPath, lines.join("\n") + "\n", { mode: 0o700 });

  const launchCmd = appleScriptString(`/bin/zsh ${scriptPath}`);
  const script = [
    'tell application "iTerm"',
    "activate",
    "try",
    "if (count of windows) = 0 then",
    `create window with default profile command ${launchCmd}`,
    "else",
    "tell current window",
    `set newTab to (create tab with default profile command ${launchCmd})`,
    "select newTab",
    "end tell",
    "end if",
    "on error",
    `create window with default profile command ${launchCmd}`,
    "end try",
    "end tell",
  ].join("\n");
  try {
    await run("osascript", ["-e", script]);
  } catch (e) {
    await fs.unlink(scriptPath).catch(() => {});
    throw e;
  }
  return "iTerm";
}

export async function openSession(
  target: OpenTarget,
  sessionId: string,
  cwd: string
): Promise<string> {
  switch (target) {
    case "claude-cli":
      await openTerminal(cwd, `claude --resume ${sessionId}`);
      return `claude --resume ${sessionId}`;
    case "claude-desktop": {
      const url = `claude://resume?session=${encodeURIComponent(sessionId)}&folder=${encodeURIComponent(cwd)}`;
      await run("open", [url]);
      return url;
    }
    case "codex-cli":
      await openTerminal(cwd, `codex resume ${sessionId}`);
      return `codex resume ${sessionId}`;
    case "codex-desktop": {
      const url = `codex://threads/${sessionId}`;
      await run("open", [url]);
      return url;
    }
    case "antigravity-desktop": {
      const hasStandalone = await fs.stat("/Applications/Antigravity.app").then(() => true, () => false);
      const app = hasStandalone ? "Antigravity" : "Gemini";
      await run("open", ["-a", app]);
      return `open -a ${app}`;
    }
    case "antigravity-cli":
      await openTerminalTab(cwd, `agy --resume ${shQuote(sessionId)}`);
      return `agy --resume ${sessionId}`;
    default:
      throw new Error(`Target local no soportado: ${target}`);
  }
}

const SAFE_SSH_HOST_RE = /^[a-zA-Z0-9._@:-]+$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._:-]+$/;
const SAFE_TMUX_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?::\d+\.\d+)?$/;

export async function openRemoteSession(
  target: OpenTarget,
  sshHost: string,
  rawSessionId: string,
  cwd: string
): Promise<string> {
  const host = sshHost.trim();
  if (!SAFE_SSH_HOST_RE.test(host)) {
    throw new Error("SSH host inválido o no configurado para este servidor remoto");
  }
  if (!SAFE_SESSION_ID_RE.test(rawSessionId)) {
    throw new Error("ID de sesión inválido");
  }
  let inner = "";
  if (target === "ssh-claude-cli") inner = `claude --resume ${shQuote(rawSessionId)}`;
  else if (target === "ssh-codex-cli") inner = `codex resume ${shQuote(rawSessionId)}`;
  else if (target === "ssh-antigravity-cli") inner = `agy --resume ${shQuote(rawSessionId)}`;
  else if (target === "ssh-shell") inner = "";
  else throw new Error(`Target remoto no soportado: ${target}`);

  const cdPart = cwd ? `cd ${shQuote(cwd)} && ` : "";
  const execShell = 'exec "${SHELL:-/bin/bash}" -l';
  const body =
    inner !== ""
      ? `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${cdPart}${inner}; ${execShell}`
      : `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${cdPart}${execShell}`;
  const cmd = `ssh -t ${shQuote(host)} ${shQuote(body)}`;
  await openTerminalTab(os.homedir(), cmd);
  return cmd;
}

export async function attachRemoteTmux(
  sshHost: string,
  rawTmuxSession: string
): Promise<{ app: "iTerm" | "Terminal"; tmuxSession: string }> {
  const host = sshHost.trim();
  if (!SAFE_SSH_HOST_RE.test(host)) {
    throw new Error("Configurá sshHost en Ajustes → Servidores remotos para abrir tmux por SSH");
  }
  if (!SAFE_TMUX_RE.test(rawTmuxSession)) {
    throw new Error("Nombre de sesión tmux inválido");
  }
  const colon = rawTmuxSession.indexOf(":");
  const attachPart =
    colon === -1
      ? `tmux attach -t ${shQuote(rawTmuxSession)}`
      : (() => {
          const sess = rawTmuxSession.slice(0, colon);
          const dot = rawTmuxSession.indexOf(".", colon);
          const win = dot === -1 ? rawTmuxSession : rawTmuxSession.slice(0, dot);
          return `tmux select-window -t ${shQuote(win)} \\; select-pane -t ${shQuote(rawTmuxSession)} \\; attach -t ${shQuote(sess)}`;
        })();
  const remoteCmd = `export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ${attachPart}`;
  const app = await openTerminalTab(os.homedir(), `ssh -t ${shQuote(host)} ${shQuote(remoteCmd)}`);
  return { app, tmuxSession: rawTmuxSession };
}

export async function revealFile(filePath: string): Promise<void> {
  await run("open", ["-R", filePath]);
}

export async function openLink(url: string, browser: LinkBrowser): Promise<void> {
  if (browser.profileDirectory === "") {
    await run("open", [url]);
    return;
  }
  await run("open", ["-na", browser.app, "--args", `--profile-directory=${browser.profileDirectory}`, url]);
}
