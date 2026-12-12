import { publicLink } from "./feed.mjs";

export const beijing = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" });
const dayMs = 86_400_000;
export const normalize = value => value.normalize("NFKC").toLowerCase();
export const shortText = (value, length) => typeof value === "string" && value.trim() && value.length <= length && !/[\p{Cc}\p{Cf}]/u.test(value);

export function checkConfig({ topic, keywords, sources, time = "08:00", limit = 3 }) {
  if (!shortText(topic, 60) || !Array.isArray(keywords) || !keywords.length || keywords.length > 20 ||
      keywords.some(word => !shortText(word, 40))) throw new Error("请配置主题和 1 至 20 个关键词。");
  if (!Array.isArray(sources) || !sources.length || sources.length > 8 ||
      sources.some(source => !shortText(source?.name, 40) || !shortText(source.url, 600) || !publicLink(source.url))) {
    throw new Error("请配置 1 至 8 个带名称的公开 HTTPS 订阅源。");
  }
  if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(time) ||
      !Number.isInteger(limit) || limit < 1 || limit > 5) throw new Error("请核对北京时间和条目上限。");
  return { topic: topic.trim(), keywords: [...new Set(keywords.map(word => word.trim()))], sources, time, limit };
}

export async function collectSources(sources, fetchFeed, signal) {
  signal.throwIfAborted();
  const results = await Promise.all(sources.map(async source => {
    let invalid = 0;
    try {
      const entries = await fetchFeed(source, signal, () => invalid++);
      return { source: { name: source.name, count: entries.length, invalid }, entries };
    } catch (error) {
      const reason = error?.name === "TimeoutError" ? "读取超时" :
        error?.code === "INVALID_FEED" ? "格式无效" :
        error?.code === "LARGE_FEED" ? "超过 1 MiB" : "读取失败";
      return { source: { name: source.name, reason }, entries: [] };
    }
  }));
  signal.throwIfAborted();
  return { sources: results.map(result => result.source), entries: results.flatMap(result => result.entries) };
}

// Both previews and scheduled editions use the same ordering and rejection reasons.
// Store enough to review a link without retaining the full text of every feed.
export function selectArticles({ entries, sources, wikiScores }, { topic, keywords, limit }, preferences, lookup, now) {
  const boosted = preferences.filter(pref => pref.action === "多看");
  const blocked = preferences.filter(pref => pref.action === "屏蔽");
  const ranked = [];
  const omitted = [];
  for (const [index, { title, summary = "", source, time, url, key }] of entries.entries()) {
    const item = { title, source, time, url, key };
    const text = normalize(title + " " + summary);
    const matches = keywords.filter(word => text.includes(normalize(word)));
    const block = blocked.find(pref => text.includes(pref.term));
    const reason = item.time > now ? "尚未发布" : item.time < now - 7 * dayMs ? "超过七天" :
      !matches.length ? "未命中关键词" : block ? `屏蔽「${block.term}」` : lookup(item.key);
    if (reason) omitted.push({ ...item, reason });
    else {
      if (wikiScores?.[index]) item.wikiScore = wikiScores[index];
      ranked.push({ ...item, matches, boosts: boosted.filter(pref => text.includes(pref.term)) });
    }
  }
  ranked.sort((a, b) => b.boosts.length - a.boosts.length || (b.wikiScore ?? 0) - (a.wikiScore ?? 0) ||
    b.matches.length - a.matches.length ||
    b.time - a.time || a.key.localeCompare(b.key));
  const selected = [];
  const seen = new Set();
  for (const item of ranked) {
    if (seen.has(item.key)) omitted.push({ ...item, reason: "同一期重复" });
    else if (selected.length === limit) omitted.push({ ...item, reason: "超出条数上限" });
    else selected.push(item);
    seen.add(item.key);
  }
  return { topic, keywords, limit, sources, selected, omitted,
    ...(wikiScores !== undefined && { wikiStatus: wikiScores ? "scored" : "unavailable" }) };
}

export function wikiReason(score) {
  return score === 2 ? "涉及待复核知识" : score === 1 ? "适合补充现有知识" : "";
}

export function formatBrief(topic, day, articles, missing) {
  const paragraphs = [`【主题晨报】${topic} · ${day}`];
  for (const [index, item] of articles.entries()) {
    const reasons = [`命中「${item.matches.slice(0, 3).join("、")}」`];
    if (item.boosts.length) reasons.push(`偏好「${item.boosts[0].term}」`);
    if (item.wikiScore) reasons.push(wikiReason(item.wikiScore));
    paragraphs.push(`${index + 1}. ${item.title}\n${item.source} · ${beijing.format(item.time)} 北京时间\n${reasons.join("，")}\n${item.url}`);
  }
  if (missing.length) paragraphs.push("本期未取得：" + missing.join("、"));
  paragraphs.push("调整后续内容：主题晨报 多看 关键词 / 主题晨报 屏蔽 关键词");
  return paragraphs.join("\n\n");
}
