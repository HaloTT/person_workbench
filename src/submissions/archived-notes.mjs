import { parseZonedInstant } from "../iso-instant.mjs";

export function archivedNoteView(taskId, { title, summary, source, highlights = [] }) {
  return {
    taskId, title, summary, sourceUrl: source?.url ?? null,
    highlights: highlights.map(({ title, start, end }) => ({ title, startSeconds: start, endSeconds: end })),
  };
}

function readCursor(cursor) {
  if (typeof cursor === "string" && /^[\w-]{1,160}$/u.test(cursor)) {
    try {
      const [time, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (Number.isSafeInteger(time) && typeof id === "string" && /^[\da-f-]{36}$/iu.test(id)) return [time, id];
    } catch { /* Report the same error for all malformed cursors. */ }
  }
  throw new Error("归档查询的分页游标无效。");
}

export function createArchivedNoteQuery(db) {
  const select = db.prepare(`SELECT id, archived_at, json_extract(note, '$.title') AS title,
    json_extract(note, '$.summary') AS summary, json_extract(note, '$.source') AS source,
    json_extract(note, '$.highlights') AS highlights FROM submissions
    WHERE archived_at > $after AND archived_at <= $through AND status = 'complete' AND merged_into IS NULL
      AND (archived_at < $time OR (archived_at = $time AND ($id IS NULL OR id < $id)))
      AND EXISTS (SELECT 1 FROM json_each(submissions.note, '$.tags') WHERE value = $tag)
    ORDER BY archived_at DESC, id DESC LIMIT $count`);
  return function listArchivedNotes({ tag, after, through, limit = 50, cursor } = {}) {
    const start = parseZonedInstant(after);
    const end = parseZonedInstant(through);
    if (end <= start || typeof tag !== "string" || !tag.trim() || tag.length > 80 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("归档查询的日期范围、标签或条数无效。");
    const [time, id] = cursor == null ? [end, null] : readCursor(cursor);
    const rows = select.all({ after: start, through: end, time, id, tag: tag.trim(), count: limit + 1 });
    const notes = rows.slice(0, limit).map(row => ({
      ...archivedNoteView(row.id, { ...row, source: JSON.parse(row.source), highlights: JSON.parse(row.highlights) }),
      archivedAt: new Date(row.archived_at).toISOString(),
    }));
    const last = rows[limit - 1];
    return { notes, nextCursor: rows.length > limit
      ? Buffer.from(JSON.stringify([last.archived_at, last.id])).toString("base64url") : null };
  };
}
