import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RawSession, SessionStatus } from "./types.js";

const run = promisify(execFile);

// Antigravity runs as an embedded hub (`.../agy --hub`) inside Gemini.app / Antigravity.app,
// or as a standalone `agy` CLI process. Using `ps` rather than `pgrep` avoids pgrep's
// ancestor-exclusion rule when invoked from a child process of the hub itself.
const HOST_RE = /(?:^|\/)agy(?:\s|$)|Antigravity\.app/;

export interface AntigravitySummary {
  id: string;
  title: string;
  preview: string;
  status: string;
  source: string;
  agentName: string;
  parentId: string;
  nestingDepth: number;
  notFullyIdle: boolean;
  killed: boolean;
  archived: boolean;
  workspacePaths: string[];
  workspaceName: string;
  projectName: string;
  lastModifiedMs: number;
}

export interface AntigravityAnnotation {
  title: string;
  lastUserViewMs: number;
}

export interface AntigravityState {
  appRunning: boolean;
  summaries: Map<string, AntigravitySummary>;
  annotations: Map<string, AntigravityAnnotation>;
  runningChildren: Map<string, { id: string; name: string; kind: "agent"; startedAt: string }[]>;
}

const SUMMARIES_SQL = `
SELECT
  s.conversation_id,
  s.title,
  s.preview,
  s.last_modified_time,
  s.workspace_uris,
  s.status,
  s.source,
  s.agent_name,
  s.parent_conversation_id,
  s.nesting_depth,
  s.not_fully_idle,
  s.killed,
  COALESCE(f.project, '') AS project,
  COALESCE(f.workspace, '') AS workspace,
  COALESCE(f.archived, 0) AS archived
FROM conversation_summaries s
LEFT JOIN (
  SELECT
    conversation_id,
    MAX(project) AS project,
    MAX(workspace) AS workspace,
    MAX(archived) AS archived
  FROM conversations_fts
  WHERE chunk_index = -1
  GROUP BY conversation_id
) f ON f.conversation_id = s.conversation_id;
`;

