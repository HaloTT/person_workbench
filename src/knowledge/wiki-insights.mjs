import { personalizationTerms } from "./personalization.mjs";

const normalize = value => value.trim().normalize("NFKC").toLowerCase();
const labels = { collected: "已收录", read: "已接触", self_report: "个人自述", understanding: "有理解证据",
  application: "有应用证据", review: "待复核" };

function graphLinks(pages) {
  const names = new Set(pages.map(page => page.name));
  const links = [];
  const pairs = new Set();
  function add(from, to, kind) {
    const key = JSON.stringify([from, to].sort());
    if (from === to || !names.has(to) || pairs.has(key)) return;
    links.push({ from, to, kind });
    pairs.add(key);
  }
  for (const page of pages) {
    for (const link of page.relations ?? []) add(page.name, link.name, link.kind);
  }
  for (const page of pages) {
    for (const to of page.related ?? []) add(page.name, to, "相关");
  }
  return links;
}

function evidenceFor(store, goalId) {
  const rows = store.readingFeedback.listEvidence({ goalId, limit: 250 }).map(row => ({
    name: row.topic, at: new Date(row.answered_at).toISOString(),
    status: row.correct ? "understanding" : "review",
    reason: row.correct ? "首次自测答对，可结合其他案例继续验证。" : "首次自测答错，建议回看原文，再用自己的话解释。",
    refs: [{ task_id: row.task_id, start: row.evidence.start, end: row.evidence.end }]
  }));
  for (let offset = 0; ; offset += 250) {
    const observations = store.mastery.list({ goalId, limit: 250, offset });
    for (const row of observations) {
      const status = row.kind === "explanation" ? "understanding" : row.kind;
      const reason = { application: "记录过一次实际应用。", understanding: "曾用自己的话解释这个知识点。",
        self_report: "只有个人自述，可尝试举例或做一次自测。" }[status];
      rows.push({ name: row.topic, status, reason, at: row.observed_at, refs: row.refs });
    }
    if (observations.length < 250) break;
  }
  // A later self-report alone cannot overwrite a dated exercise or practice record.
  return rows.sort((a, b) => Number(a.status === "self_report") - Number(b.status === "self_report") || b.at.localeCompare(a.at));
}

function relatesToGoal(page, goal, description, keywords) {
  if (page.goals?.includes(goal.id)) return true;
  for (const name of page.labels) {
    if (name.length > 1 && description.includes(name)) return true;
  }
  let shared = 0;
  for (const word of page.words) if (keywords.has(word)) shared++;
  return shared >= 2 || (shared === 1 && page.words.size === 1);
}

function suggestionFor(goal, topics, progress) {
  if (!goal.active) return "目标已暂停，保留历史记录。";
  const gaps = topics.filter(topic => topic.status === "review");
  if (gaps.length) return "先复核「" + gaps[0].name + "」的自测依据，找一个新例子验证判断条件。";
  const pending = topics.find(topic => ["read", "self_report"].includes(topic.status));
  if (pending) return "试着用自己的话解释「" + pending.name + "」，再回看出处。";
  const collected = topics.find(topic => topic.status === "collected");
  if (collected) return "先阅读「" + collected.name + "」的原始资料，记录适用条件。";
  if (topics.length) return "为「" + topics[0].name + "」补充一次新的应用案例，记录结果和限制。";
  const current = goal.plan && progress?.stageStatus?.(goal.id, goal);
  if (current?.stage != null && current.completed_at[current.stage]) {
    return current.completed_at.every(Boolean) ? "计划阶段已全部确认完成，可回顾实践结果。"
      : "当前阶段已完成，可在「我的目标」选择下一个阶段。";
  }
  return "可围绕「" + (goal.plan?.stages?.[current?.stage ?? 0]?.title ?? goal.title) + "」补充一份具体案例。";
}

export function wikiInsights({ store, pages, now = Date.now() }) {
  const readTimes = new Map();
  const names = new Map();
  const topics = pages.filter(page => page.kind !== "qa" && page.points.length).map(page => {
    const labels = [page.name, ...(page.aliases ?? [])].map(normalize);
    for (const label of labels) names.set(label, names.has(label) && names.get(label) !== page.name ? null : page.name);
    return { ...page, labels, words: personalizationTerms([page.name, ...labels, page.summary].join(" ")) };
  });
  function readingFor(page) {
    const refs = page.points.flatMap(point => point.refs);
    let latest = 0;
    for (const { task_id: id } of refs) {
      if (id.startsWith("ext-")) continue;
      if (!readTimes.has(id)) readTimes.set(id, store.readingFeedback.get(id)?.read_at ?? 0);
      latest = Math.max(latest, readTimes.get(id));
    }
    return latest
      ? { status: "read", reason: "有关联笔记标记为已读，尚缺答题或实践依据。", at: new Date(latest).toISOString(), refs }
      : { status: "collected", reason: "已收录资料，尚无明确的阅读或掌握证据。", refs };
  }

  const reviews = [];
  const goals = store.goals.list().map(goal => {
    const description = normalize([goal.title, goal.context, goal.interests, goal.plan?.outcome,
      ...(goal.plan?.stages ?? []).map(stage => stage.title)].join(" "));
    const keywords = personalizationTerms(description);
    const byTopic = new Map();
    // Similar wording can suggest a page for a goal. It is never enough to assign
    // a person's mastery evidence to a different topic or a different goal.
    for (const item of evidenceFor(store, goal.id)) {
      const label = normalize(item.name);
      const name = names.get(label);
      const key = name ? normalize(name) : label;
      if (!byTopic.has(key)) byTopic.set(key, { ...item, ...(name && { name, page: name }) });
    }
    const linked = [];
    for (const page of topics) {
      const key = normalize(page.name);
      const observation = byTopic.get(key);
      if (!observation && !relatesToGoal(page, goal, description, keywords)) continue;
      linked.push(page.name);
      if (!observation) byTopic.set(key, { name: page.name, page: page.name, ...readingFor(page) });
      else if (!observation.refs.length) observation.refs = page.points.flatMap(point => point.refs);
    }
    const items = [...byTopic.values()].map(item => ({ ...item, label: labels[item.status] }));
    if (goal.active) for (const item of items) {
      const wrong = item.status === "review";
      const revisit = ["application", "understanding"].includes(item.status) && now - Date.parse(item.at) >= 30 * 86_400_000;
      if (wrong || revisit) reviews.push({ goalId: goal.id, goalTitle: goal.title, topic: item.name, page: item.page,
        reason: wrong ? item.reason : "上次相关证据已有 30 天，可挑一个新场景复习。", refs: item.refs });
    }
    return { id: goal.id, title: goal.title, active: goal.active, pages: linked,
      topics: items, suggestion: suggestionFor(goal, items, store.goalProgress) };
  });
  return { goals, reviews, edges: graphLinks(pages) };
}
