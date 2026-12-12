// Keep the published note in submissions. Only owner requests read the private undo log.
export function createNoteRevisionStore(db, transaction) {
  db.exec(`CREATE TABLE IF NOT EXISTS note_revisions (
    task_id TEXT NOT NULL REFERENCES submissions(id),
    revision INTEGER NOT NULL, saved_at INTEGER NOT NULL, restored_from INTEGER,
    undo TEXT NOT NULL, review TEXT NOT NULL,
    PRIMARY KEY (task_id, revision)
  )`);

  const current = db.prepare(`SELECT id, note, archived_at, coalesce(json_array_length(transcript), 0) AS original_rows,
      coalesce((SELECT max(revision) FROM note_revisions WHERE task_id = s.id), 0) AS revision
    FROM submissions s WHERE id = (SELECT coalesce(merged_into, id) FROM submissions WHERE id = ?)
      AND status = 'complete' AND note IS NOT NULL`);
  const history = db.prepare(`SELECT revision, saved_at, restored_from,
      (SELECT json_group_array(key) FROM json_each(undo)) AS fields,
      json_array_length(review) AS review_count
    FROM note_revisions WHERE task_id = ? AND revision <= ? ORDER BY revision DESC`);
  const changes = db.prepare(`SELECT undo FROM note_revisions
    WHERE task_id = ? AND revision <= ? AND revision > ? ORDER BY revision DESC`);
  const review = db.prepare("SELECT review FROM note_revisions WHERE task_id = ? AND revision = ?");
  const update = db.prepare("UPDATE submissions SET note = ? WHERE id = ?");
  const insert = db.prepare(`INSERT INTO note_revisions (task_id, revision, saved_at, restored_from, undo, review)
    VALUES (?, ?, ?, ?, ?, ?)`);

  function append(base, note, undo, warnings, restoredFrom) {
    return transaction(() => {
      // Review can involve reading Markdown. Do that outside the write lock, then recheck the base.
      const latest = current.get(base.id);
      if (latest?.revision !== base.revision || latest.note !== base.note) return false;
      insert.run(base.id, base.revision + 1, Date.now(), restoredFrom ?? null,
        JSON.stringify(undo), JSON.stringify(warnings));
      update.run(JSON.stringify(note), base.id);
      return true;
    });
  }

  // Older receipts can still occur in Markdown or comparison records after source resolution.
  const aliases = db.prepare("SELECT id FROM submissions WHERE merged_into = ?");
  const references = db.prepare(`
    WITH ids AS (SELECT value FROM json_each($ids))
    SELECT '自测' AS kind, q.value ->> '$.topic' AS title,
      q.value ->> '$.evidence.start' AS start, q.value ->> '$.evidence.end' AS end, NULL AS digest
    FROM reading_exercises e, json_each(e.questions) q WHERE e.task_id IN ids
    UNION ALL
    SELECT '掌握证据', o.topic, r.value ->> '$.start', r.value ->> '$.end', r.value ->> '$.digest'
    FROM mastery_observations o, json_each(o.refs) r WHERE lower(r.value ->> '$.task_id') IN ids
    UNION ALL
    SELECT '个人重点', p.value ->> '$.title', p.value ->> '$.start', p.value ->> '$.end', NULL
    FROM submissions s, json_each(s.note, '$.personal_points') p WHERE s.id = $id
    UNION ALL
    SELECT '对照笔记', s.note ->> '$.title', p.value ->> '$.comparison.start', p.value ->> '$.comparison.end', NULL
    FROM submissions s, json_each(s.note, '$.personal_points') p
    WHERE s.status = 'complete' AND s.merged_into IS NULL AND lower(p.value ->> '$.comparison.task_id') IN ids`);

  return {
    current: id => current.get(id),
    history: base => history.all(base.id, base.revision).map(row => ({ ...row, fields: JSON.parse(row.fields) })),
    changes: (base, version) => changes.all(base.id, base.revision, version).map(row => JSON.parse(row.undo)),
    review: (id, version) => JSON.parse(review.get(id, version)?.review ?? "[]"),
    references(id) {
      const ids = [id, ...aliases.all(id).map(row => row.id)];
      return { ids: new Set(ids), rows: references.all({ id, ids: JSON.stringify(ids) }) };
    },
    append,
  };
}
