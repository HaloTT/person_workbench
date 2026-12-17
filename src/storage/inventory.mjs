import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { wikiFiles } from "./wiki-files.mjs";
import { parsePage } from "../knowledge/markdown.mjs";
import { dayMs, defaultRetentionDays, isUploadId } from "../submissions/upload-media-store.mjs";
import { fileInfo, files, openDatabase, requireStorage, taskIdPattern } from "./paths.mjs";

const archive = "video-archive";
const actions = { remove: "移出任务", release: "释放视频", delete: "删除资料" };
// Older databases may lack playback, annotation and revision records.
const noteTables = [
  "reading_answers", "reading_exercises", "reading_progress", "reading_personal_text",
  "reading_playback", "reading_annotations", "library_corrections", "note_revisions",
];
const receiptKey = randomBytes(32);

function collectFiles(root, paths) {
  return paths.flatMap(path => {
    const info = fileInfo(join(root, path), { allowShared: true });
    return info ? [{ path, bytes: info.size, modified: info.mtimeMs, inode: info.ino, copies: info.nlink }] : [];
  });
}

const sum = list => list.reduce((total, file) => total + file.bytes, 0);
const mediaPaths = id => isUploadId(id) ? ["uploads/" + id, archive + "/" + id + ".mp4", archive + "/" + id + ".cut.mp4"] : [];
const notePaths = id => ["notes/" + id + "/index.html", "notes/" + id + "/note.json"];

function inventory(db, root) {
  const retention = db.prepare("SELECT retention_days FROM video_storage_settings WHERE id=1").get()?.retention_days ?? defaultRetentionDays;
  const originals = collectFiles(root, files(join(root, "uploads")).filter(isUploadId).map(id => mediaPaths(id)[0]));
  const renditions = collectFiles(root, files(join(root, archive)).filter(name => /^[a-f0-9]{64}(?:\.cut)?\.mp4$/u.test(name))
    .map(name => archive + "/" + name));
  const stored = new Map([...originals, ...renditions].map(file => [file.path, file]));
  const rows = db.prepare(`SELECT s.id, s.platform, s.source_id, s.status, s.deleted_at, m.state, m.approved_at,
      m.size_bytes, m.original_deleted_at, coalesce(json_extract(s.note,'$.title'),json_extract(s.source,'$.title')) AS title,
      coalesce(length(cast(s.note AS blob)),0) + coalesce(length(cast(s.transcript AS blob)),0) AS text_bytes
    FROM submissions s LEFT JOIN upload_media m ON s.platform='upload' AND m.id=s.source_id
    WHERE s.merged_into IS NULL AND (s.status='complete' OR (s.platform='upload' AND s.deleted_at IS NULL))
    ORDER BY s.rowid DESC`).all();
  const items = rows.map(row => {
    requireStorage(taskIdPattern.test(row.id), "任务标识无效。");
    const media = row.platform === "upload" ? row.source_id : null;
    const [original, video, cut] = mediaPaths(media);
    const bytes = stored.get(original)?.bytes || 0;
    const videoBytes = stored.get(video)?.bytes || 0;
    const approved = row.state === "ready" && videoBytes > 0 && videoBytes === row.size_bytes;
    return {
      id: row.id, title: row.title || "未命名录播", archived: row.status === "complete", removed: row.deleted_at !== null,
      originalBytes: bytes, videoBytes: videoBytes + (stored.get(cut)?.bytes || 0), videoId: approved && stored.get(video).copies === 1 ? media : null,
      noteBytes: row.text_bytes + sum(collectFiles(root, notePaths(row.id))),
      expiresAt: bytes && approved && row.original_deleted_at === null ? row.approved_at + retention * dayMs : null,
    };
  });
  return {
    retentionDays: retention, originalBytes: sum(originals), videoBytes: sum(renditions),
    noteBytes: items.reduce((total, item) => total + item.noteBytes, 0), items,
  };
}

export function storageUsage(root) {
  const db = openDatabase(root);
  try { return inventory(db, root); }
  finally { db.close(); }
}

