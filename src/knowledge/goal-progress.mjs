import { createHash, randomUUID } from "node:crypto";

function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function clip({ task_id, start, end }, title) {
  return { task_id, start, end, title };
}

export function createGoalProgressStore(db, { goals, mastery, readingFeedback, transaction, searchArchivedClips }) {
  db.exec(`CREATE TABLE IF NOT EXISTS goal_progress (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id), plan_key TEXT NOT NULL,
    stage INTEGER NOT NULL, completed_at TEXT NOT NULL, revision TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS goal_reviews (
    goal_id TEXT NOT NULL REFERENCES goals(id), item TEXT NOT NULL, reviewed_at TEXT NOT NULL,
    PRIMARY KEY(goal_id, item)
  );`);

  const progress = db.prepare("SELECT * FROM goal_progress WHERE goal_id=? AND plan_key=?");
  const save = db.prepare(`INSERT INTO goal_progress(goal_id,plan_key,stage,completed_at,revision) VALUES(?,?,?,?,?)
    ON CONFLICT(goal_id) DO UPDATE SET plan_key=excluded.plan_key,stage=excluded.stage,
    completed_at=excluded.completed_at,revision=excluded.revision`);
  const attribution = db.prepare("SELECT * FROM goal_practices WHERE observation_id=?");
  const attribute = db.prepare(`INSERT INTO goal_practices(observation_id,plan_key,stage,stage_title,channel,review)
    VALUES(?,?,?,?,?,?)`);
  const recommended = db.prepare(`SELECT s.id AS task_id, s.note ->> '$.title' AS title,
      p.value ->> '$.start' AS start, p.value ->> '$.end' AS end, p.value ->> '$.title' AS text
    FROM submissions s, json_each(s.note, '$.personal_points') p
    WHERE s.status='complete' AND s.merged_into IS NULL AND instr(s.note, $id)>0 AND p.value ->> '$.goal_id'=$id
    ORDER BY s.archived_at DESC, s.rowid DESC LIMIT 6`);
  const practiceRefs = db.prepare(`SELECT s.id AS task_id, s.note ->> '$.title' AS title,
      ref.value ->> '$.start' AS start, ref.value ->> '$.end' AS end, o.topic AS text
    FROM mastery_observations o
    JOIN goal_practices p ON p.observation_id=o.id
    JOIN json_each(o.refs) ref JOIN submissions s ON s.id=ref.value ->> '$.task_id'
    WHERE o.goal_id=? AND p.plan_key=? AND p.stage=?
    ORDER BY o.observed_at DESC, o.rowid DESC LIMIT 6`);
  const reviewed = db.prepare("SELECT item FROM goal_reviews WHERE goal_id=?");
  const markReviewed = db.prepare("INSERT OR IGNORE INTO goal_reviews(goal_id,item,reviewed_at) VALUES(?,?,?)");
  const undoReview = db.prepare("DELETE FROM goal_reviews WHERE goal_id=? AND item=?");
  const flagged = db.prepare(`SELECT o.id, o.topic, o.kind, o.text, o.refs, p.review
    FROM mastery_observations o LEFT JOIN goal_practices p ON p.observation_id=o.id
    WHERE o.goal_id=? AND (o.kind='self_report' OR p.review<>'')
      AND NOT EXISTS (SELECT 1 FROM goal_reviews r WHERE r.goal_id=o.goal_id AND r.item='observation:'||o.id)
    ORDER BY o.observed_at DESC, o.rowid DESC LIMIT 20`);

  function state(id, goal = goals.get(id)) {
    if (!goal) fail("找不到这个目标。", 404);
    if (!goal.plan) fail("请先在目标对话里确认计划。", 409);
    const key = createHash("sha256").update(JSON.stringify(goal.plan)).digest("hex");
    const row = progress.get(id, key);
    return { key, stages: goal.plan.stages, stage: row?.stage ?? null, revision: row?.revision ?? key,
      completed_at: row ? JSON.parse(row.completed_at) : goal.plan.stages.map(() => null) };
  }

  function reviews(id) {
    const done = new Set(reviewed.all(id).map(row => row.item));
    const items = flagged.all(id).map(row => ({ item: "observation:" + row.id, topic: row.topic,
      reason: row.kind === "self_report" ? "自述待验证" : "实践疑问", text: row.review || row.text, refs: JSON.parse(row.refs) }));
    for (const row of readingFeedback.listEvidence({ goalId: id })) {
      if (row.correct) continue;
      const item = "quiz:" + row.task_id + ":" + row.question_id;
      if (!done.has(item)) items.push({ item, topic: row.topic, reason: "首次自测答错",
        text: row.evidence.quote, refs: [clip({ task_id: row.task_id, ...row.evidence }, row.note_title)] });
    }
    return items;
  }

  function get(id) {
    const { key, ...current } = state(id);
    const related = new Map();
    function add(ref) {
      const name = `${ref.task_id}/${ref.start}/${ref.end}`;
      if (!related.has(name)) related.set(name, ref);
    }
    for (const row of practiceRefs.all(id, key, current.stage)) add(row);
    for (const row of recommended.all({ id })) add(row);
    const pending = reviews(id);
    for (const row of pending) for (const ref of row.refs) add(clip(ref, ref.title || row.topic));
    const recent = mastery.list({ goalId: id, kind: "application", limit: 3 });
    return { ...current, related: [...related.values()].slice(0, 6), pending, recent };
  }

  function clips(id, query) {
    state(id);
    if (typeof query !== "string" || !query.trim() || query.length > 200) fail("请输入 1 至 200 字的笔记或片段关键词。");
    return searchArchivedClips(query.trim().toLowerCase().split(/\s+/u), 8);
  }

  function record(id, current, input, channel) {
    const { request_id, topic, text, refs = [] } = input;
    const review = typeof input.review === "string" ? input.review.trim() : input.review ?? "";
    if (typeof request_id !== "string" || !/^[a-zA-Z0-9_-]{8,100}$/u.test(request_id)) fail("请提供本次实践的记录编号。");
    if (typeof review !== "string" || review.length > 500) fail("待复核点请填写 500 字以内的文字。");
    if (!Array.isArray(refs) || refs.length > 6) fail("一次实践最多关联 6 个片段。");
    const observation = mastery.record({ id: `practice:${channel}:${request_id}`,
      goal_id: id, kind: "application", topic, text, refs });
    const prior = attribution.get(observation.id);
    if (prior) {
      if (prior.plan_key !== current.key || prior.stage !== current.stage || prior.review !== review) {
        fail("这次实践已经保存，请勿改写原记录。", 409);
      }
      return;
    }
    attribute.run(observation.id, current.key, current.stage, current.stages[current.stage].title, channel, review);
  }

  function update(id, input, channel = "web") {
    transaction(() => {
      const current = state(id);
      const { action, stage, revision, item } = input ?? {};
      if (revision !== current.revision) fail("计划或当前阶段已在别处更新，请重新读取进度。", 409);
      if (action === "review") {
        if (!reviews(id).some(row => row.item === item)) fail("待复核点已更新，请重新读取进度。", 409);
        markReviewed.run(id, item, new Date().toISOString());
        return;
      }
      if (action === "undo_review") {
        if (typeof item !== "string" || !undoReview.run(id, item).changes) fail("找不到这条复核记录。", 404);
        return;
      }
      if (!Number.isInteger(stage) || !current.stages[stage]) fail("请先选择计划中的当前阶段。");
      if (action !== "select" && stage !== current.stage) fail("请核对当前阶段。", 409);
      if (action === "record") return record(id, current, input, channel);
      if (action === "complete") current.completed_at[stage] = new Date().toISOString();
      else if (action === "reopen") current.completed_at[stage] = null;
      else if (action !== "select") fail("无法识别目标进度操作。");
      save.run(id, current.key, stage, JSON.stringify(current.completed_at), randomUUID());
    });
    return get(id);
  }

  // A stage query needs neither private observations nor a scan of the video archive.
  function stageStatus(id, goal) {
    const { stages, stage, completed_at } = state(id, goal);
    return { stages, stage, completed_at };
  }

  return { get, update, clips, stageStatus };
}
