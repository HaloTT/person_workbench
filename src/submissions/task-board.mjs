// A submission has one main state. Rendition work is a separate, actionable step.
export function submissionState(task) {
  if (task.status === "complete") return "complete";
  if (task.status === "failed" || (task.status === "ready" && (task.platform !== "upload" || task.error))) return "pending";
  return "running";
}

// Keep timestamps separate from the video archive. Opening an old database must
// never turn unknown submission times into today's activity.
export function createTaskBoardStore(db, fromRow) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_timeline (
      kind TEXT NOT NULL, ref TEXT NOT NULL, created_at INTEGER,
      changed_at INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(kind, ref)
    );
    CREATE INDEX IF NOT EXISTS task_timeline_recent ON task_timeline(changed_at DESC);
  `);
  for (const [table, kind] of [["submissions", "video"], ["video_discoveries", "search"]]) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_received AFTER INSERT ON ${table}
      BEGIN
        INSERT OR REPLACE INTO task_timeline VALUES ('${kind}', NEW.id,
          CAST(unixepoch('subsec')*1000 AS INTEGER), CAST(unixepoch('subsec')*1000 AS INTEGER), 'received');
      END;
      CREATE TRIGGER IF NOT EXISTS ${table}_progress AFTER UPDATE OF status ON ${table}
      WHEN NEW.status<>OLD.status
      BEGIN
        INSERT INTO task_timeline(kind,ref,changed_at,event) VALUES
          ('${kind}',NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),NEW.status)
          ON CONFLICT(kind,ref) DO UPDATE SET changed_at=excluded.changed_at, event=excluded.event;
      END;
    `);
  }
  // Only lightweight state is read for the full queue. Fetch titles, sources
  // and detailed errors for the current page and the two previews afterwards.
  const heads = db.prepare(`
    SELECT s.id,s.status,s.platform,s.lease_token,s.lease_until,s.deleted_at,s.error IS NOT NULL AS has_error,
      t.created_at,m.state AS rendition
    FROM submissions s
    LEFT JOIN task_timeline t ON t.kind='video' AND t.ref=s.id
    LEFT JOIN upload_media m ON s.platform='upload' AND m.id=s.source_id
    WHERE s.merged_into IS NULL AND s.deleted_at IS NULL ORDER BY s.rowid DESC`);
  const details = db.prepare(`
    SELECT id, source, status, error, lease_token, lease_until, deleted_at,
      transcript IS NOT NULL AS has_transcript, json_extract(note, '$.title') AS note_title
    FROM submissions WHERE id IN (SELECT value FROM json_each(?)) AND merged_into IS NULL AND deleted_at IS NULL`);
  const searches = db.prepare(`
    SELECT d.id,d.query,d.status,d.result,t.created_at FROM video_discoveries d
    LEFT JOIN task_timeline t ON t.kind='search' AND t.ref=CAST(d.id AS TEXT) ORDER BY d.id DESC`);
  const recent = db.prepare(`
    SELECT t.kind,t.event,t.changed_at AS time,CASE t.kind WHEN 'search' THEN '视频搜索 #' || t.ref
      ELSE coalesce(json_extract(s.note,'$.title'),json_extract(s.source,'$.title'),'视频投递') END AS detail
    FROM task_timeline t LEFT JOIN submissions s ON t.kind='video' AND t.ref=s.id
    WHERE t.changed_at>=? AND (t.kind='search' OR (s.id IS NOT NULL AND s.merged_into IS NULL AND s.deleted_at IS NULL))
    ORDER BY t.changed_at DESC,t.rowid DESC LIMIT 6`);

  return {
    heads: () => heads.all().map(row => {
      const { status } = fromRow(row);
      const state = submissionState({ status, platform: row.platform, error: row.has_error });
      return { task_id: row.id, state, platform: row.platform, created_at: row.created_at, rendition: row.rendition };
    }),
    details: ids => details.all(JSON.stringify(ids)).map(row => ({
      ...fromRow(row), ...(row.status === "complete" ? { note: { title: row.note_title } } : {})
    })),
    searches: () => searches.all().map(row => ({ id: row.id, query: row.query, status: row.status,
      created_at: row.created_at, ...(row.result ? JSON.parse(row.result) : {}) })),
    recent: now => recent.all(now - 86400000),
  };
}