async function hostRunning(): Promise<boolean> {
  const { stdout } = await run("ps", ["-axo", "args="]).catch(() => ({ stdout: "" }));
  return stdout.split("\n").some((line) => HOST_RE.test(line.trim()));
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: string[] = [];
    for (const u of arr) {
      if (typeof u !== "string" || u === "") continue;
      if (u.startsWith("file://")) {
        try {
          out.push(fileURLToPath(u));
        } catch {
          out.push(decodeURIComponent(u.replace(/^file:\/\//, "")));
        }
      } else {
        out.push(u);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== "string" || raw === "") return 0;
  // SQLite stores timestamps as "2026-12-08 16:13:53.203957+00:00" (or nanoseconds on CLI).
  // Truncate fractional seconds to 3 digits so Date.parse is reliable across runtimes.
  const normalized = raw.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

const PY_SQLITE_SCRIPT = `
import json, sqlite3, sys
db, sql = sys.argv[1], sys.argv[2]
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1.0)
con.row_factory = sqlite3.Row
rows = [dict(r) for r in con.execute(sql).fetchall()]
print(json.dumps(rows))
`;

async function querySqliteJson(dbPath: string, sql: string): Promise<string> {
  try {
    const { stdout } = await run("sqlite3", ["-cmd", ".timeout 1000", "-json", dbPath, sql]);
    return stdout;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      // sqlite3 existed and failed (e.g. locked DB); still try python3 only if missing
      return "";
    }
    const { stdout } = await run("python3", ["-c", PY_SQLITE_SCRIPT, dbPath, sql]).catch(() => ({
      stdout: "",
    }));
    return stdout;
  }
}

async function readSummaries(dbPath: string): Promise<Map<string, AntigravitySummary>> {
  const out = new Map<string, AntigravitySummary>();
  const exists = await fs.stat(dbPath).catch(() => null);
  if (exists === null) return out;
  const stdout = await querySqliteJson(dbPath, SUMMARIES_SQL);
  const trimmed = stdout.trim();
  if (trimmed === "") return out;
  let rows: any[];
  try {
    rows = JSON.parse(trimmed);
  } catch {
    return out;
  }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (typeof r.conversation_id !== "string" || r.conversation_id === "") continue;
    out.set(r.conversation_id, {
      id: r.conversation_id,
      title: typeof r.title === "string" ? r.title : "",
      preview: typeof r.preview === "string" ? r.preview : "",
      status: typeof r.status === "string" ? r.status : "",
      source: typeof r.source === "string" ? r.source : "",
      agentName: typeof r.agent_name === "string" ? r.agent_name : "",
      parentId: typeof r.parent_conversation_id === "string" ? r.parent_conversation_id : "",
      nestingDepth: Number(r.nesting_depth ?? 0) || 0,
      notFullyIdle: Boolean(r.not_fully_idle),
      killed: Boolean(r.killed),
      archived: Boolean(r.archived),
      workspacePaths: parseWorkspaceUris(r.workspace_uris),
      workspaceName: typeof r.workspace === "string" ? r.workspace : "",
      projectName: typeof r.project === "string" ? r.project : "",
      lastModifiedMs: parseTimestampMs(r.last_modified_time),
    });
  }
  return out;
}

function unescapePbtxt(s: string): string {
  return s.replace(/\\(["\\nrt])/g, (_, c) => {
    if (c === "n") return "\n";
    if (c === "r") return "\r";
    if (c === "t") return "\t";
    return c;
  });
}

async function readAnnotations(dir: string): Promise<Map<string, AntigravityAnnotation>> {
  const out = new Map<string, AntigravityAnnotation>();
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    files
      .filter((f) => f.endsWith(".pbtxt"))
      .map(async (f) => {
        const raw = await fs.readFile(path.join(dir, f), "utf8").catch(() => "");
        if (raw === "") return;
        const id = path.basename(f, ".pbtxt");
        const titleMatch = raw.match(/title:\s*"((?:[^"\\]|\\.)*)"/);
        const viewMatch = raw.match(/last_user_view_time:\s*\{\s*seconds:\s*(\d+)/);
        out.set(id, {
          title: titleMatch ? unescapePbtxt(titleMatch[1]) : "",
          lastUserViewMs: viewMatch ? Number(viewMatch[1]) * 1000 : 0,
        });
      })
  );
  return out;
}

export async function readAntigravityState(roots: string | string[]): Promise<AntigravityState> {
  const dirs = Array.isArray(roots) ? roots : [roots];
  const [appRunning, perDir] = await Promise.all([
    hostRunning(),
    Promise.all(
      dirs.map(async (root) => {
        const [summaries, annotations] = await Promise.all([
          readSummaries(path.join(root, "conversation_summaries.db")),
          readAnnotations(path.join(root, "annotations")),
        ]);
        return { summaries, annotations };
      })
    ),
  ]);

  const summaries = new Map<string, AntigravitySummary>();
  const annotations = new Map<string, AntigravityAnnotation>();
  for (const d of perDir) {
    for (const [id, s] of d.summaries) {
      const prev = summaries.get(id);
      if (!prev || s.lastModifiedMs >= prev.lastModifiedMs) summaries.set(id, s);
    }
    for (const [id, a] of d.annotations) {
      const prev = annotations.get(id);
      if (!prev || a.lastUserViewMs >= prev.lastUserViewMs) annotations.set(id, a);
    }
  }

  const runningChildren = new Map<string, { id: string; name: string; kind: "agent"; startedAt: string }[]>();
  for (const s of summaries.values()) {
    if (s.parentId === "" || s.killed || !/RUNNING/i.test(s.status)) continue;
    const list = runningChildren.get(s.parentId) ?? [];
    list.push({
      id: s.id,
      name: s.agentName || s.title || "subagent",
      kind: "agent",
      startedAt: s.lastModifiedMs > 0 ? new Date(s.lastModifiedMs).toISOString() : "",
    });
    runningChildren.set(s.parentId, list);
  }

  return { appRunning, summaries, annotations, runningChildren };
}

export function primaryWorkspace(summary: AntigravitySummary | undefined): {
  projectPath: string | null;
  projectSlug: string;
  singleWorkspace: boolean;
} {
  if (!summary) return { projectPath: null, projectSlug: "antigravity", singleWorkspace: false };
  const paths = summary.workspacePaths;
  if (paths.length === 0) {
    return {
      projectPath: null,
      projectSlug: summary.projectName || summary.workspaceName || "antigravity",
      singleWorkspace: false,
    };
  }
  const preferred =
    (summary.workspaceName !== ""
      ? paths.find((p) => path.basename(p) === summary.workspaceName)
      : undefined) ?? paths[0];
  return {
    projectPath: preferred,
    projectSlug: path.basename(preferred) || summary.projectName || "antigravity",
    singleWorkspace: paths.length === 1,
  };
}

export async function readGitBranch(dir: string | null): Promise<string | null> {
  if (dir === null || dir === "") return null;
  const head = await fs.readFile(path.join(dir, ".git", "HEAD"), "utf8").catch(() => "");
  const m = head.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
  return m ? m[1] : null;
}

// Antigravity's SQLite summary tracks the live cascade run status directly, so it
// overrides the transcript heuristic when present (e.g. a cancelled turn mid-tool-call
// goes back to IDLE instead of looking stuck in working).
export function deriveAntigravityStatus(
  raw: RawSession,
  summary: AntigravitySummary | undefined
): SessionStatus {
  if (!summary || summary.status === "") return raw.status;
  if (/WAITING/i.test(summary.status)) return "waiting_user";
  if (/RUNNING/i.test(summary.status)) return raw.pendingQuestion !== null ? "waiting_user" : "working";
  if (/IDLE/i.test(summary.status)) return raw.messageCount > 0 ? "waiting_user" : "idle";
  return raw.status;
}
