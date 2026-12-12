import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { publicLink, readFeed } from "./feed.mjs";

const beijing = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "short" });
const feedbackPattern = /^主题晨报\s+(?:偏好|(?:多看|屏蔽|恢复)\s+[^\r\n]{1,40})$/u;
const dayMs = 86_400_000;
const normalize = value => value.normalize("NFKC").toLowerCase();
const shortText = (value, length) => typeof value === "string" && value.trim() && value.length <= length && !/[\p{Cc}\p{Cf}]/u.test(value);

function checkConfig({ topic, keywords, sources, time = "08:00", limit = 3, stateFile }) {
  if (!shortText(topic, 60) || !Array.isArray(keywords) || !keywords.length || keywords.length > 20 ||
      keywords.some(word => !shortText(word, 40))) throw new Error("请配置主题和 1 至 20 个关键词。");
  if (!Array.isArray(sources) || !sources.length || sources.length > 8 ||
      sources.some(source => !shortText(source?.name, 40) || !publicLink(source.url))) {
    throw new Error("请配置 1 至 8 个带名称的公开 HTTPS 订阅源。");
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/u.test(time) || !Number.isInteger(limit) || limit < 1 || limit > 5 ||
      !shortText(stateFile, 1024)) throw new Error("请核对北京时间、条目上限和状态文件路径。");
  return { topic: topic.trim(), keywords: [...new Set(keywords.map(word => word.trim()))], sources, time, limit, stateFile };
}

function selectArticles(candidates, keywords, preferences, seen, limit, now) {
  const boosted = preferences.filter(pref => pref.action === "多看");
  const blocked = preferences.filter(pref => pref.action === "屏蔽");
  const ranked = [];
  for (const item of candidates) {
    if (item.time > now || item.time < now - 7 * dayMs) continue;
    const text = normalize(item.title + " " + item.summary);
    const matches = keywords.filter(word => text.includes(normalize(word)));
    if (!matches.length || blocked.some(pref => text.includes(pref.term)) || seen.get(item.key)) continue;
    const boosts = boosted.filter(pref => text.includes(pref.term));
    ranked.push({ ...item, matches, boosts });
  }
  ranked.sort((a, b) => b.boosts.length - a.boosts.length || (b.wikiScore ?? 0) - (a.wikiScore ?? 0) || b.matches.length - a.matches.length ||
    b.time - a.time || a.key.localeCompare(b.key));
  const unique = new Map();
  for (const item of ranked) {
    if (!unique.has(item.key)) unique.set(item.key, item);
    if (unique.size === limit) break;
  }
  return [...unique.values()];
}

function formatBrief(topic, day, articles, missing) {
  const paragraphs = [`【主题晨报】${topic} · ${day}`];
  for (const [index, item] of articles.entries()) {
    const reasons = [`命中「${item.matches.slice(0, 3).join("、")}」`];
    if (item.boosts.length) reasons.push(`偏好「${item.boosts[0].term}」`);
    if (item.wikiScore) reasons.push(item.wikiScore === 2 ? "涉及待复核知识" : "适合补充现有知识");
    paragraphs.push(`${index + 1}. ${item.title}\n${item.source} · ${beijing.format(item.time)} 北京时间\n${reasons.join("，")}\n${item.url}`);
  }
  if (missing.length) paragraphs.push("本期未取得：" + missing.join("、"));
  paragraphs.push("调整后续内容：主题晨报 多看 关键词 / 主题晨报 屏蔽 关键词");
  return paragraphs.join("\n\n");
}

