import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAX_SESSION_FILE_BYTES, parseFileReference, readSessionFile } from "./session-file.js";

test("parseFileReference extracts path and optional line ranges from colon, hash, and file:// refs", () => {
  assert.deepEqual(parseFileReference("supabase/migrations/014_humania_chats.sql"), {
    filePath: "supabase/migrations/014_humania_chats.sql",
  });
  assert.deepEqual(parseFileReference("scripts/achicar-fotos.js:12-28"), {
    filePath: "scripts/achicar-fotos.js",
    lineStart: 12,
    lineEnd: 28,
  });
  assert.deepEqual(parseFileReference("file:///tmp/demo/app.ts#L40-L55"), {
    filePath: "/tmp/demo/app.ts",
    lineStart: 40,
    lineEnd: 55,
  });
  assert.deepEqual(parseFileReference("src/index.ts:9:4"), {
    filePath: "src/index.ts",
    lineStart: 9,
  });
});

test("readSessionFile resolves relative paths in projectPath, sibling repos, and touchedFiles", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ab-sfile-"));
  try {
    const coherence = path.join(root, "coherence");
    const corestudio = path.join(root, "interno-corestudio");
    await fs.mkdir(path.join(coherence, "src"), { recursive: true });
    await fs.mkdir(path.join(corestudio, "supabase", "migrations"), { recursive: true });
    await fs.mkdir(path.join(corestudio, "scripts"), { recursive: true });

    const sqlPath = path.join(corestudio, "supabase", "migrations", "014_humania_chats.sql");
    const jsPath = path.join(corestudio, "scripts", "achicar-fotos.js");
    await fs.writeFile(sqlPath, "CREATE TABLE chats (id uuid);\n", "utf8");
    await fs.writeFile(jsPath, "async function achicarFotos() {\n  return true;\n}\n", "utf8");

    // Resolved via sibling repo lookup from projectPath = coherence
    const sqlRes = await readSessionFile("supabase/migrations/014_humania_chats.sql", {
      projectPath: coherence,
    });
    assert.equal(sqlRes.name, "014_humania_chats.sql");
    assert.equal(sqlRes.ext, "sql");
    assert.equal(sqlRes.binary, false);
    assert.equal(sqlRes.truncated, false);
    assert.equal(sqlRes.content, "CREATE TABLE chats (id uuid);\n");

    // Resolved via touchedFiles even with line suffix
    const jsRes = await readSessionFile("scripts/achicar-fotos.js:1-2", {
      projectPath: coherence,
      touchedFiles: [jsPath],
    });
    assert.equal(jsRes.name, "achicar-fotos.js");
    assert.equal(jsRes.lineStart, 1);
    assert.equal(jsRes.lineEnd, 2);
    assert.match(jsRes.content, /achicarFotos/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("readSessionFile flags binary files, truncates large files, and blocks traversal outside allowed roots", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ab-sfile-sec-"));
  try {
    const binPath = path.join(root, "img.bin");
    const bigPath = path.join(root, "big.txt");
    await fs.writeFile(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await fs.writeFile(bigPath, "a".repeat(MAX_SESSION_FILE_BYTES + 100), "utf8");

    const bin = await readSessionFile("img.bin", { projectPath: root });
    assert.equal(bin.binary, true);
    assert.equal(bin.content, "");

    const big = await readSessionFile("big.txt", { projectPath: root });
    assert.equal(big.truncated, true);
    assert.equal(big.content.length, MAX_SESSION_FILE_BYTES);

    await assert.rejects(() => readSessionFile("/etc/passwd", { projectPath: root }));
    await assert.rejects(() => readSessionFile("../../../../../../etc/passwd", { projectPath: root }));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
