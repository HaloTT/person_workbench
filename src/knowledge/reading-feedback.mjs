function feedbackError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function nonempty(value) {
  return typeof value === "string" && Boolean(value.trim());
}

function validChoice(choice, options) {
  return Number.isSafeInteger(choice) && choice >= 0 && choice < options.length;
}

function storedQuestions(questions) {
  if (!Array.isArray(questions) || questions.length > 3) throw feedbackError(400, "每篇笔记最多保留三道自测题。");
  const ids = new Set();
  return Array.from(questions, question => {
    const { id, topic, prompt, options, correct_choice, explanation, evidence, goal_id, goal_title } = question ?? {};
    if (![id, topic, prompt, explanation].every(nonempty) || ids.has(id) || !Array.isArray(options) ||
        options.length < 2 || options.length > 4 || !Array.from(options).every(nonempty) || !validChoice(correct_choice, options)) {
      throw feedbackError(400, "自测题需要唯一编号、知识点、题目、选项、正确答案和解释。");
    }
    const { start, end, quote } = evidence ?? {};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !nonempty(quote)) {
      throw feedbackError(400, "自测题需要带时间范围的原文依据。");
    }
    if ((goal_id != null || goal_title != null) && ![goal_id, goal_title].every(nonempty)) {
      throw feedbackError(400, "关联目标时需要目标编号和名称。");
    }
    ids.add(id);
    return { id, topic, prompt, options, correct_choice, explanation, evidence: { start, end, quote },
      ...(goal_id == null ? {} : { goal_id, goal_title }) };
  });
}

