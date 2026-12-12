function failure(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function createReadingPlaybackStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_playback (
      task_id TEXT PRIMARY KEY REFERENCES submissions(id),
      position REAL NOT NULL CHECK(position >= 0), revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_annotations (
      task_id TEXT NOT NULL REFERENCES submissions(id), id TEXT NOT NULL,
      position REAL NOT NULL CHECK(position >= 0), text TEXT NOT NULL,
      PRIMARY KEY (task_id, id)
    );
  `);
  const archived = db.prepare(`SELECT coalesce(json_extract(source, '$.duration_seconds'),
    json_extract(note, '$.duration_seconds')) AS duration
    FROM submissions WHERE id = ? AND status = 'complete' AND merged_into IS NULL`);
  const progress = db.prepare("SELECT position, revision FROM reading_playback WHERE task_id = ?");
  const notes = db.prepare("SELECT id, position, text FROM reading_annotations WHERE task_id = ? ORDER BY position, rowid");
  const insert = db.prepare(`INSERT INTO reading_playback(task_id, position, revision) VALUES (?, ?, 1)
    ON CONFLICT(task_id) DO NOTHING RETURNING position, revision`);
  const update = db.prepare(`UPDATE reading_playback SET position = ?, revision = revision + 1
    WHERE task_id = ? AND revision = ? RETURNING position, revision`);
  const annotate = db.prepare(`INSERT INTO reading_annotations(task_id, id, position, text) VALUES (?, ?, ?, ?)
    ON CONFLICT(task_id, id) DO NOTHING`);
  const annotation = db.prepare("SELECT id, position, text FROM reading_annotations WHERE task_id = ? AND id = ?");
  const remove = db.prepare("DELETE FROM reading_annotations WHERE task_id = ? AND id = ?");

  function requireArchive(taskId) {
    const row = archived.get(taskId);
    if (!row) throw failure(404, "找不到已归档的阅读笔记。");
    return row;
  }

  function checkPosition(taskId, position) {
    const { duration } = requireArchive(taskId);
    if (!Number.isFinite(position) || position < 0 || position > (duration ?? Number.MAX_SAFE_INTEGER)) {
      throw failure(400, "请填写原片范围内的时间码。");
    }
  }

  function get(taskId) {
    requireArchive(taskId);
    return { ...(progress.get(taskId) ?? { position: null, revision: 0 }),
      annotations: notes.all(taskId).map(row => ({ ...row })) };
  }

  function savePosition(taskId, input) {
    const { position, revision } = input ?? {};
    checkPosition(taskId, position);
    if (!Number.isSafeInteger(revision) || revision < 0) throw failure(400, "请重新读取播放位置。");
    const saved = revision === 0 ? insert.get(taskId, position) : update.get(position, taskId, revision);
    if (saved) return { ...saved };
    const current = progress.get(taskId);
    if (current?.position === position) return { ...current };
    throw failure(409, "其他页面已更新播放位置，请重新读取后选择从哪里继续。");
  }

  function saveAnnotation(taskId, id, input) {
    const { position, text } = input ?? {};
    checkPosition(taskId, position);
    if (typeof text !== "string" || !text.trim() || text.length > 4096) throw failure(400, "请填写 4096 字符以内的摘记。");
    // Repeating a request after an interrupted response must not duplicate the note.
    annotate.run(taskId, id, position, text);
    const item = annotation.get(taskId, id);
    if (item?.position !== position || item?.text !== text) throw failure(409, "同一编号已有另一条摘记，请重新读取。");
    return { ...item };
  }

  function removeAnnotation(taskId, id) {
    requireArchive(taskId);
    remove.run(taskId, id);
    return { removed: true };
  }

  return { get, savePosition, saveAnnotation, removeAnnotation };
}
