import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_SESSION_FILE_BYTES = 512 * 1024;

export interface ParsedFileRef {
  filePath: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface SessionFilePayload {
  path: string;
  displayPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  lineCount: number;
  truncated: boolean;
  binary: boolean;
  content: string;
  mtime: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface ReadSessionFileOptions {
  projectPath?: string | null;
  additionalDirs?: string[];
  touchedFiles?: string[];
  allowedRoots?: string[];
}

export function parseFileReference(raw: string): ParsedFileRef {
  let s = String(raw ?? "").trim();
  if (!s) return { filePath: "" };

  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  // Match #L10-L20 or #L10-20 or #L10
  const hashMatch = s.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    lineStart = Number(hashMatch[1]);
    if (hashMatch[2]) lineEnd = Number(hashMatch[2]);
    s = s.slice(0, hashMatch.index);
  } else {
    // Match :10-20 or :10:5 or :10 (careful not to strip Windows drive letters, though we're POSIX)
    const colonMatch = s.match(/:(\d+)(?:-(\d+)|:(\d+))?$/);
    if (colonMatch) {
      lineStart = Number(colonMatch[1]);
      if (colonMatch[2]) lineEnd = Number(colonMatch[2]);
      s = s.slice(0, colonMatch.index);
    }
  }

  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ""));
    }
  }

  if (lineStart !== undefined && (!Number.isFinite(lineStart) || lineStart < 1)) lineStart = undefined;
  if (lineEnd !== undefined && (!Number.isFinite(lineEnd) || lineEnd < (lineStart ?? 1))) lineEnd = undefined;

  return {
    filePath: s.trim(),
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
  };
}

