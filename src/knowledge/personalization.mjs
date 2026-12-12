import { createHash } from "node:crypto";
import { verifyVideoReferences } from "./video-references.mjs";

export const comparisonLimit = 8;
export const comparisonLabels = {
  covered: "相同做法", additional: "新增条件", different: "说法不同", unknown: "依据不足，待对照"
};

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set("如何 这个 那个 一个 进行 可以 我们 视频 内容 方法 个人 关注 以及 的是 这些 相关 什么 学习 了解 the and for with this that how from video".split(" "));

function compact(value, limit = Infinity) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/(?:https?|file):\/\/[^\s<>]+/giu, "〔链接〕").replace(/\s+/gu, " ").trim();
  return clean.length > limit ? Array.from(clean).slice(0, limit).join("") : clean;
}

export function personalizationTerms(text) {
  const result = new Set();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (isWordLike && segment.length > 1 && !common.has(segment)) result.add(segment);
  }
  // ICU can split terms such as 剪辑 and 录屏 into single characters on Windows.
  for (const run of normalized.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const characters = [...run];
    for (let i = 1; i < characters.length; i++) {
      const pair = characters[i - 1] + characters[i];
      if (!common.has(pair)) result.add(pair);
    }
  }
  return result;
}

function overlap(left, right) {
  let matches = 0;
  for (const word of left) if (right.has(word)) matches++;
  return matches;
}

// Score overlapping excerpts so a late mention in a long row can retain its original time range.
export function relevantPassage(text, limit, relevance) {
  if (text.length <= limit) return { text, score: relevance(text) };
  const characters = [...text];
  let best;
  for (let i = 0; i < characters.length; i += Math.floor(limit * .75)) {
    const passage = characters.slice(i, i + limit).join("");
    const score = relevance(passage);
    if (!best || score > best.score) best = { text: passage, score };
    if (i + limit >= characters.length) break;
  }
  return best;
}

function validRange(row) {
  return Number.isFinite(row?.start) && Number.isFinite(row?.end) && row.start >= 0 && row.end > row.start;
}

function currentExcerpt(task, item) {
  if (task?.status !== "complete" || !task.note || compact(task.note.title, 100) !== item.title) return false;
  const same = row => row.start === item.start && row.end === item.end;
  const matches = row => same(row) && compact([row.text, row.translation].join(" ")).includes(item.text);
  return task.note.highlights.some(clip => same(clip) && compact([clip.title, clip.summary].join("。")).includes(item.text))
    || task.note.cleaned_transcript?.some(matches) || task.transcript?.some(matches);
}