export function openTopicBrief(rawConfig, { notify, fetchFeed = readFeed, scoreKnowledgeRelevance }) {
  const config = checkConfig(rawConfig);
  mkdirSync(dirname(config.stateFile), { recursive: true });
  const db = new DatabaseSync(config.stateFile);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS editions(day TEXT PRIMARY KEY, body TEXT NOT NULL, queued INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS articles(link TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS preferences(term TEXT PRIMARY KEY, action TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY, receipt TEXT NOT NULL);`);
  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const preferences = () => db.prepare("SELECT term,action FROM preferences ORDER BY term").all();
  function readPreferences() {
    const terms = preferences().map(pref => pref.action + " " + pref.term);
    return [`当前主题：${config.topic}。关键词：${config.keywords.join("、")}。`, ...terms,
      "发送「主题晨报 多看 关键词」「主题晨报 屏蔽 关键词」或「主题晨报 恢复 关键词」调整后续筛选。"].join("\n");
  }
  function updatePreference({ id, args, signal }) {
    signal?.throwIfAborted();
    const { action, keyword } = args;
    const term = normalize(keyword.trim());
    if (!shortText(term, 40)) return { ok: false, text: "请提供 1 至 40 个字符的关键词。" };
    return transaction(() => {
      const previous = db.prepare("SELECT receipt FROM feedback WHERE id=?").get(id);
      if (previous) return { ok: true, text: previous.receipt };
      if (action === "恢复") db.prepare("DELETE FROM preferences WHERE term=?").run(term);
      else db.prepare("INSERT OR REPLACE INTO preferences(term,action) VALUES(?,?)").run(term, action);
      const receipt = `已${action}「${term}」，从下一期筛选起生效。`;
      db.prepare("INSERT INTO feedback(id,receipt) VALUES(?,?)").run(id, receipt);
      return { ok: true, text: receipt };
    });
  }
  function feedback({ id, text, signal }) {
    signal?.throwIfAborted();
    if (!feedbackPattern.test(text)) return "发送「主题晨报 偏好」查看用法。";
    const [, action, keyword] = /^主题晨报\s+(\S+)(?:\s+(.+))?$/u.exec(text);
    return action === "偏好" ? readPreferences() : updatePreference({ id, args: { action, keyword }, signal }).text;
  }
  async function deliverPending(signal) {
    for (const edition of db.prepare("SELECT day,body FROM editions WHERE queued=0 ORDER BY day").all()) {
      signal.throwIfAborted();
      const id = "topic-brief:" + edition.day;
      const receipt = await notify({ id, text: edition.body });
      if (receipt?.id !== id || !["queued", "duplicate"].includes(receipt.status)) throw new Error("未收到晨报入队回执。");
      db.prepare("UPDATE editions SET queued=1 WHERE day=?").run(edition.day);
    }
  }
  async function run(now, signal) {
    await deliverPending(signal);
    const [day, clock] = beijing.format(now).split(" ");
    const existing = db.prepare("SELECT 1 FROM editions WHERE day=?");
    if (clock < config.time || existing.get(day)) return;
    signal.throwIfAborted();
    const results = await Promise.allSettled(config.sources.map(source => fetchFeed(source, signal)));
    signal.throwIfAborted();
    let candidates = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
    if (rawConfig.useWiki === true && scoreKnowledgeRelevance && candidates.length) {
      try {
        const scores = await scoreKnowledgeRelevance(candidates.map(item => (item.title + " " + item.summary).slice(0, 2000)));
        candidates = candidates.map((item, i) => ({ ...item, wikiScore: scores[i] }));
      } catch { /* Keep ordinary feed ranking available while the Wiki is unavailable. */ }
      signal.throwIfAborted();
    }
    const missing = config.sources.filter((_, index) => results[index].status === "rejected").map(source => source.name);
    transaction(() => {
      if (existing.get(day)) return;
      const items = selectArticles(candidates, config.keywords, preferences(), db.prepare("SELECT 1 FROM articles WHERE link=?"), config.limit, now);
      if (!items.length && missing.length) throw new Error("部分订阅源读取失败，稍后重试。");
      const body = items.length ? formatBrief(config.topic, day, items, missing) : "";
      db.prepare("INSERT INTO editions(day,body,queued) VALUES(?,?,?)").run(day, body, body ? 0 : 1);
      const add = db.prepare("INSERT INTO articles(link,day) VALUES(?,?)");
      for (const item of items) add.run(item.key, day);
    });
    await deliverPending(signal);
  }
  return { command: { match: feedbackPattern, handle: feedback }, readPreferences, updatePreference, run, close: () => db.close() };
}