function expandTilde(p: string): string {
  const home = os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

async function safeRealpath(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

async function isRegularFile(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const normRoot = root.endsWith(path.sep) ? root.slice(0, -1) : root;
  return target === normRoot || target.startsWith(normRoot + path.sep);
}

async function resolveAllowedRoots(opts: ReadSessionFileOptions): Promise<string[]> {
  const candidates = new Set<string>([os.homedir(), os.tmpdir(), "/tmp"]);
  if (opts.projectPath) candidates.add(opts.projectPath);
  for (const d of opts.additionalDirs ?? []) {
    if (d) candidates.add(d);
  }
  for (const d of opts.allowedRoots ?? []) {
    if (d) candidates.add(d);
  }
  const realRoots: string[] = [];
  for (const c of candidates) {
    const r = await safeRealpath(c);
    if (r && !realRoots.includes(r)) realRoots.push(r);
  }
  return realRoots;
}

function formatDisplayPath(resolvedPath: string, roots: string[]): string {
  for (const r of roots) {
    if (r && isWithinRoot(resolvedPath, r)) {
      const rel = path.relative(r, resolvedPath);
      if (rel && !rel.startsWith("..")) return rel;
    }
  }
  const home = os.homedir();
  if (isWithinRoot(resolvedPath, home)) {
    return "~/" + path.relative(home, resolvedPath);
  }
  return resolvedPath;
}

async function resolveCandidatePath(
  filePath: string,
  opts: ReadSessionFileOptions,
  allowedRoots: string[]
): Promise<{ resolved: string; matchedRoot: string } | null> {
  const check = async (candidate: string, matchedRoot: string): Promise<{ resolved: string; matchedRoot: string } | null> => {
    if (!(await isRegularFile(candidate))) return null;
    const real = await safeRealpath(candidate);
    if (!real) return null;
    if (!allowedRoots.some((root) => isWithinRoot(real, root))) return null;
    return { resolved: real, matchedRoot };
  };

  const expanded = expandTilde(filePath);
  const workspaceRoots = [
    ...(opts.projectPath ? [path.resolve(opts.projectPath)] : []),
    ...(opts.additionalDirs ?? []).filter(Boolean).map((d) => path.resolve(d)),
  ];

  // 1. Absolute path
  if (path.isAbsolute(expanded)) {
    const hit = await check(path.resolve(expanded), workspaceRoots[0] ?? "");
    if (hit) return hit;
    return null;
  }

  const cleanRel = expanded.replace(/^\.\/+/, "");
  if (!cleanRel) return null;

  // 2. Touched files suffix match (handles sibling repos mentioned in transcript)
  const suffix = "/" + cleanRel;
  for (const tf of opts.touchedFiles ?? []) {
    if (!tf) continue;
    const normTf = expandTilde(tf);
    if (normTf === cleanRel || normTf.endsWith(suffix)) {
      const hit = await check(path.resolve(normTf), workspaceRoots[0] ?? "");
      if (hit) return hit;
    }
  }

  // 3. Session projectPath + additionalDirs
  for (const root of workspaceRoots) {
    const hit = await check(path.resolve(root, cleanRel), root);
    if (hit) return hit;
  }

  // 4. Parent directory and immediate sibling directories of projectPath (e.g. coherence -> ../interno-corestudio/...)
  if (opts.projectPath) {
    const projAbs = path.resolve(opts.projectPath);
    const parent = path.dirname(projAbs);
    const parentReal = await safeRealpath(parent);
    if (parentReal && allowedRoots.some((root) => isWithinRoot(parentReal, root))) {
      const directParent = await check(path.resolve(parent, cleanRel), parent);
      if (directParent) return directParent;

      const entries = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
      let scanned = 0;
      for (const e of entries) {
        if (scanned >= 60) break;
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const sib = path.join(parent, e.name);
        if (sib === projAbs) continue;
        scanned++;
        const hit = await check(path.resolve(sib, cleanRel), sib);
        if (hit) return hit;
      }
    }
  }

  return null;
}

export async function readSessionFile(
  rawFilePath: string,
  opts: ReadSessionFileOptions = {}
): Promise<SessionFilePayload> {
  const parsed = parseFileReference(rawFilePath);
  if (!parsed.filePath) {
    throw new Error("Indicá la ruta del archivo a abrir");
  }

  const allowedRoots = await resolveAllowedRoots(opts);
  const found = await resolveCandidatePath(parsed.filePath, opts, allowedRoots);
  if (!found) {
    throw new Error(`No se encontró el archivo: ${parsed.filePath}`);
  }

  const st = await fs.stat(found.resolved);
  if (!st.isFile()) {
    throw new Error(`La ruta no es un archivo: ${parsed.filePath}`);
  }

  const toRead = Math.min(st.size, MAX_SESSION_FILE_BYTES);
  const buf = Buffer.alloc(toRead);
  let bytesRead = 0;
  if (toRead > 0) {
    const fh = await fs.open(found.resolved, "r");
    try {
      const res = await fh.read(buf, 0, toRead, 0);
      bytesRead = res.bytesRead;
    } finally {
      await fh.close();
    }
  }

  const slice = buf.subarray(0, bytesRead);
  const probeLen = Math.min(bytesRead, 8192);
  const binary = slice.subarray(0, probeLen).includes(0);
  const content = binary ? "" : slice.toString("utf8");
  const lineCount = binary || content === "" ? 0 : content.split("\n").length;
  const truncated = st.size > MAX_SESSION_FILE_BYTES;
  const name = path.basename(found.resolved);
  const ext = path.extname(name).replace(/^\./, "").toLowerCase();
  const displayRoots = [
    ...(found.matchedRoot ? [found.matchedRoot] : []),
    ...(opts.projectPath ? [path.resolve(opts.projectPath)] : []),
  ];

  return {
    path: found.resolved,
    displayPath: formatDisplayPath(found.resolved, displayRoots),
    name,
    ext,
    sizeBytes: st.size,
    lineCount,
    truncated,
    binary,
    content,
    mtime: st.mtime.toISOString(),
    ...(parsed.lineStart !== undefined ? { lineStart: parsed.lineStart } : {}),
    ...(parsed.lineEnd !== undefined ? { lineEnd: parsed.lineEnd } : {}),
  };
}
