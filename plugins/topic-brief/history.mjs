// Preserve the original editions, articles and feedback tables for existing installations.
export function editionHistory(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reports(day TEXT PRIMARY KEY, checked INTEGER NOT NULL, report TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS source_failures(day TEXT, name TEXT, reason TEXT, last_at INTEGER, attempts INTEGER,
      PRIMARY KEY(day, name, reason));
    CREATE TABLE IF NOT EXISTS article_ratings(link TEXT, day TEXT, rating TEXT NOT NULL, PRIMARY KEY(link, day));
    CREATE TABLE IF NOT EXISTS bookmarks(goal TEXT, link TEXT, day TEXT NOT NULL, article TEXT NOT NULL,
      PRIMARY KEY(goal, link));`);

  function record(day, checked, report) {
    db.prepare("INSERT OR REPLACE INTO reports VALUES(?,?,?)").run(day, checked, JSON.stringify(report));
    const log = db.prepare(`INSERT INTO source_failures VALUES(?,?,?,?,1)
      ON CONFLICT(day,name,reason) DO UPDATE SET last_at=excluded.last_at, attempts=attempts+1`);
    for (const { name, reason } of report.sources) {
      if (reason) log.run(day, name, reason, checked);
    }
  }

  function days() {
    return db.prepare("SELECT day FROM editions UNION SELECT day FROM reports ORDER BY day DESC").all().map(row => row.day);
  }

  function edition(day) {
    const row = db.prepare(`SELECT body,queued,checked,report FROM editions FULL JOIN reports USING(day)
      WHERE day=?`).get(day);
    if (!row) return null;
    const { body, queued, checked, report } = row;
    const failures = db.prepare("SELECT * FROM source_failures WHERE day=? ORDER BY last_at DESC").all(day);
    const status = body === null ? "failed" : !body ? "empty" : queued ? "queued" : "pending";
    const result = { day, checked, status, id: body ? "topic-brief:" + day : null, body, failures };
    if (!report) return result;
    const detail = JSON.parse(report);
    const ratings = new Map(db.prepare("SELECT link,rating FROM article_ratings WHERE day=?").all(day)
      .map(row => [row.link, row.rating]));
    const saved = Map.groupBy(db.prepare("SELECT link,goal FROM bookmarks").all(), row => row.link);
    for (const item of [...detail.selected, ...detail.omitted]) {
      item.rating = ratings.get(item.key);
      item.goals = saved.get(item.key)?.map(row => row.goal) ?? [];
    }
    return { ...result, ...detail };
  }

  // The form supplies a reference only. Resolve the item from a finalized edition.
  function mark({ day, key, action, goal }) {
    return transaction(() => {
      const row = db.prepare("SELECT report FROM reports JOIN editions USING(day) WHERE day=?").get(day);
      if (!row) return false;
      const { selected, omitted } = JSON.parse(row.report);
      const item = selected.find(entry => entry.key === key) ?? omitted.find(entry => entry.key === key);
      if (!item) return false;
      if (action === "收藏" && goal) {
        db.prepare("INSERT OR IGNORE INTO bookmarks VALUES(?,?,?,?)").run(goal, key, day, JSON.stringify(item));
      } else if (action === "取消收藏" && goal) {
        db.prepare("DELETE FROM bookmarks WHERE goal=? AND link=?").run(goal, key);
      } else if (action === "清除标记") {
        db.prepare("DELETE FROM article_ratings WHERE link=? AND day=?").run(key, day);
      } else if (action === "无关" || (action === "漏选" && item.reason)) {
        db.prepare("INSERT OR REPLACE INTO article_ratings VALUES(?,?,?)").run(key, day, action);
      } else return false;
      return true;
    });
  }

  function bookmarks(goal) {
    return db.prepare(`SELECT day,goal,article FROM bookmarks WHERE (?='' OR goal=?) ORDER BY rowid DESC`)
      .all(goal, goal).map(({ day, goal, article }) => ({ day, goal, item: JSON.parse(article) }));
  }

  return { record, days, edition, mark, bookmarks };
}