function references(db, root, ids, tables) {
  const result = [];
  const append = (name, refs) => {
    for (const ref of refs) if (ids.includes(ref.task_id)) result.push(name + " · " + ref.start + "–" + ref.end + " 秒");
  };
  for (const file of wikiFiles(root).filter(path => path.startsWith("wiki/"))) {
    const markdown = readFileSync(join(root, file), "utf8");
    if (file.slice(5).includes("/")) {
      if (ids.some(id => markdown.includes("notes/" + id + "/"))) result.push("Wiki《" + file.slice(5) + "》");
      continue;
    }
    const page = parsePage(markdown);
    for (const item of [...page.points, ...page.questions]) append("Wiki《" + page.name + "》", item.refs);
  }
  if (tables.has("wiki_reviews")) {
    for (const row of db.prepare("SELECT payload FROM wiki_reviews WHERE decision IS NULL").iterate()) {
      const review = JSON.parse(row.payload);
      append("Wiki 待复核《" + review.name + "》", review.refs ?? []);
    }
  }
  for (const row of db.prepare("SELECT topic,kind,refs FROM mastery_observations").iterate()) {
    append((row.kind === "application" ? "目标实践" : "掌握证据") + "《" + row.topic + "》", JSON.parse(row.refs));
  }
  for (const row of db.prepare(`SELECT s.id, json_extract(s.note,'$.title') AS title,
      json_extract(p.value,'$.comparison') AS ref FROM submissions s, json_each(s.note,'$.personal_points') p
      WHERE json_type(p.value,'$.comparison')='object'`).iterate()) {
    if (!ids.includes(row.id)) append("个人重点《" + row.title + "》", [JSON.parse(row.ref)]);
  }
  return [...new Set(result)].sort();
}

function shortLinks(root, ids) {
  const path = join(root, "reading-short-links.sqlite");
  if (!fileInfo(path)) return 0;
  const links = new DatabaseSync(path, { readOnly: true });
  try {
    return links.prepare(`SELECT count(*) AS count FROM reading_short_links
      WHERE (expires=0 OR expires>unixepoch()) AND EXISTS (
        SELECT 1 FROM json_each(?) WHERE instr(target, '/results/' || value || '/?')=1)`).get(JSON.stringify(ids)).count;
  } finally { links.close(); }
}

const quizRef = "EXISTS (SELECT 1 FROM json_each(?) AS target WHERE instr(item, 'quiz:' || target.value || ':')=1)";

function inspect(db, root, { id, action, expires }) {
  requireStorage(typeof id === "string" && taskIdPattern.test(id) && typeof action === "string" && Object.hasOwn(actions, action),
    "请选择一项清理操作与一篇已归档笔记。");
  const row = db.prepare(`SELECT * FROM submissions WHERE id=? AND merged_into IS NULL AND status='complete'`).get(id);
  requireStorage(row?.note, "找不到已归档的资料，请刷新。", 404);
  const ids = [id, ...db.prepare("SELECT id FROM submissions WHERE merged_into=? ORDER BY id").all(id).map(item => item.id)];
  requireStorage(ids.every(value => taskIdPattern.test(value)), "任务标识无效。");
  const upload = row.platform === "upload" && isUploadId(row.source_id) ? row.source_id : null;
  const media = upload && db.prepare("SELECT * FROM upload_media WHERE id=?").get(upload);
  const shared = upload ? db.prepare(`SELECT id, json_extract(note,'$.title') AS title FROM submissions
    WHERE id<>? AND merged_into IS NULL AND (deleted_at IS NULL OR status='complete') AND
    (json_extract(source,'$.id')=? OR json_extract(note,'$.source.id')=?)`).all(id, upload, upload) : [];
  const videos = collectFiles(root, mediaPaths(upload));
  const exports = collectFiles(root, ids.flatMap(notePaths));
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(item => item.name));
  const owned = noteTables.filter(table => tables.has(table));
  const refs = references(db, root, ids, tables);
  const idsJson = JSON.stringify(ids);
  const feedback = owned.flatMap(table =>
    db.prepare("SELECT * FROM " + table + " WHERE task_id IN (SELECT value FROM json_each(?))").all(idsJson));
  if (tables.has("goal_reviews")) {
    feedback.push(...db.prepare("SELECT * FROM goal_reviews WHERE " + quizRef).all(idsJson));
  }
  const discoveries = db.prepare(`SELECT id FROM video_discoveries WHERE EXISTS (
    SELECT 1 FROM json_each(result,'$.notes') WHERE json_extract(value,'$.note_id') IN (SELECT value FROM json_each(?)))`).all(idsJson);
  const links = ids.flatMap(key => ["/notes/" + key + "/", "/transcripts/" + key + "/", "/results/" + key + "/"]);
  if (upload && videos.length) links.push("/uploads/" + upload, ...ids.map(key => "/results/" + key + "/video"));
  const affected = action === "remove" ? [] : action === "release" ? videos : [...videos, ...exports];
  const wikiRunning = tables.has("wiki_jobs") && db.prepare(
    `SELECT 1 FROM wiki_jobs WHERE status='running' AND typeof(token)='text' AND trim(token)<>''
      AND typeof(deadline) IN ('integer','real') AND deadline>? AND id IN (SELECT value FROM json_each(?))`)
    .get(Date.now(), idsJson);
  let blocked;
  if (action === "remove") {
    if (row.deleted_at !== null) blocked = "这篇笔记已移出任务。";
  } else if (media?.state === "processing" || media?.state === "pending") {
    blocked = "成片仍在处理，请完成后重试。";
  } else if (affected.some(file => file.copies > 1)) {
    blocked = "有文件存在共享硬链接，已阻止清理。";
  } else if (shared.length) {
    blocked = "其他任务共用此视频，已阻止清理。";
  } else if (action === "release" && !videos.length) {
    blocked = "没有可释放的本地视频。";
  } else if (action === "delete" && wikiRunning) {
    blocked = "Wiki 正在整理这篇资料，请结束后重新预览。";
  } else if (action === "delete" && refs.length) {
    blocked = "请先处理下列引用，避免删除后丢失出处。";
  }
  const preview = {
    id, title: JSON.parse(row.note).title, action, confirmation: actions[action], expires, blocked,
    retained: "已独立整理到 Wiki 的私人文字、Wiki 历史版本和已有备份都会保留。",
    refs, links, shortLinks: shortLinks(root, ids), shared, feedbackCount: feedback.length,
    files: [...videos, ...exports].map(({ path, bytes, copies }) => ({ path, bytes, copies, remove: affected.some(file => file.path === path) })),
    discoveries: discoveries.map(item => item.id), bytes: sum(affected),
  };
  const token = createHmac("sha256", receiptKey).update(JSON.stringify([preview, row, media, feedback, videos, exports])).digest("hex");
  return { preview: { ...preview, token }, affected, ids, upload, tables, owned };
}

