import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readFeed } from "./feed.mjs";
import { editionHistory } from "./history.mjs";
import { beijing, checkConfig, collectSources, formatBrief, normalize, selectArticles, shortText } from "./selection.mjs";

const feedbackPattern = /^主题晨报\s+(?:偏好|(?:多看|屏蔽|恢复)\s+[^\r\n]{1,40})$/u;

export function openTopicBrief(rawConfig, { notify, notificationScope, scoreKnowledgeRelevance, fetchFeed = readFeed } = {}) {
  const scope = typeof notificationScope === "string" && notificationScope.trim() ? notificationScope : null;
  const { stateFile, topic, keywords, sources } = rawConfig;
  if (!shortText(stateFile, 1024)) throw new Error("请核对晨报状态文件路径。");
  const defaults = [topic, keywords, sources].every(value => value === undefined) ? null : checkConfig(rawConfig);
  mkdirSync(dirname(stateFile), { recursive: true });
  const db = new DatabaseSync(stateFile);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS editions(day TEXT PRIMARY KEY, body TEXT NOT NULL, queued INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_scopes(day TEXT PRIMARY KEY, scope TEXT);
    CREATE TABLE IF NOT EXISTS articles(link TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS preferences(term TEXT PRIMARY KEY, action TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY, receipt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS subscription(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL);`);
  const history = editionHistory(db, transaction);

  function settings() {
    const row = db.prepare("SELECT revision, config FROM subscription WHERE id=1").get();
    return row ? { revision: row.revision, config: checkConfig(JSON.parse(row.config)) } : { revision: 0, config: defaults };
  }

  function configure(input, revision) {
    const config = checkConfig(input);
    return transaction(() => {
      if (revision !== settings().revision) return false;
      db.prepare("INSERT OR REPLACE INTO subscription VALUES(1,?,?)").run(revision + 1, JSON.stringify(config));
      return true;
    });
  }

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
    const { config } = settings();
    if (!config) return "请先在工作台的主题晨报中配置订阅。";
    const terms = preferences().map(pref => pref.action + " " + pref.term);
    return [`当前主题：${config.topic}。关键词：${config.keywords.join("、")}。`, ...terms,
      "发送「主题晨报 多看 关键词」「主题晨报 屏蔽 关键词」或「主题晨报 恢复 关键词」调整后续筛选。"].join("\n");
  }
  function updatePreference({ id, args, signal }) {
    signal?.throwIfAborted();
    const { action, keyword } = args;
    if (!["多看", "屏蔽", "恢复"].includes(action) || typeof keyword !== "string") return { ok: false, text: "请核对筛选偏好。" };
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
  async function collect(config, signal) {
    const collected = await collectSources(config.sources, fetchFeed, signal);
    // Only the trusted plugin configuration can opt in, never a submitted subscription.
    if (rawConfig.useWiki !== true || !collected.entries.length) return collected;
    const scores = [];
    if (typeof scoreKnowledgeRelevance === "function") {
      try {
        for (let start = 0; start < collected.entries.length; start += 2000) {
          const texts = collected.entries.slice(start, start + 2000)
            .map(item => (item.title + " " + (item.summary ?? "")).slice(0, 2000));
          const batch = await scoreKnowledgeRelevance(texts);
          signal.throwIfAborted();
          if (!Array.isArray(batch) || batch.length !== texts.length ||
              !Array.from(batch).every(value => value === 0 || value === 1 || value === 2)) break;
          scores.push(...batch);
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    // A partial score set would unfairly promote the first sources over the rest.
    collected.wikiScores = scores.length === collected.entries.length ? scores : null;
    return collected;
  }

  function select(collected, config, now) {
    const past = db.prepare("SELECT day FROM articles WHERE link=?");
    const ignored = db.prepare("SELECT 1 FROM article_ratings WHERE link=? AND rating='无关'");
    return selectArticles(collected, config, preferences(), key => {
      if (ignored.get(key)) return "已标记无关";
      const previous = past.get(key);
      return previous ? `${previous.day} 已入选` : null;
    }, now);
  }

  async function preview(input, now, signal) {
    const config = checkConfig(input);
    const collected = await collect(config, signal);
    signal.throwIfAborted();
    return select(collected, config, now);
  }

  // An absent row belongs to an old host. A NULL scope marks a legacy draft already
  // paused on upgrade, so a later missing binding cannot silently release it.
  if (scope && notify) {
    db.exec(`INSERT OR IGNORE INTO notification_scopes(day,scope)
      SELECT day,NULL FROM editions WHERE queued=0 AND body<>''`);
  }
  const readBinding = db.prepare("SELECT scope FROM notification_scopes WHERE day=?");
  function bindingIssue(day, pending) {
    const binding = readBinding.get(day);
    if (!binding) return pending && scope ? "legacy" : null;
    if (binding.scope === null) return "legacy";
    if (!scope) return "unavailable";
    return scope === binding.scope ? null : "changed";
  }

  function edition(day) {
    const result = history.edition(day);
    if (result?.id) result.bindingIssue = bindingIssue(day, result.status === "pending");
    return result;
  }

  function heldEditions() {
    return db.prepare("SELECT day FROM editions WHERE queued=0 AND body<>'' ORDER BY day DESC").all()
      .map(({ day }) => ({ day, issue: bindingIssue(day, true) })).filter(item => item.issue);
  }

  async function deliverPending(signal) {
    const pending = db.prepare(`SELECT day,body,checked FROM editions LEFT JOIN reports USING(day)
      WHERE queued=0 AND body<>'' ORDER BY day`).all();
    let firstFailure;
    for (const edition of pending) {
      signal.throwIfAborted();
      if (bindingIssue(edition.day, true)) continue;
      const id = "topic-brief:" + edition.day;
      try {
        const receipt = await notify({ id, text: edition.body, ...(edition.checked && { triggeredAt: edition.checked }) });
        if (receipt?.id !== id || !["queued", "duplicate"].includes(receipt.status)) throw new Error("未收到晨报入队回执。");
        db.prepare("UPDATE editions SET queued=1 WHERE day=?").run(edition.day);
      } catch (error) {
        signal.throwIfAborted();
        firstFailure ??= error ?? new Error("晨报入队失败。");
      }
    }
    // Keep the normal retry interval, but only after all independent events had a chance to queue.
    if (firstFailure !== undefined) throw firstFailure;
  }

  async function prepareEdition(now, signal) {
    const { config, revision } = settings();
    const [day, clock] = beijing.format(now).split(" ");
    const existing = db.prepare("SELECT 1 FROM editions WHERE day=?");
    if (!config || clock < config.time || existing.get(day)) return;
    const collected = await collect(config, signal);
    signal.throwIfAborted();
    return transaction(() => {
      if (existing.get(day) || settings().revision !== revision) return false;
      const report = select(collected, config, now);
      history.record(day, now, report);
      const missing = report.sources.filter(source => source.reason).map(source => source.name);
      const items = report.selected;
      if (!items.length && missing.length) return true;
      const body = items.length ? formatBrief(config.topic, day, items, missing) : "";
      // Keep the legacy marker for empty editions. Only non-empty bodies have a notification.
      db.prepare("INSERT INTO editions(day,body,queued) VALUES(?,?,?)").run(day, body, body ? 0 : 1);
      if (body && scope) db.prepare("INSERT INTO notification_scopes(day,scope) VALUES(?,?)").run(day, scope);
      const add = db.prepare("INSERT INTO articles(link,day) VALUES(?,?)");
      for (const item of items) add.run(item.key, day);
      return false;
    });
  }

  async function run(now, signal) {
    // An older queue outage must not prevent today's selection from being recorded.
    const retry = await prepareEdition(now, signal);
    await deliverPending(signal);
    if (retry) throw new Error("部分订阅源读取失败，稍后重试。");
  }

  return { command: { match: feedbackPattern, handle: feedback }, readPreferences, updatePreference, preferences,
    settings, configure, preview, run, days: history.days, edition, heldEditions, mark: history.mark,
    bookmarks: history.bookmarks, close: () => db.close() };
}