export function createPersonalizationContext({ goals, wiki, store }) {
  return function contextFor({ taskId, source, note }) {
    const availableGoals = goals.list().filter(goal => goal.active);
    if (!availableGoals.length) return { goals: [], evidence: [] };
    const focus = personalizationTerms([source?.title, note?.title, ...(note?.tags ?? []), note?.summary,
      ...(note?.highlights ?? []).map(item => `${item.title} ${item.summary}`)].filter(Boolean).join(" "));
    const current = new Set(focus);
    for (const row of note?.cleaned_transcript ?? []) {
      for (const term of personalizationTerms([row.text, row.translation].join(" "))) current.add(term);
    }
    const active = availableGoals.map(goal => {
      const data = { id: goal.id, title: compact(goal.title, 100), context: compact(goal.context, 240),
        experience: compact(goal.experience, 240), interests: compact(goal.interests, 240),
        outcome: compact(goal.plan?.outcome, 180),
        stages: compact(goal.plan?.stages?.map(stage => stage.title).join("；"), 180) };
      const terms = personalizationTerms([data.title, data.context, data.experience, data.interests, data.outcome, data.stages].join(" "));
      return { data, terms, score: overlap(terms, current) };
    }).sort((a, b) => b.score - a.score).slice(0, 8);
    const selected = active.map(item => item.data);
    const goalWords = new Set(active.flatMap(item => [...item.terms]));
    const vocabulary = current.size <= 80 ? [...current] : null;
    function relevance(text) {
      if (vocabulary) {
        const normalized = text.normalize("NFKC").toLowerCase();
        if (!vocabulary.some(term => normalized.includes(term))) return 0;
      }
      const terms = personalizationTerms(text);
      const shared = overlap(terms, current);
      return shared && (shared + 3 * overlap(terms, focus) + 2 * overlap(terms, goalWords));
    }

    const candidates = [];
    function consider(type, title, text, task_id, range, titleScore, best) {
      if (typeof task_id !== "string" || task_id.startsWith("ext-") || task_id === taskId || !validRange(range)) return;
      const passage = relevantPassage(compact(text), 260, relevance);
      if (!title || !passage.text) return;
      const score = 2 * passage.score + titleScore;
      if (!score) return;
      const item = { type, title, text: passage.text, task_id, start: range.start, end: range.end };
      if (!best) return candidates.push({ score, item, ref: range });
      // Highlight, cleaned and raw transcript rows may describe the same source range.
      const same = best.findIndex(row => row.item.start === item.start && row.item.end === item.end);
      if (same >= 0 && best[same].score >= score) return;
      if (same >= 0) best.splice(same, 1);
      best.push({ score, item });
      best.sort((a, b) => b.score - a.score);
      if (best.length > 2) best.pop();
    }

    // Stream the complete archive one video at a time. Keep only its two strongest ranges.
    for (const task of store.archivedContent(taskId)) {
      const title = compact(task.note.title, 100);
      const titleScore = relevance(title);
      const best = [];
      for (const clip of task.note.highlights) {
        consider("note", title, [clip.title, clip.summary].join("。"), task.id, clip, titleScore, best);
      }
      for (const rows of [task.note.cleaned_transcript, task.transcript]) {
        for (const row of rows ?? []) {
          consider("note", title, [row.text, row.translation].join(" "), task.id, row, titleScore, best);
        }
      }
      candidates.push(...best);
    }

    for (const name of wiki.names()) {
      const titleScore = relevance(name);
      let page;
      try { page = wiki.read(name); }
      catch (error) {
        // A page may disappear or contain invalid Markdown. Surface other I/O failures.
        if (error.code && error.code !== "ENOENT") throw error;
        continue;
      }
      const aliases = relevance((page.aliases ?? []).join(" "));
      const linked = page.goals?.some(id => selected.some(goal => goal.id === id));
      const extra = aliases + (linked ? 1 : 0);
      for (const point of page.points) {
        for (const ref of point.refs) consider("wiki", name, point.text, ref.task_id, ref, titleScore + extra);
      }
      for (const entry of page.questions) {
        const text = `问：${entry.question} 答：${entry.answer}`;
        for (const ref of entry.refs) consider("wiki", name, text, ref.task_id, ref, titleScore + extra);
      }
    }

    const evidence = [];
    const counts = new Map();
    const ids = new Set();
    const sources = new Map();
    for (const { item, ref } of candidates.sort((a, b) => b.score - a.score)) {
      if (item.type === "wiki") {
        try {
          const [verified] = verifyVideoReferences([ref], store.findById, sources);
          if (verified.task_id === taskId) continue;
          item.task_id = verified.task_id;
        } catch (error) {
          if (error.code) throw error;
          continue;
        }
      } else if (!currentExcerpt(store.findById(item.task_id), item)) {
        // A correction or cleanup can land after the archive scan and before ranking finishes.
        continue;
      }
      const group = item.type === "wiki" ? `wiki:${item.title}` : `note:${item.task_id}`;
      if ((counts.get(group) ?? 0) >= 2) continue;
      const id = createHash("sha256").update(JSON.stringify(item)).digest("hex").slice(0, 24);
      if (ids.has(id)) continue;
      ids.add(id);
      counts.set(group, (counts.get(group) ?? 0) + 1);
      evidence.push({ id, ...item });
      if (evidence.length === comparisonLimit) break;
    }
    const mastery = [];
    const observations = [];
    for (const goal of selected) {
      const latest = new Set();
      for (const row of store.readingFeedback?.listEvidence({ goalId: goal.id, limit: 20 }) ?? []) {
        if (row.task_id === taskId || latest.has(row.topic)) continue;
        latest.add(row.topic);
        const score = overlap(personalizationTerms(row.topic + " " + row.evidence.quote), current);
        if (score) mastery.push({ score, goal_id: goal.id, topic: compact(row.topic, 64),
          result: row.correct ? "correct" : "review" });
      }
      for (const row of store.mastery.list({ goalId: goal.id, limit: 20 })) {
        const text = compact(row.text, 200);
        const score = overlap(personalizationTerms(row.topic + " " + text), current);
        if (score) observations.push({ score, goal_id: goal.id, topic: compact(row.topic, 64), text,
          kind: row.kind, observed_at: row.observed_at });
      }
    }
    return { goals: selected, evidence,
      observations: observations.sort((a, b) => b.score - a.score || b.observed_at.localeCompare(a.observed_at))
        .slice(0, 6).map(({ score, ...row }) => row),
      mastery: mastery.sort((a, b) => b.score - a.score).slice(0, 8)
      .map(({ goal_id, topic, result }) => ({ goal_id, topic, result })) };
  };
}
