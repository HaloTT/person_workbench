import { createHash } from "node:crypto";
import { verifyVideoReferences } from "./video-references.mjs";
import { comparisonLabels } from "./personalization.mjs";

function pointKey(point) {
  return createHash("sha256").update(JSON.stringify(point)).digest("hex");
}

function invalid(statusCode, message) {
  throw Object.assign(new Error(message), { statusCode });
}

// Imported source IDs identify an immutable document version. Keep original text, filenames and URLs out of the results.
export function importedDocuments(wiki) {
  if (!wiki.transfer?.list || !wiki.verify) return [];
  return wiki.transfer.list().filter(row => !row.error && /^ext-[a-z\d-]+$/iu.test(row.id))
    .map(({ id, title, created_at }) => ({ task_id: id, title, archived_at: Date.parse(created_at) }));
}

export function importedRanges(wiki, documents, terms, offset, limit) {
  const hits = [];
  for (const document of documents) {
    const { task_id, title } = document;
    let transcript;
    try { ({ transcript } = wiki.source(task_id)); }
    catch { continue; } // A removed or damaged document cannot invalidate other results.
    const label = title.normalize("NFKC").toLowerCase();
    const sources = new Map();
    const rows = terms.length ? transcript.filter(row => {
      const text = row.text.normalize("NFKC").toLowerCase();
      return terms.some(term => text.includes(term)) && terms.every(term => text.includes(term) || label.includes(term));
    }) : [];
    // A title-only hit and an unfiltered listing each show one entry per document.
    if (!rows.length && transcript.length && terms.every(term => label.includes(term))) rows.push(transcript[0]);
    for (const { start, end } of rows) {
      if (offset > 0) { offset--; continue; }
      try {
        const [ref] = wiki.verify([{ task_id, start, end }], { sources });
        if (ref?.digest) hits.push({ ...document, start, end, digest: ref.digest });
      } catch { continue; }
      if (hits.length === limit) return hits;
    }
  }
  return hits;
}

export function createLibraryStore(db, transaction, findById) {
  // A correction belongs to this exact pair of clips and this version of the recommendation.
  // Keep it out of the exported note, plugin views and model inputs.
  db.exec(`CREATE TABLE IF NOT EXISTS library_corrections (
    task_id TEXT NOT NULL REFERENCES submissions(id), point_key TEXT NOT NULL,
    coverage TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(task_id, point_key)
  )`);
  const catalog = db.prepare(`
    SELECT s.id AS task_id, s.platform, s.archived_at, p.read_at,
      s.note ->> '$.title' AS title, s.note ->> '$.summary' AS summary,
      s.note ->> '$.tags' AS tags, s.note ->> '$.personal_points' AS points
    FROM submissions s LEFT JOIN reading_progress p ON p.task_id = s.id
    WHERE s.status = 'complete' AND s.merged_into IS NULL
    ORDER BY s.archived_at DESC, s.rowid DESC`);
  const goalLinks = db.prepare(`
    SELECT task_id FROM reading_exercises e, json_each(e.questions) q WHERE q.value ->> '$.goal_id' = ?
    UNION SELECT r.value ->> '$.task_id' FROM mastery_observations o, json_each(o.refs) r WHERE o.goal_id = ?
    UNION SELECT p.value ->> '$.comparison.task_id' FROM submissions s, json_each(s.note, '$.personal_points') p
      WHERE s.status = 'complete' AND s.merged_into IS NULL AND p.value ->> '$.goal_id' = ?`);
  const personal = db.prepare(`
    SELECT t.task_id, t.text FROM reading_personal_text t JOIN submissions s ON s.id = t.task_id
    WHERE trim(t.text) <> '' AND s.status = 'complete' AND s.merged_into IS NULL
      AND ($ids IS NULL OR t.task_id IN (SELECT value FROM json_each($ids)))
      AND NOT EXISTS (SELECT 1 FROM json_each($terms) WHERE instr(lower(t.text), value) = 0)
    ORDER BY s.archived_at DESC, s.rowid DESC LIMIT $limit OFFSET $offset`);
  const pointsFor = db.prepare(`SELECT note ->> '$.personal_points' AS points FROM submissions
    WHERE id = ? AND status = 'complete' AND merged_into IS NULL`);
  const correction = db.prepare("SELECT coverage, reason, revision FROM library_corrections WHERE task_id=? AND point_key=?");
  const save = db.prepare(`INSERT INTO library_corrections(task_id, point_key, coverage, reason, revision)
    VALUES (?, ?, ?, ?, 1) ON CONFLICT(task_id, point_key) DO UPDATE SET
    coverage=excluded.coverage, reason=excluded.reason, revision=revision+1`);

  function notes() {
    return catalog.all().map(row => ({ ...row, tags: JSON.parse(row.tags ?? "[]"), points: JSON.parse(row.points ?? "[]") }));
  }

  function comparisons(taskId, points) {
    if (!points) {
      if (typeof taskId !== "string") invalid(400, "请选择一篇视频笔记。");
      const row = pointsFor.get(taskId);
      if (!row) invalid(404, "找不到这篇视频笔记。");
      points = JSON.parse(row.points ?? "[]");
    }
    const sources = new Map();
    return points.map(point => {
      const key = pointKey(point);
      const saved = correction.get(taskId, key);
      let comparison;
      if (point.comparison) {
        try {
          const [ref] = verifyVideoReferences([point.comparison], findById, sources);
          if (ref.task_id !== taskId) comparison = { ...point.comparison, ...ref };
        } catch (error) {
          if (error.code) throw error;
          // An older archive may have a stale reference. Keep the current clip available for review.
        }
      }
      return { ...point, task_id: taskId, comparison, coverage: comparison ? point.coverage : "unknown",
        key, revision: saved?.revision ?? 0, correction: saved?.coverage && (comparison || saved.coverage === "unknown")
          ? { coverage: saved.coverage, reason: saved.reason } : null };
    });
  }

  function correct({ task_id, key, revision, coverage, reason = "" } = {}) {
    return transaction(() => {
      const point = comparisons(task_id).find(item => item.key === key);
      if (!point || point.revision !== revision) invalid(409, "对照已更新，请重新读取后再纠正。");
      if (coverage !== null && (typeof coverage !== "string" || !Object.hasOwn(comparisonLabels, coverage) ||
          (!point.comparison && coverage !== "unknown"))) invalid(400, "请根据已有参照选择对照结果。");
      if (typeof reason !== "string" || reason.length > 500) invalid(400, "纠正说明须在 500 字以内。");
      save.run(task_id, key, coverage ?? "", coverage ? reason.trim() : "");
      return comparisons(task_id).find(item => item.key === key);
    });
  }

  return {
    notes, comparisons, correct,
    linkedNotes: goalId => new Set(goalLinks.all(goalId, goalId, goalId).map(row => row.task_id)),
    personalTexts: (terms, ids, limit, offset) => personal.all({ terms: JSON.stringify(terms), ids: ids && JSON.stringify(ids), limit, offset }),
  };
}