export function previewCleanup(root, input) {
  const db = openDatabase(root);
  try { return inspect(db, root, { ...input, expires: Date.now() + 300_000 }).preview; }
  finally { db.close(); }
}

function eraseRecords(db, ids, discoveries, tables, owned) {
  const keys = JSON.stringify(ids);
  for (const number of discoveries) {
    const result = JSON.parse(db.prepare("SELECT result FROM video_discoveries WHERE id=?").get(number).result);
    for (const entry of result.notes) {
      if (!ids.includes(entry.note_id)) continue;
      delete entry.note_id;
      entry.error = "该资料已删除。";
    }
    const count = result.notes.filter(entry => entry.note_id).length;
    if (Object.hasOwn(result, "completed")) {
      result.completed = count;
      result.partial = count > 0 && count < result.notes.length;
    }
    db.prepare(`UPDATE video_discoveries SET result=?,
      status=CASE WHEN status='complete' AND ?=0 THEN 'failed' ELSE status END WHERE id=?`)
      .run(JSON.stringify(result), count, number);
  }
  if (tables.has("wiki_jobs")) db.prepare("DELETE FROM wiki_jobs WHERE id IN (SELECT value FROM json_each(?))").run(keys);
  if (tables.has("goal_reviews")) db.prepare("DELETE FROM goal_reviews WHERE " + quizRef).run(keys);
  if (tables.has("task_timeline")) {
    db.prepare("DELETE FROM task_timeline WHERE kind='video' AND ref IN (SELECT value FROM json_each(?))").run(keys);
  }
  for (const table of owned) db.prepare("DELETE FROM " + table + " WHERE task_id IN (SELECT value FROM json_each(?))").run(keys);
  for (const table of ["web_upload_wechat_results", "share_urls"]) {
    db.prepare("DELETE FROM " + table + " WHERE submission_id IN (SELECT value FROM json_each(?))").run(keys);
  }
  db.prepare("DELETE FROM discovered_video_notes WHERE note_id IN (SELECT value FROM json_each(?))").run(keys);
  db.prepare("DELETE FROM submissions WHERE id IN (SELECT value FROM json_each(?))").run(keys);
}

export function confirmCleanup(root, input, workbench) {
  const db = openDatabase(root, false);
  const staged = [];
  try {
    db.exec("BEGIN IMMEDIATE");
    const { preview, affected, ids, upload, tables, owned } = inspect(db, root, input);
    requireStorage(!preview.blocked, preview.blocked, 409);
    requireStorage(Number.isSafeInteger(input.expires) && input.expires >= Date.now() &&
      input.token === preview.token && input.confirmation === preview.confirmation,
      "请重新预览最新影响并输入确认文字。", 409);
    if (input.action === "remove") {
      db.exec("ROLLBACK");
      requireStorage(workbench.deleteTask(input.id), "未找到任务。", 404);
    } else {
      // Keep the old bytes available until every related database change has committed.
      for (const file of affected) {
        const original = join(root, file.path);
        const temporary = original + "." + randomUUID() + ".removing";
        renameSync(original, temporary);
        staged.push({ original, temporary });
      }
      if (upload) db.prepare("DELETE FROM upload_media WHERE id=?").run(upload);
      if (input.action === "delete") eraseRecords(db, ids, preview.discoveries, tables, owned);
      db.exec("COMMIT");
    }
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    for (const { original, temporary } of staged.reverse()) renameSync(temporary, original);
    throw error;
  } finally { db.close(); }
  let remaining = 0;
  for (const { temporary } of staged) {
    try { unlinkSync(temporary); }
    catch { remaining++; }
  }
  return { remaining };
}
