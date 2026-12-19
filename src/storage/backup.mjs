import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backup } from "node:sqlite";
import { readConfiguredPlugins } from "../entries/local-plugins.mjs";
import { wikiFiles } from "./wiki-files.mjs";
import { createKnowledgeWiki } from "../knowledge/wiki.mjs";
import { verifyVideoReferences } from "../knowledge/video-references.mjs";
import { isUploadId } from "../submissions/upload-media-store.mjs";
import { renderVideoNote, validateVideoNote } from "../video-notes/render.mjs";
import { directory, fileInfo, files, openDatabase, requireStorage, taskIdPattern } from "./paths.mjs";

const database = "workbench.sqlite";
const manifestName = "manifest.json";
const checksumName = "manifest.sha256";
const pluginName = "plugins-inventory.json";

function within(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

const videoFile = /^([a-f0-9]{64})(?:\.cut)?\.mp4$/u;
const invalid = "备份清单或文件校验失败，请检查备份是否完整。";
const dataKeys = ["stateFile", "dataDirectory", "dataDir", "directory", "database", "dbPath", "databasePath", "storageDir"];

// Configuration may contain credentials and provider-specific relative paths. Report only
// allowlisted field names and metadata for unambiguous local files.
function pluginSlots(root, config) {
  const pending = [config];
  const slots = [];
  while (pending.length) {
    const object = pending.pop();
    if (!object || typeof object !== "object") continue;
    for (const [key, value] of Object.entries(object)) {
      if (value && typeof value === "object") pending.push(value);
      if (!dataKeys.includes(key) || typeof value !== "string") continue;
      if (object !== config || !isAbsolute(value)) {
        slots.push({ key, kind: "unknown", nested: object !== config });
        continue;
      }
      const path = resolve(value);
      if (!within(root, path)) {
        slots.push({ key, kind: "external" });
        continue;
      }
      try {
        if (/dir(?:ectory)?$/iu.test(key)) slots.push({ key, kind: "directory", present: directory(path) });
        else {
          const info = fileInfo(path);
          slots.push({ key, kind: "file", present: Boolean(info), bytes: info?.size ?? 0 });
        }
      } catch {
        slots.push({ key, kind: "unknown" });
      }
    }
  }
  return slots;
}

async function pluginInventory(root, pluginsFile) {
  const local = join(root, "plugins.json");
  const plugins = await readConfiguredPlugins(pluginsFile || (fileInfo(local) && local));
  return plugins.map(({ id, config }, index) => {
    const slots = pluginSlots(root, config);
    return {
      id: /^[\p{L}\p{N}._-]{1,120}$/u.test(id) ? id : "插件" + (index + 1),
      included: false, notice: "仅清单，需另行备份",
      dataSettings: [...new Set(slots.map(slot => slot.key))],
      data: slots.length ? slots : [{ kind: "unknown" }],
    };
  });
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest("hex");
}

async function describe(root, path) {
  const file = join(root, path);
  const info = fileInfo(file);
  requireStorage(info, invalid);
  return { path, size: info.size, sha256: await digest(file) };
}

async function buildInEmptyDirectory(destination, build) {
  const root = resolve(destination);
  directory(root, true);
  const name = ".building-" + randomUUID();
  const stage = join(root, name);
  const empty = "仅可写入空目录，原有文件未覆盖。";
  requireStorage(!files(root).length, empty, 409);
  await mkdir(stage, { mode: 0o700 });
  try {
    const result = await build(stage);
    requireStorage(files(root).every(item => item === name), empty, 409);
    // Publish the database last. A partial restore cannot silently open as a complete workspace.
    for (const entry of (await readdir(stage)).filter(item => item !== database).concat(database)) {
      await rename(join(stage, entry), join(root, entry));
    }
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function selectedMedia(db, selected, allVideos = false) {
  const approved = db.prepare(`SELECT m.id, m.size_bytes, json_extract(s.note, '$.fine_cut.size') AS cutSize FROM upload_media m
    JOIN submissions s ON s.platform='upload' AND s.source_id=m.id
    WHERE m.state='ready' AND s.merged_into IS NULL`).all();
  if (allVideos) selected = approved.map(row => row.id);
  requireStorage(Array.isArray(selected) && selected.every(isUploadId), "请选择有效的成片标识。");
  const ids = new Set(selected);
  requireStorage(ids.size === selected.length,
    "请按文件标识选择需要备份的成片。");
  const media = approved.filter(row => ids.has(row.id));
  requireStorage(media.length === ids.size, "所选成片尚未就绪，请刷新后重新选择。", 409);
  return media;
}

// Hold the same source connection across the SQLite snapshot and Wiki copy. Compare
// data_version across commits and content hashes across independent Markdown edits.
async function snapshot(root, stage) {
  const source = openDatabase(root);
  const changed = "数据库或 Wiki 在备份期间发生变化，请稍后重新备份。";
  try {
    const version = source.prepare("PRAGMA data_version");
    const before = version.get().data_version;
    const wiki = wikiFiles(root);
    const fingerprints = new Map();
    for (const path of wiki) fingerprints.set(path, await digest(join(root, path)));
    const { warnings } = checkReferences(root, source, wiki);
    await backup(source, join(stage, database));
    for (const folder of new Set(wiki.map(dirname))) await mkdir(join(stage, folder), { recursive: true });
    for (const path of wiki) await copyManaged(root, stage, path);
    for (const [path, hash] of fingerprints) {
      requireStorage(await digest(join(stage, path)) === hash && await digest(join(root, path)) === hash, changed, 409);
    }
    requireStorage(wikiFiles(root).join("\n") === wiki.join("\n") && version.get().data_version === before, changed, 409);
    return { wiki, warnings };
  } finally { source.close(); }
}

function resetWikiLeases(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wiki_jobs'").get()) return;
  db.exec(`UPDATE wiki_jobs SET token=NULL, deadline=NULL,
      status=CASE WHEN status='running' THEN 'queued' ELSE status END
    WHERE status='running' OR token IS NOT NULL OR deadline IS NOT NULL`);
}

// Perform all pruning in the private copy, then rebuild it to remove free-page contents.
function prepareSnapshot(stage, selected, allVideos) {
  const db = openDatabase(stage, false);
  try {
    const media = selectedMedia(db, selected, allVideos);
    resetWikiLeases(db);
    db.exec(`PRAGMA journal_mode=DELETE;
      PRAGMA secure_delete=ON;
      DELETE FROM web_upload_wechat_results;
      UPDATE submissions SET lease_token=NULL, lease_until=0 WHERE lease_token IS NOT NULL;
      UPDATE video_discoveries SET lease_token=NULL, lease_until=0 WHERE lease_token IS NOT NULL;
      UPDATE discovered_video_notes SET lease_token=NULL, lease_until=0 WHERE lease_token IS NOT NULL;
      DROP TABLE IF EXISTS browser_sessions;
      DROP TABLE IF EXISTS sign_in_codes;
      DROP TABLE IF EXISTS sign_in_links;
      DROP TABLE IF EXISTS permanent_sign_in;
      DROP TABLE IF EXISTS reading_short_links;`);
    db.prepare("DELETE FROM upload_media WHERE id NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(media.map(row => row.id)));
    db.exec("UPDATE upload_media SET original_deleted_at=coalesce(original_deleted_at,unixepoch()*1000); VACUUM");
    return media;
  } finally { db.close(); }
}

async function copyManaged(source, stage, path) {
  requireStorage(fileInfo(join(source, path)), invalid);
  await copyFile(join(source, path), join(stage, path), constants.COPYFILE_EXCL);
}

export async function createBackup({ dataDirectory, destination, selected = [], pluginsFile, allVideos = false }) {
  return buildInEmptyDirectory(destination, async stage => {
    const { wiki, warnings } = await snapshot(dataDirectory, stage);
    const media = prepareSnapshot(stage, selected, allVideos);
    const paths = [database, pluginName, ...wiki];
    const plugins = await pluginInventory(dataDirectory, pluginsFile);
    await writeFile(join(stage, pluginName), JSON.stringify(plugins, null, 2), { flag: "wx", mode: 0o600 });
    if (media.length) await mkdir(join(stage, "video-archive"));
    for (const { id, size_bytes, cutSize } of media) {
      const path = "video-archive/" + id + ".mp4";
      requireStorage(fileInfo(join(dataDirectory, path))?.size === size_bytes, "所选成片缺失或大小已变化。", 409);
      await copyManaged(dataDirectory, stage, path);
      paths.push(path);
      if (cutSize) {
        const cut = "video-archive/" + id + ".cut.mp4";
        requireStorage(fileInfo(join(dataDirectory, cut))?.size === cutSize, "精剪成片缺失或大小已变化。", 409);
        await copyManaged(dataDirectory, stage, cut);
        paths.push(cut);
      }
    }
    const entries = [];
    for (const path of paths) entries.push(await describe(stage, path));
    const manifest = { version: 1, createdAt: Date.now(), files: entries, warnings };
    await writeFile(join(stage, manifestName), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
    await writeFile(join(stage, checksumName), await digest(join(stage, manifestName)), { flag: "wx", mode: 0o600 });
    return verifyBackup(stage);
  });
}

function payload(root) {
  const paths = wikiFiles(root, true);
  for (const name of files(root)) {
    if (["wiki", "wiki-state", "wiki-sources"].includes(name)) continue;
    if (name === "video-archive") {
      const children = files(join(root, name));
      requireStorage(children.length, invalid);
      for (const file of children) {
        requireStorage(videoFile.test(file), invalid);
        paths.push(name + "/" + file);
      }
    } else if (name !== manifestName && name !== checksumName) {
      requireStorage(name === database || name === pluginName, invalid);
      paths.push(name);
    }
  }
  requireStorage(paths.includes(database) && paths.includes(pluginName), invalid);
  return paths;
}

async function readManifest(root) {
  requireStorage(fileInfo(join(root, manifestName))?.size && fileInfo(join(root, checksumName))?.size === 64, invalid);
  const hash = await digest(join(root, manifestName));
  requireStorage(hash === await readFile(join(root, checksumName), "utf8"), invalid);
  const manifest = JSON.parse(await readFile(join(root, manifestName), "utf8"));
  requireStorage(manifest?.version === 1 && Number.isSafeInteger(manifest.createdAt) && Array.isArray(manifest.files), invalid);
  return manifest;
}

// Capture pre-existing unresolved references separately from file integrity. A new
// problem in the copy is never silently accepted as a source warning.
function checkReferences(root, db, paths) {
  const find = db.prepare(`SELECT task.id,task.source,task.note,task.transcript,task.status FROM submissions lookup
    JOIN submissions task ON task.id=coalesce(lookup.merged_into,lookup.id) WHERE lookup.id=?`);
  const sources = new Map();
  const findTask = id => {
    const row = find.get(id);
    if (row) return { ...row, source: JSON.parse(row.source), note: JSON.parse(row.note), transcript: JSON.parse(row.transcript) };
  };
  // A writer may create pending.json after the directory walk. Never let journal
  // initialization perform recovery as a side effect of a read-only backup.
  const wikiState = { atomic() { requireStorage(false, "Wiki 更新尚未完成，请稍后重试。", 409); } };
  const wiki = createKnowledgeWiki({ dataDirectory: root, store: { findById: findTask, wikiState } });
  for (const path of paths) {
    if (path.startsWith("wiki-sources/")) requireStorage(wiki.transfer?.get(path.slice(13, -5)), invalid);
  }
  const warnings = [];
  function inspect(label, refs) {
    requireStorage(Array.isArray(refs), "资料引用列表格式无效。");
    for (const [index, ref] of refs.entries()) {
      const { task_id: id, start, end } = ref;
      const external = /^ext-[a-f0-9]{64}$/u.test(id);
      requireStorage((external || taskIdPattern.test(id)) && Number.isFinite(start) && Number.isFinite(end),
        "资料引用标识或范围无效。");
      let problem;
      if (external && !fileInfo(join(root, "wiki-sources", id + ".json"))) problem = "外部资料缺失";
      else {
        try {
          if (wiki.verify) wiki.verify([ref], { sources });
          else verifyVideoReferences([ref], findTask, sources);
        } catch (error) {
          if (error.code || error instanceof SyntaxError || error instanceof TypeError) throw error;
          if (error.message.includes("已变化")) problem = "引用的原文已变化";
          else if (error.message.includes("找不到")) problem = "引用的资料缺失";
          else if (error.message.includes("区间")) problem = "原文区间已失效";
          else throw error;
        }
      }
      if (problem) {
        const location = refs.length > 1 ? label + " 第 " + (index + 1) + " 条引用" : label;
        warnings.push(location + " · " + problem + " · " + id + " · " + start + "–" + end + (external ? " 字符" : " 秒"));
      }
    }
  }
  const pages = paths.filter(path => /^wiki\/[^/]+\.md$/u.test(path));
  for (const path of pages) {
    const page = wiki.read(path.slice(5, -3));
    page.points.forEach((item, index) => inspect("Wiki《" + page.name + "》知识点 " + (index + 1), item.refs));
    page.questions.forEach((item, index) => inspect("Wiki《" + page.name + "》问答 " + (index + 1), item.refs));
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wiki_reviews'").get()) {
    for (const row of db.prepare("SELECT payload FROM wiki_reviews WHERE decision IS NULL").iterate()) {
      const review = JSON.parse(row.payload);
      inspect("Wiki 待复核《" + review.name + "》", review.refs ?? []);
    }
  }
  for (const row of db.prepare("SELECT topic,refs FROM mastery_observations").iterate()) {
    inspect("掌握证据《" + row.topic + "》", JSON.parse(row.refs));
  }
  return { pages: pages.length, warnings: warnings.sort() };
}

async function checkContent(root, paths) {
  const db = openDatabase(root);
  try {
    requireStorage(db.prepare("PRAGMA integrity_check").get().integrity_check === "ok" &&
      !db.prepare("PRAGMA foreign_key_check").get(), "数据库完整性检查失败。");
    const files = paths.filter(path => path.startsWith("video-archive/"));
    const videos = files.filter(path => !path.endsWith(".cut.mp4")).map(path => path.slice(14, -4));
    const media = selectedMedia(db, videos);
    requireStorage(db.prepare("SELECT count(*) AS total FROM upload_media").get().total === media.length, invalid);
    requireStorage(files.length === videos.length + media.filter(item => item.cutSize).length, invalid);
    for (const { id, size_bytes, cutSize } of media) {
      if (cutSize) requireStorage(fileInfo(join(root, "video-archive", id + ".cut.mp4"))?.size === cutSize, invalid);
      requireStorage(size_bytes > 0 && fileInfo(join(root, "video-archive", id + ".mp4"))?.size === size_bytes, invalid);
    }
    const notes = db.prepare("SELECT id, note FROM submissions WHERE status='complete' AND merged_into IS NULL");
    let count = 0;
    for (const { id, note } of notes.iterate()) {
      requireStorage(taskIdPattern.test(id), invalid);
      validateVideoNote(JSON.parse(note));
      count++;
    }
    for (const path of paths) {
      if (path.startsWith("wiki-state/") && path.endsWith(".json")) JSON.parse(await readFile(join(root, path), "utf8"));
    }
    return { notes: count, videos: videos.length, ...checkReferences(root, db, paths) };
  } finally { db.close(); }
}

export async function verifyBackup(root) {
  const manifest = await readManifest(root);
  // Derive paths from an allowlisted directory walk, never from manifest input.
  const paths = payload(root);
  const entries = new Map(manifest.files.map(entry => [entry.path, entry]));
  requireStorage(paths.length === manifest.files.length && entries.size === paths.length, invalid);
  let bytes = 0;
  for (const path of paths) {
    const entry = await describe(root, path);
    requireStorage(entry.size === entries.get(path)?.size && entry.sha256 === entries.get(path).sha256, invalid);
    bytes += entry.size;
  }
  const plugins = JSON.parse(await readFile(join(root, pluginName), "utf8"));
  requireStorage(Array.isArray(plugins) && plugins.every(entry => typeof entry?.id === "string" &&
    entry.included === false && Array.isArray(entry.dataSettings) && entry.dataSettings.every(key => dataKeys.includes(key))), invalid);
  const content = await checkContent(root, paths);
  // Early v1 packages have file checksums, but no baseline for pending reviews.
  if (Object.hasOwn(manifest, "warnings")) {
    const baseline = manifest.warnings;
    requireStorage(Array.isArray(baseline) && JSON.stringify(baseline) === JSON.stringify(content.warnings),
      "备份与原有引用检查结果不一致，请核对来源并重新备份。");
  }
  return { createdAt: manifest.createdAt, bytes, plugins: plugins.length, ...content };
}

async function rebuildPages(root) {
  const db = openDatabase(root);
  try {
    // Keep old receipt links in existing Markdown usable after duplicate tasks merged.
    const rows = db.prepare(`SELECT lookup.id, task.note FROM submissions lookup
      JOIN submissions task ON task.id=coalesce(lookup.merged_into,lookup.id) WHERE task.status='complete'`);
    for (const { id, note } of rows.iterate()) {
      requireStorage(taskIdPattern.test(id), invalid);
      const data = JSON.parse(note);
      const folder = join(root, "notes", id);
      const output = join(folder, "index.html");
      const file = data.source.platform === "upload" && isUploadId(data.source.id)
        ? join(root, "video-archive", data.source.id + ".mp4") : null;
      const video = file && fileInfo(file) ? file : undefined;
      const html = await renderVideoNote(data, { output, video });
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "note.json"), JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
      await writeFile(output, html, { flag: "wx" });
    }
  } finally { db.close(); }
}

export async function restoreBackup({ source, destination }) {
  requireStorage(!within(source, destination), "恢复目标不能位于备份目录内。");
  await verifyBackup(source);
  return buildInEmptyDirectory(destination, async stage => {
    const paths = payload(source);
    for (const folder of new Set(paths.map(dirname))) await mkdir(join(stage, folder), { recursive: true });
    for (const path of [...paths, manifestName, checksumName]) await copyManaged(source, stage, path);
    const checked = await verifyBackup(stage);
    await rm(join(stage, manifestName));
    await rm(join(stage, checksumName));
    // Earlier v1 snapshots could retain a running status even after clearing the token.
    const restored = openDatabase(stage, false);
    try { resetWikiLeases(restored); } finally { restored.close(); }
    await rebuildPages(stage);
    return checked;
  });
}
