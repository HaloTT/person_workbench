import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHomeLayoutStore } from "../home-layout.mjs";
import { createGoalStore } from "../knowledge/goals.mjs";
import { createGoalProgressStore } from "../knowledge/goal-progress.mjs";
import { createWikiState } from "../knowledge/wiki-state.mjs";
import { createMasteryStore } from "../knowledge/mastery.mjs";
import { createLibraryStore } from "../knowledge/library-store.mjs";
import { createReadingFeedbackStore } from "../knowledge/reading-feedback.mjs";
import { createReadingPlaybackStore } from "../knowledge/reading-playback.mjs";
import { openVideoDiscoveryStore } from "./video-discoveries.mjs";
import { createUploadMediaStore } from "./upload-media-store.mjs";
import { createNoteRevisionStore } from "./note-revision-store.mjs";
import { createArchivedNoteQuery } from "./archived-notes.mjs";
import { createTaskBoardStore } from "./task-board.mjs";

const leaseDuration = 60 * 1000;

function fields(object, names) {
  return Object.fromEntries(names.filter((name) => object[name] !== undefined)
    .map((name) => [name, object[name]]));
}

function publicError({ stage, message }) {
  if (typeof stage !== "string" || typeof message !== "string") throw new Error("处理错误需要阶段和说明。");
  // A failed media request may include its full, signed playback URL in the error.
  return JSON.stringify({ stage, message: message.replace(/https?:\/\/[^\s<>"']+/gi, "〔链接〕") });
}

function fromRow(row) {
  if (!row) return null;
  if (row.deleted_at !== null && row.status !== "complete") return { id:row.id, status:"deleted" };
  // A ready transcript can be claimed for summarization without changing the stored status.
  const summarizing = row.status === "ready" && row.lease_token !== null && row.lease_until > Date.now();
  const interrupted = row.status === "transcribing" && row.lease_until <= Date.now();
  const task = { id: row.id, shareUrl: row.share_url, status: summarizing ? "summarizing" : row.status };
  for (const name of ["source", "transcript", "note", "error"]) {
    if (row[name] != null) task[name] = JSON.parse(row[name]);
  }
  if (row.has_transcript !== undefined) task.hasTranscript = Boolean(row.has_transcript);
  if (interrupted) {
    task.status = "failed";
    task.error = { stage: "transcription", message: "电脑上的转录任务已中断，可以重试。" };
  }
  return task;
}

function archiveNote(note, source) {
  if (note?.source?.platform !== source.platform || note.source.id !== source.id) {
    throw new Error("笔记来源与投递的原作不一致。");
  }
  const saved = fields(note, ["title", "summary", "published_at", "duration_seconds"]);
  // The source resolver owns this permanent link. Playback locations stay outside the note.
  saved.source = fields(source, ["platform", "id", "url", "author"]);
  if (source.platform === "upload" && note.fine_cut) saved.fine_cut = note.fine_cut;
  if (note.discovery) saved.discovery = fields(note.discovery, ["original", "domestic", "domesticFull"]);
  if (note.tags !== undefined) {
    if (!Array.isArray(note.tags) || note.tags.some((tag) => typeof tag !== "string")) {
      throw new Error("笔记标签需要是文字数组。");
    }
    saved.tags = note.tags;
  }
  saved.highlights = note.highlights.map((entry) => fields(entry, ["start", "end", "title", "summary"]));
  if (note.transcript !== undefined) {
    saved.transcript = note.transcript.map((entry) => fields(entry, ["heading", "text"]));
  }
  if (note.cleaned_transcript !== undefined) {
    saved.cleaned_transcript = note.cleaned_transcript.map((entry) => fields(entry, ["start", "end", "text", "translation", "speaker", "emphasis"]));
  }
  if (note.personal_points?.length) {
    saved.personal_points = note.personal_points.map((entry) => ({
      ...fields(entry, ["goal_id", "goal_title", "start", "end", "title", "reason", "coverage"]),
      ...(entry.comparison ? { comparison: fields(entry.comparison, ["type", "title", "task_id", "start", "end"]) } : {})
    }));
  }
  return saved;
}

export function openStore(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY, share_url TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','transcribing','ready','complete','failed')),
      platform TEXT, source_id TEXT, source TEXT, transcript TEXT, note TEXT, error TEXT,
      lease_token TEXT, lease_until INTEGER,
      merged_into TEXT REFERENCES submissions(id), deleted_at INTEGER, archived_at INTEGER,
      UNIQUE(platform, source_id)
    );
    CREATE TABLE IF NOT EXISTS share_urls (
      url TEXT PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES submissions(id)
    );
    CREATE TABLE IF NOT EXISTS web_upload_wechat_results (
      submission_id TEXT PRIMARY KEY REFERENCES submissions(id), queued INTEGER NOT NULL DEFAULT 0
    );
  `);
  for (const name of ["deleted_at", "archived_at"]) {
    const missing = () => !db.prepare("PRAGMA table_info(submissions)").all().some(column => column.name === name);
    if (missing()) transaction(() => {
      if (missing()) db.exec(`ALTER TABLE submissions ADD COLUMN ${name} INTEGER`);
    });
  }
  db.exec("CREATE INDEX IF NOT EXISTS submissions_archive_time ON submissions(archived_at DESC, id DESC) WHERE archived_at IS NOT NULL");

  const byId = db.prepare(`
    SELECT task.* FROM submissions lookup
    JOIN submissions task ON task.id = COALESCE(lookup.merged_into, lookup.id)
    WHERE lookup.id = ?`);
  // Resolve an old receipt without loading a long transcript for each media range.
  const readingId = db.prepare("SELECT coalesce(merged_into, id) AS id FROM submissions WHERE id = ?");
  function resolveReadingId(id) { return readingId.get(id)?.id ?? id; }
  const byUrl = db.prepare(`
    SELECT task.* FROM share_urls url
    JOIN submissions task ON task.id = url.submission_id WHERE url.url = ?`);
  const bySource = db.prepare(`SELECT task.* FROM submissions lookup
    JOIN submissions task ON task.id = COALESCE(lookup.merged_into, lookup.id)
    WHERE lookup.platform = ? AND lookup.source_id = ?`);
  const linkUrl = db.prepare(`
    INSERT INTO share_urls(url, submission_id) VALUES (?, ?)
    ON CONFLICT(url) DO UPDATE SET submission_id = excluded.submission_id`);
  const insert = db.prepare("INSERT INTO submissions(id, share_url, status) VALUES (?, ?, ?)");

  function findById(id) { return fromRow(byId.get(id)); }
  function findByShareUrl(url) { return fromRow(byUrl.get(url)); }
  function findBySource(platform, id) { return fromRow(bySource.get(platform, id)); }

  const recent = db.prepare(`SELECT id, share_url, status, source, note, error, lease_token, lease_until,
    deleted_at, transcript IS NOT NULL AS has_transcript FROM submissions
    WHERE merged_into IS NULL AND deleted_at IS NULL ORDER BY rowid DESC LIMIT ?`);
  function listRecent(limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("查询条数必须是非负整数。");
    return recent.all(limit).map(fromRow);
  }

  const pendingUploadSummary = db.prepare(`SELECT * FROM submissions
    WHERE platform = 'upload' AND status = 'ready' AND merged_into IS NULL AND deleted_at IS NULL AND transcript IS NOT NULL
      AND error IS NULL AND (lease_token IS NULL OR lease_until <= ?)
    ORDER BY rowid LIMIT 1`);
  function findPendingUploadSummary() { return fromRow(pendingUploadSummary.get(Date.now())); }

  const requestWechatUploadResult = db.prepare("INSERT OR IGNORE INTO web_upload_wechat_results(submission_id) VALUES (?)");
  const pendingWechatUploadResult = db.prepare(`SELECT task.id, json_extract(task.note, '$.title') AS title
    FROM web_upload_wechat_results result JOIN submissions task ON task.id = result.submission_id
    WHERE result.queued = 0 AND task.status = 'complete' AND task.note IS NOT NULL AND task.deleted_at IS NULL
    ORDER BY result.rowid LIMIT 1`);
  const queuedWechatUploadResult = db.prepare("UPDATE web_upload_wechat_results SET queued = 1 WHERE submission_id = ?");

  const agentNotes = db.prepare(`SELECT id AS task_id, archived_at, json_extract(note, '$.title') AS title,
    json_extract(note, '$.summary') AS summary FROM submissions
    WHERE status='complete' AND merged_into IS NULL AND archived_at >= ? AND archived_at < ?
      AND instr(lower(coalesce(json_extract(note, '$.title'), '') || ' ' ||
        coalesce(json_extract(note, '$.summary'), '') || ' ' || coalesce(json_extract(note, '$.tags'), '')), lower(?)) > 0
    ORDER BY archived_at DESC, id DESC LIMIT 16`);
  function findAgentNotes({ query = "", after = 0, before = Number.MAX_SAFE_INTEGER }) {
    return agentNotes.all(after, before, query);
  }

  const archivedSources = db.prepare(`SELECT id AS task_id, platform, source_id,
    json_extract(note, '$.title') AS title FROM submissions
    WHERE status = 'complete' AND merged_into IS NULL
      AND instr(lower(coalesce(json_extract(note, '$.title'), '')), lower(?)) > 0
    ORDER BY rowid DESC LIMIT ? OFFSET ?`);
  function listArchivedSources(title = "", limit = 50, offset = 0) {
    return archivedSources.all(title.trim(), limit, offset);
  }

  const content = db.prepare(`SELECT id, note, transcript FROM submissions
    WHERE status = 'complete' AND merged_into IS NULL AND id <> ? ORDER BY rowid DESC`);
  function* archivedContent(exceptId = "") {
    for (const row of content.iterate(exceptId)) {
      yield { id: row.id, note: JSON.parse(row.note), transcript: JSON.parse(row.transcript) };
    }
  }

  const archivedClips = db.prepare(`
    WITH clips AS (
      SELECT s.rowid AS sequence, s.id AS task_id, json_extract(s.note, '$.title') AS title,
        row.value AS clip, 0 AS priority,
        trim(coalesce(row.value ->> '$.title', '') || ' ' || coalesce(row.value ->> '$.summary', '')) AS text
      FROM submissions s, json_each(s.note, '$.highlights') row
      WHERE s.status = 'complete' AND s.merged_into IS NULL
      UNION ALL
      SELECT s.rowid, s.id, json_extract(s.note, '$.title'), row.value, 1,
        trim(coalesce(row.value ->> '$.text', '') || ' ' || coalesce(row.value ->> '$.translation', ''))
      FROM submissions s, json_each(s.note, '$.cleaned_transcript') row
      WHERE s.status = 'complete' AND s.merged_into IS NULL
      UNION ALL
      SELECT s.rowid, s.id, json_extract(s.note, '$.title'), row.value, 2, row.value ->> '$.text'
      FROM submissions s, json_each(s.transcript) row
      WHERE s.status = 'complete' AND s.merged_into IS NULL
    ), matches AS (
      SELECT sequence, task_id, title, clip ->> '$.start' AS start, clip ->> '$.end' AS end, text, priority,
        (SELECT count(*) FROM json_each($terms) WHERE instr(lower(text), value) > 0) AS hits
      FROM clips WHERE text <> '' AND ($ids IS NULL OR task_id IN (SELECT value FROM json_each($ids)))
        AND NOT EXISTS (
          SELECT 1 FROM json_each($terms) WHERE instr(lower(coalesce(title, '') || ' ' || text), value) = 0
        )
    ), ranges AS (
      SELECT *, row_number() OVER (PARTITION BY task_id, start, end ORDER BY hits DESC, priority) AS copy
      FROM matches WHERE typeof(start) IN ('integer','real') AND typeof(end) IN ('integer','real')
        AND start >= 0 AND end > start
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY task_id ORDER BY hits DESC, priority, start, end) AS position
      FROM ranges WHERE copy = 1
    )
    SELECT task_id, title, start, end, text FROM ranked
    ORDER BY hits DESC, position, sequence DESC LIMIT $limit OFFSET $offset
  `);
  function searchArchivedClips(terms, limit, { ids = null, offset = 0 } = {}) {
    return archivedClips.all({ terms: JSON.stringify(terms), limit, ids: ids && JSON.stringify(ids), offset });
  }

  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function deleteTask(id) {
    return transaction(() => {
      const row = byId.get(id);
      if (!row) return null;
      if (row.deleted_at === null) {
        db.prepare("UPDATE submissions SET deleted_at = ?, lease_token = NULL, lease_until = NULL WHERE id = ?")
          .run(Date.now(), row.id);
        if (row.status !== "complete") {
          db.prepare("DELETE FROM share_urls WHERE submission_id = ?").run(row.id);
          db.prepare("UPDATE submissions SET platform = NULL, source_id = NULL WHERE id = ?").run(row.id);
        }
      }
      return row.id;
    });
  }

  function restoreArchivedTask(id) {
    db.prepare("UPDATE submissions SET deleted_at = NULL WHERE id = ? AND status = 'complete' AND deleted_at IS NOT NULL").run(id);
  }

  // Only a completed, timeline-checked replacement can settle the failed receipt.
  // Keep its original source and error in storage, as for merged share links.
  function linkRecoveredRecording(original, noteId) {
    transaction(() => {
      const replacement = findById(noteId);
      if (replacement?.status !== "complete" || replacement.source.platform !== "upload") return;
      const prior = findByShareUrl(original);
      if (!prior || (prior.status !== "failed" && !(prior.status === "ready" && prior.error))) return;
      if (prior.source && prior.source.discovery?.original !== original) return;
      db.prepare("UPDATE share_urls SET submission_id=? WHERE submission_id=?").run(noteId, prior.id);
      db.prepare("UPDATE submissions SET merged_into=? WHERE id=? OR merged_into=?").run(noteId, prior.id, prior.id);
    });
  }

  function recordResolutionFailure(shareUrl, error) {
    return transaction(() => {
      const existing = findByShareUrl(shareUrl);
      if (existing?.source) return existing;
      const id = existing?.id ?? randomUUID();
      if (!existing) {
        insert.run(id, shareUrl, "failed");
        linkUrl.run(shareUrl, id);
      }
      db.prepare("UPDATE submissions SET status = 'failed', error = ? WHERE id = ?")
        .run(publicError(error), id);
      return findById(id);
    });
  }

  function registerSource(shareUrl, input, { notifyWechat = false } = {}) {
    const source = fields(input, ["platform", "id", "title", "author", "duration_seconds", "language", "discovery"]);
    if (source.platform === "upload") {
      if (typeof source.id !== "string" || !/^[a-f0-9]{64}$/.test(source.id) || shareUrl !== "upload:" + source.id) {
        throw new Error("本地上传需要 SHA-256 文件标识和对应的上传记录。");
      }
      if (typeof source.title !== "string" || !source.title.trim()) throw new Error("本地上传需要文件标题。");
      if (input.media_type !== undefined && (typeof input.media_type !== "string" || !input.media_type.trim())) {
        throw new Error("上传文件的媒体类型无效。");
      }
      if (input.size_bytes !== undefined && !(Number.isSafeInteger(input.size_bytes) && input.size_bytes >= 0)) {
        throw new Error("上传文件的字节数无效。");
      }
      Object.assign(source, fields(input, ["media_type", "size_bytes"]));
    } else if (typeof shareUrl !== "string" || shareUrl.startsWith("upload:") ||
        ![source.platform, source.id, input.url].every((field) => typeof field === "string" && field.trim())) {
      throw new Error("原作需要平台、作品 ID 和原作链接。");
    } else {
      source.url = input.url;
    }
    if ([source.title, source.author].some((field) => field !== undefined && typeof field !== "string") ||
        (source.duration_seconds !== undefined && !(Number.isFinite(source.duration_seconds) && source.duration_seconds > 0))) {
      throw new Error("原作的标题、作者或时长无效。");
    }
    return transaction(() => {
      const previous = findByShareUrl(shareUrl);
      const canonical = findBySource(source.platform, source.id);
      const notifyUpload = notifyWechat && source.platform === "upload";
      if (previous?.source && previous.id !== canonical?.id) throw new Error("分享链接已关联其他原作。");
      if (canonical) {
        if (previous && previous.id !== canonical.id) {
          // Receipts issued before resolution keep working after duplicate submissions merge.
          db.prepare("UPDATE submissions SET merged_into = ? WHERE id = ?").run(canonical.id, previous.id);
        }
        linkUrl.run(shareUrl, canonical.id);
        if (notifyUpload) requestWechatUploadResult.run(canonical.id);
        if (source.discovery && canonical.status !== "complete" && !canonical.source.discovery) {
          db.prepare("UPDATE submissions SET source=? WHERE id=?").run(JSON.stringify({ ...canonical.source, discovery: source.discovery,
            ...(source.language ? { language: source.language } : {}) }), canonical.id);
          return findById(canonical.id);
        }
        return canonical;
      }
      const id = previous?.id ?? randomUUID();
      if (!previous) insert.run(id, shareUrl, "queued");
      db.prepare(`UPDATE submissions SET platform = ?, source_id = ?, source = ?,
        status = 'queued', error = NULL WHERE id = ?`)
        .run(source.platform, source.id, JSON.stringify(source), id);
      linkUrl.run(shareUrl, id);
      if (notifyUpload) requestWechatUploadResult.run(id);
      return findById(id);
    });
  }

  function claimTranscription(id, { replaceFailedSummary = false } = {}) {
    const token = randomUUID();
    const now = Date.now();
    const result = db.prepare(`UPDATE submissions SET status = 'transcribing', lease_token = ?, lease_until = ?
      WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?) AND deleted_at IS NULL AND source IS NOT NULL AND
        (status IN ('queued', 'failed') OR (status = 'transcribing' AND lease_until <= ?)
          OR (? AND status = 'ready' AND error IS NOT NULL AND (lease_token IS NULL OR lease_until <= ?)))`)
      .run(token, now + leaseDuration, id, now, Number(replaceFailedSummary), now);
    return result.changes ? token : null;
  }

  function renewLease(status, id, token) {
    const now = Date.now();
    const result = db.prepare(`UPDATE submissions SET lease_until = ?
      WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?)
      AND status = ? AND lease_token = ? AND lease_until > ?`)
      .run(now + leaseDuration, id, status, token, now);
    return Boolean(result.changes);
  }

  function renewTranscription(id, token) { return renewLease("transcribing", id, token); }
  function renewSummary(id, token) { return renewLease("ready", id, token); }

  function finishTranscription(id, token, status, transcript, error) {
    return transaction(() => {
      const result = db.prepare(`UPDATE submissions SET status = ?, transcript = ?, error = ?,
        lease_token = NULL, lease_until = NULL
        WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?)
          AND status = 'transcribing' AND lease_token = ? AND lease_until > ?`)
        .run(status, transcript, error, id, token, Date.now());
      if (!result.changes) throw new Error("转写任务未被当前处理者持有，或领取期限已过。");
      return findById(id);
    });
  }

  function markTranscriptReady(id, token, transcript) {
    if (!Array.isArray(transcript) || !transcript.length) throw new Error("时间稿为空。");
    const segments = transcript.map(({ start, end, text }) => {
      if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start
        || typeof text !== "string" || !text.trim()) throw new Error("时间稿片段需要有效时间和文字。");
      return { start, end, text };
    });
    return finishTranscription(id, token, "ready", JSON.stringify(segments), null);
  }

  function markTranscriptionFailed(id, token, error) {
    return finishTranscription(id, token, "failed", null, publicError(error));
  }

  function claimSummary(id) {
    const token = randomUUID();
    const now = Date.now();
    const result = db.prepare(`UPDATE submissions SET lease_token = ?, lease_until = ?, error = NULL
      WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?)
      AND status = 'ready' AND deleted_at IS NULL AND transcript IS NOT NULL AND (lease_token IS NULL OR lease_until <= ?)`)
      .run(token, now + leaseDuration, id, now);
    return result.changes ? token : null;
  }

  function markSummaryFailed(id, token, error) {
    return transaction(() => {
      const result = db.prepare(`UPDATE submissions SET error = ?, lease_token = NULL, lease_until = NULL
        WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?)
        AND status = 'ready' AND lease_token = ? AND lease_until > ?`)
        .run(publicError(error), id, token, Date.now());
      if (!result.changes) throw new Error("摘要任务未被当前处理者持有，或领取期限已过。");
      return findById(id);
    });
  }

  function saveNote(id, note, token) {
    return transaction(() => {
      const row = byId.get(id);
      const task = fromRow(row);
      if (token === undefined && task?.status === "complete") return task;
      if (token !== undefined) {
        if (task?.status !== "summarizing" || row.lease_token !== token) {
          throw new Error("摘要任务未被当前处理者持有，或领取期限已过。");
        }
      } else if (task?.status === "summarizing") {
        throw new Error("另一项任务正在生成摘要。");
      } else if (task?.status !== "ready") {
        throw new Error("需要先取得时间稿，才能保存视频笔记。");
      }
      const saved = archiveNote(note, task.source);
      db.prepare(`UPDATE submissions SET status = 'complete', note = ?, archived_at = ?, error = NULL,
        lease_token = NULL, lease_until = NULL WHERE id = ?`)
        .run(JSON.stringify(saved), Date.now(), task.id);
      return findById(task.id);
    });
  }

  const updateNoteTitle = db.prepare(`UPDATE submissions SET note = json_set(note, '$.title', ?)
    WHERE id = (SELECT COALESCE(merged_into, id) FROM submissions WHERE id = ?)
      AND status = 'complete' AND note IS NOT NULL`);

  function renameNote(id, title) { return Boolean(updateNoteTitle.run(title, id).changes); }

  const goals = createGoalStore(db);
  const mastery = createMasteryStore(db, findById, transaction);
  const readingFeedback = createReadingFeedbackStore(db);
  return {
    listArchivedNotes: createArchivedNoteQuery(db),
    wikiState: createWikiState(db, transaction),
    uploadMedia: createUploadMediaStore(db, transaction),
    discovery: openVideoDiscoveryStore(db),
    homeLayouts: createHomeLayoutStore(db),
    taskBoard: createTaskBoardStore(db, fromRow),
    goals, mastery, readingFeedback,
    goalProgress: createGoalProgressStore(db, { goals, mastery, readingFeedback, transaction, searchArchivedClips }),
    library: createLibraryStore(db, transaction, findById),
    archivedContent,
    readingPlayback: createReadingPlaybackStore(db),
    resolveReadingId,
    noteRevisions: createNoteRevisionStore(db, transaction),
    findByShareUrl, findById, findBySource, listRecent, findPendingUploadSummary, linkRecoveredRecording,
    nextWechatUploadResult: () => pendingWechatUploadResult.get(),
    markWechatUploadResultQueued: id => queuedWechatUploadResult.run(id),
    listArchivedSources, findAgentNotes, searchArchivedClips, recordResolutionFailure, registerSource, deleteTask, restoreArchivedTask,
    claimTranscription, renewTranscription, markTranscriptReady, markTranscriptionFailed,
    claimSummary, renewSummary, markSummaryFailed, saveNote, renameNote,
    close: () => db.close()
  };
}
