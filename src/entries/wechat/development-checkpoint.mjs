import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { allowedPath, credential } from "./development-source.mjs";

export function openDevelopmentCheckpoint(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS progress(key TEXT PRIMARY KEY, body TEXT NOT NULL);`);
  const get = db.prepare("SELECT body FROM progress WHERE key=?");
  const put = db.prepare(`INSERT INTO progress VALUES(?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body
    WHERE progress.body<>excluded.body`);
  return {
    read(key) { const row = get.get(key); return row ? JSON.parse(row.body) : null; },
    save(key, value) { return put.run(key, JSON.stringify(value)).changes > 0; },
    resetEmptyResult() {
      // Preserve a valid partial draft even if an older runner returned an empty final answer.
      if (this.read("draft")?.edits?.length) db.exec("DELETE FROM progress WHERE key IN ('final','session')");
      else db.exec("DELETE FROM progress");
    },
    delegates() {
      return db.prepare(`SELECT key, body FROM progress WHERE key LIKE 'delegate:%' OR
        (key LIKE 'delegate-draft:%' AND NOT EXISTS (
          SELECT 1 FROM progress finished WHERE finished.key='delegate:' || substr(progress.key,16)
        )) ORDER BY rowid`).all().map(row => ({ state: row.key.startsWith("delegate-draft:") ? "partial" : "complete", ...JSON.parse(row.body) }));
    },
    keys() { return db.prepare("SELECT key FROM progress WHERE key LIKE 'observed:%' ORDER BY rowid").all().map(row => row.key); },
    close: () => db.close(),
  };
}

export function progressKey(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function checkedCheckpoint(result, source) {
  if (typeof result?.summary !== "string" || !result.summary.trim() || result.summary.length > 1500 ||
      !Array.isArray(result.edits) || result.edits.length > 20 || JSON.stringify(result).length > 100_000 ||
      credential.test(JSON.stringify(result))) throw new Error("进度内容超出范围或含有凭据。");
  for (const { path, before, after } of result.edits) {
    if (!allowedPath(path, Boolean(source.financeRevision)) || typeof before !== "string" || typeof after !== "string" || before === after || after.length > 64_000) {
      throw new Error("进度中含有无效编辑。");
    }
    const content = await source.read(path);
    const needle = before.replace(/\r\n/g, "\n");
    const base = content?.replace(/\r\n/g, "\n");
    if (needle ? !base?.includes(needle) || base.indexOf(needle) !== base.lastIndexOf(needle) : source.paths.includes(path)) {
      throw new Error("进度中的编辑无法按固定源码版本定位。");
    }
  }
  return { summary: result.summary.trim(), edits: result.edits };
}