export function createReadingFeedbackStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_progress (
      task_id TEXT PRIMARY KEY REFERENCES submissions(id),
      read_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_personal_text (
      task_id TEXT PRIMARY KEY REFERENCES submissions(id),
      text TEXT NOT NULL, revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_exercises (
      task_id TEXT PRIMARY KEY REFERENCES submissions(id),
      questions TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_answers (
      task_id TEXT NOT NULL REFERENCES reading_exercises(task_id),
      question_id TEXT NOT NULL,
      choice INTEGER NOT NULL CHECK (choice >= 0),
      answered_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, question_id)
    );
  `);

  const archived = db.prepare(`SELECT 1 FROM submissions WHERE id = ? AND status = 'complete' AND merged_into IS NULL`);
  const selectState = db.prepare(`SELECT progress.read_at, exercise.questions, (
      SELECT json_group_object(question_id, json_object('choice', choice, 'answered_at', answered_at))
      FROM reading_answers WHERE task_id = note.id
    ) AS answers
    FROM submissions AS note
    LEFT JOIN reading_progress AS progress ON progress.task_id = note.id
    LEFT JOIN reading_exercises AS exercise ON exercise.task_id = note.id
    WHERE note.id = ? AND note.status = 'complete' AND note.merged_into IS NULL`);
  const markRead = db.prepare(`INSERT INTO reading_progress (task_id, read_at) VALUES (?, ?)
    ON CONFLICT (task_id) DO NOTHING`);
  const clearRead = db.prepare("DELETE FROM reading_progress WHERE task_id = ?");
  const selectText = db.prepare("SELECT text, revision FROM reading_personal_text WHERE task_id = ?");
  const insertText = db.prepare(`INSERT INTO reading_personal_text(task_id, text, revision) VALUES (?, ?, 1)
    ON CONFLICT(task_id) DO NOTHING RETURNING text, revision`);
  const updateText = db.prepare(`UPDATE reading_personal_text SET text = ?, revision = revision + 1
    WHERE task_id = ? AND revision = ? AND text <> ? RETURNING text, revision`);
  const saveExercise = db.prepare(`INSERT INTO reading_exercises (task_id, questions) VALUES (?, ?)
    ON CONFLICT (task_id) DO NOTHING`);
  const selectQuestions = db.prepare("SELECT questions FROM reading_exercises WHERE task_id = ?");
  const recordAnswer = db.prepare(`INSERT INTO reading_answers (task_id, question_id, choice, answered_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (task_id, question_id) DO NOTHING`);
  const evidenceRows = db.prepare(`
    WITH observations AS (
      SELECT answer.rowid AS sequence, answer.task_id, answer.question_id, answer.answered_at,
        json_extract(note.note, '$.title') AS note_title,
        json_extract(question.value, '$.topic') AS topic,
        json_extract(question.value, '$.goal_id') AS goal_id,
        json_extract(question.value, '$.goal_title') AS goal_title,
        json_extract(question.value, '$.evidence') AS evidence,
        json_extract(question.value, '$.evidence.quote') AS quote,
        answer.choice = json_extract(question.value, '$.correct_choice') AS correct
      FROM reading_answers AS answer
      JOIN submissions AS note ON note.id = answer.task_id
      JOIN reading_exercises AS exercise ON exercise.task_id = answer.task_id
      JOIN json_each(exercise.questions) AS question ON json_extract(question.value, '$.id') = answer.question_id
    )
    SELECT task_id, note_title, question_id, topic, goal_id, goal_title, correct, answered_at, evidence
    FROM observations
    WHERE ($goalId IS NULL OR goal_id = $goalId)
      AND ($ids IS NULL OR task_id IN (SELECT value FROM json_each($ids)))
      AND NOT EXISTS (
        SELECT 1 FROM json_each($terms) WHERE
          instr(lower(topic || ' ' || coalesce(note_title, '') || ' ' || coalesce(goal_title, '') || ' ' || quote), value) = 0
      )
    ORDER BY answered_at DESC, sequence DESC LIMIT $limit OFFSET $offset
  `);

  function requireArchived(taskId) {
    if (!archived.get(taskId)) throw feedbackError(404, "找不到已归档的阅读笔记。");
  }

  function get(taskId) {
    const state = selectState.get(taskId);
    if (!state) return null;
    const answers = JSON.parse(state.answers);
    const questions = JSON.parse(state.questions ?? "[]").map(question => {
      const { correct_choice, explanation, evidence, ...visible } = question;
      if (!Object.hasOwn(answers, question.id)) return visible;
      const saved = answers[question.id];
      return { ...visible, answer: { ...saved, correct: saved.choice === correct_choice, correct_choice, explanation, evidence } };
    });
    return { read_at: state.read_at, prepared: state.questions !== null, questions };
  }

  function setRead(taskId, read) {
    requireArchived(taskId);
    if (typeof read !== "boolean") throw feedbackError(400, "请选择是否已读。");
    if (read) markRead.run(taskId, Date.now());
    else clearRead.run(taskId);
    return get(taskId);
  }

  function getPersonalText(taskId) {
    requireArchived(taskId);
    return selectText.get(taskId) ?? { text: "", revision: 0 };
  }

  function savePersonalText(taskId, input) {
    requireArchived(taskId);
    const { text, revision } = input ?? {};
    if (typeof text !== "string" || text.length > 65_536) throw feedbackError(400, "请输入 65,536 字符以内的笔记。");
    if (!Number.isSafeInteger(revision) || revision < 0) throw feedbackError(400, "请重新读取笔记版本。");
    const saved = revision === 0 ? insertText.get(taskId, text) : updateText.get(text, taskId, revision, text);
    if (saved) return saved;
    const current = getPersonalText(taskId);
    if (current.text === text) return current;
    throw feedbackError(409, "笔记已在别处更新，请查看最新内容后再保存。");
  }

  function saveQuestions(taskId, questions) {
    requireArchived(taskId);
    saveExercise.run(taskId, JSON.stringify(storedQuestions(questions)));
    return get(taskId);
  }

  function answer(taskId, questionId, choice) {
    requireArchived(taskId);
    if (!nonempty(questionId)) throw feedbackError(400, "请选择要作答的题目。");
    const questions = JSON.parse(selectQuestions.get(taskId)?.questions ?? "[]");
    const question = questions.find(item => item.id === questionId);
    if (!question) throw feedbackError(404, "找不到这道自测题。");
    if (!validChoice(choice, question.options)) throw feedbackError(400, "请选择题目中的一项答案。");
    recordAnswer.run(taskId, questionId, choice, Date.now());
    return get(taskId);
  }

  function listEvidence({ goalId = null, query = "", limit = 100, ids = null, offset = 0 } = {}) {
    const terms = Array.isArray(query) ? query : [query];
    if ((goalId !== null && !nonempty(goalId)) || terms.some(term => typeof term !== "string") ||
        !Number.isSafeInteger(limit) || limit < 0 || limit > 250 || !Number.isSafeInteger(offset) || offset < 0) {
      throw feedbackError(400, "请输入知识点查询词和有效的查询数量。");
    }
    return evidenceRows.all({ goalId, ids: ids && JSON.stringify(ids), offset,
      terms: JSON.stringify(terms.map(term => term.trim().toLowerCase())), limit })
      .map(row => ({ ...row, correct: Boolean(row.correct), evidence: JSON.parse(row.evidence) }));
  }

  return { get, setRead, getPersonalText, savePersonalText, saveQuestions, answer, listEvidence };
}
