import { createHash } from "node:crypto";
import { verifyVideoReferences } from "./video-references.mjs";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set("如何 这个 那个 一个 进行 可以 我们 视频 内容 方法 个人 关注 以及 的是 这些 相关 什么 学习 了解 the and for with this that how from video".split(" "));

function compact(value, limit) {
  if (typeof value !== "string") return "";
  const clean = value.replace(/(?:https?|file):\/\/[^\s<>]+/giu, "〔链接〕").replace(/\s+/gu, " ").trim();
  return Array.from(clean).slice(0, limit).join("");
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

function validRange(row) {
  return Number.isFinite(row?.start) && Number.isFinite(row?.end) && row.start >= 0 && row.end > row.start;
}

export function createPersonalizationContext({ goals, wiki, store }) {
  return function contextFor({ taskId, source, note }) {
    const current = personalizationTerms([source?.title, note?.title, ...(note?.tags ?? []), compact(note?.summary, 900),
      ...(note?.highlights ?? []).slice(0, 8).map(item => compact(`${item.title} ${item.summary}`, 220))].filter(Boolean).join(" "));
    const active = goals.list().filter(goal => goal.active).map(goal => {
      const data = { id: goal.id, title: compact(goal.title, 100), context: compact(goal.context, 240),
        experience: compact(goal.experience, 240), interests: compact(goal.interests, 240),
        outcome: compact(goal.plan?.outcome, 180),
        stages: compact(goal.plan?.stages?.map(stage => stage.title).join("；"), 180) };
      const terms = personalizationTerms([data.title, data.context, data.experience, data.interests, data.outcome, data.stages].join(" "));
      return { data, terms, score: overlap(terms, current) };
    }).sort((a, b) => b.score - a.score).slice(0, 8);
    const selected = active.map(item => item.data);
    if (!selected.length) return { goals: [], evidence: [] };
    const goalWords = new Set(active.flatMap(item => [...item.terms]));
    function relevance(text) {
      const terms = personalizationTerms(text);
      return 3 * overlap(terms, current) + overlap(terms, goalWords);
    }

    const candidates = [];
    function consider(type, title, text, task_id, range, extra = 0) {
      if (typeof task_id !== "string" || task_id.startsWith("ext-") || task_id === taskId || !validRange(range)) return;
      const label = compact(title, 100);
      const excerpt = compact(text, 300);
      if (!label || !excerpt) return;
      const score = 2 * relevance(excerpt) + relevance(label) + extra;
      if (score) candidates.push({ score, ref: range, item: { type, title: label, text: excerpt, task_id, start: range.start, end: range.end } });
    }

    const archives = new Map();
    function archive(id) {
      if (!archives.has(id)) {
        const task = store.findById(id);
        archives.set(id, task?.status === "complete" && task.note ? task : null);
      }
      return archives.get(id);
    }
    for (const { task_id } of store.listArchivedSources().slice(0, 24)) {
      if (task_id === taskId) continue;
      const task = archive(task_id);
      if (!task || task.id === taskId) continue;
      for (const clip of task.note.highlights.slice(0, 12)) {
        consider("note", task.note.title, [clip.title, clip.summary].join("。"), task.id, clip);
      }
    }

    const pages = wiki.names().map(name => ({ name, score: relevance(name) })).sort((a, b) => b.score - a.score);
    for (const { name } of pages.slice(0, 64)) {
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
        for (const ref of point.refs) consider("wiki", name, point.text, ref.task_id, ref, extra);
      }
      for (const entry of page.questions) {
        const text = `问：${compact(entry.question, 90)} 答：${compact(entry.answer, 200)}`;
        for (const ref of entry.refs) consider("wiki", name, text, ref.task_id, ref, extra);
      }
    }

    const evidence = [];
    const counts = new Map();
    const ids = new Set();
    const origins = new Map();
    for (const { item, ref } of candidates.sort((a, b) => b.score - a.score)) {
      if (item.type === "wiki") {
        try { item.task_id = verifyVideoReferences([ref], archive, origins)[0].task_id; }
        catch (error) {
          if (error.code) throw error;
          continue;
        }
        if (item.task_id === taskId) continue;
      }
      const group = item.type === "wiki" ? `wiki:${item.title}` : `note:${item.task_id}`;
      if ((counts.get(group) ?? 0) >= 2) continue;
      const id = createHash("sha256").update(JSON.stringify(item)).digest("hex").slice(0, 24);
      if (ids.has(id)) continue;
      ids.add(id);
      counts.set(group, (counts.get(group) ?? 0) + 1);
      evidence.push({ id, ...item });
      if (evidence.length === 8) break;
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
