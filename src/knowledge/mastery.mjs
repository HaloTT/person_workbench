import { randomUUID } from "node:crypto";
import { parseZonedInstant } from "../iso-instant.mjs";
import { verifyVideoReferences } from "./video-references.mjs";

const kinds = new Set(["self_report", "explanation", "application"]);

function required(value, field, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${field}需要填写 1 至 ${max} 字。`);
  }
  return value;
}

function view(row) { return { ...row, refs: JSON.parse(row.refs) }; }

export function createMasteryStore(db, findById, transaction) {
  db.exec(`CREATE TABLE IF NOT EXISTS mastery_observations (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), topic TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('self_report','explanation','application')), text TEXT NOT NULL,
    observed_at TEXT NOT NULL, recorded_at TEXT NOT NULL, refs TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mastery_goal_date ON mastery_observations(goal_id, observed_at DESC);`);
  const select = "SELECT o.*, g.title AS goal_title FROM mastery_observations o JOIN goals g ON g.id=o.goal_id";
  const byId = db.prepare(select + " WHERE o.id=?");
  const goalExists = db.prepare("SELECT 1 FROM goals WHERE id=?");
  const insert = db.prepare(`INSERT INTO mastery_observations(id,goal_id,topic,kind,text,observed_at,recorded_at,refs)
    VALUES (?,?,?,?,?,?,?,?)`);
  const queryRows = db.prepare(select + `
    WHERE ($goalId IS NULL OR o.goal_id=$goalId) AND ($topic IS NULL OR o.topic=$topic)
      AND NOT EXISTS (SELECT 1 FROM json_each($terms)
        WHERE instr(lower(o.topic || ' ' || g.title || ' ' || o.text), value)=0)
    ORDER BY o.observed_at DESC, o.rowid DESC LIMIT $limit OFFSET $offset`);

  function record(input) {
    const goalId = required(input?.goal_id, "目标 ID", 80).trim();
    const topic = required(input.topic, "知识点", 200).trim();
    const text = required(input.text, "记录原文", 8000);
    if (!kinds.has(input.kind)) throw new Error("请选择 self_report、explanation 或 application。");
    const id = input.id === undefined ? randomUUID() : required(input.id, "记录 ID", 160).trim();
    return transaction(() => {
      if (!goalExists.get(goalId)) throw new Error("找不到关联目标，请先用 goals 查询目标 ID。");
      const previous = byId.get(id);
      const now = new Date().toISOString();
      const observed = input.observed_at === undefined ? previous?.observed_at ?? now : new Date(parseZonedInstant(input.observed_at)).toISOString();
      const refs = JSON.stringify(verifyVideoReferences(input.refs, findById));
      if (previous) {
        if (previous.goal_id !== goalId || previous.topic !== topic || previous.kind !== input.kind ||
            previous.text !== text || previous.observed_at !== observed || previous.refs !== refs) {
          throw new Error("该记录 ID 已用于另一条掌握证据，请为新观察使用新的 ID。");
        }
        return view(previous);
      }
      insert.run(id, goalId, topic, input.kind, text, observed, now, refs);
      return view(byId.get(id));
    });
  }

  function list({ goalId = null, topic = null, query = "", limit = 100, offset = 0 } = {}) {
    const terms = Array.isArray(query) ? query : String(query).trim().split(/\s+/u);
    if ((goalId !== null && typeof goalId !== "string") || (topic !== null && typeof topic !== "string") ||
        !terms.every(term => typeof term === "string") || !Number.isSafeInteger(limit) || limit < 1 || limit > 250 ||
        !Number.isSafeInteger(offset) || offset < 0) throw new Error("掌握证据查询需要有效的条件和分页数量。");
    return queryRows.all({ goalId, topic, terms: JSON.stringify(terms.map(term => term.trim().toLowerCase()).filter(Boolean)),
      limit, offset }).map(view);
  }

  return { record, list };
}
