import { randomUUID } from "node:crypto";
import { createWikiIndex } from "./wiki-index.mjs";

const lease = 120_000;
const iso = () => new Date().toISOString();

export function createWikiState(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wiki_jobs (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, fingerprint TEXT NOT NULL,
      status TEXT NOT NULL, updated_at TEXT NOT NULL, error TEXT,
      token TEXT, deadline INTEGER
    );
    CREATE TABLE IF NOT EXISTS wiki_reviews (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, decision INTEGER
    );
    CREATE TABLE IF NOT EXISTS wiki_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const atomic = fn => db.isTransaction ? fn() : transaction(fn);
  const get = key => JSON.parse(db.prepare("SELECT value FROM wiki_settings WHERE key=?").get(key)?.value ?? "null");
  const set = (key, value) => db.prepare("INSERT OR REPLACE INTO wiki_settings VALUES (?,?)").run(key, JSON.stringify(value));
  const settings = () => get("settings") ?? { auto: true, weekly: true };
  const jobs = () => db.prepare("SELECT id,title,status,error,updated_at FROM wiki_jobs ORDER BY updated_at DESC").all();
  function enqueue({ id, title, fingerprint }, force = false) {
    return atomic(() => {
      const old = db.prepare("SELECT * FROM wiki_jobs WHERE id=?").get(id);
      if (old?.status === "running" && old.deadline > Date.now()) return false;
      if (!force && old?.fingerprint === fingerprint) return false;
      db.prepare("INSERT OR REPLACE INTO wiki_jobs VALUES(?,?,?,'queued',?,NULL,NULL,NULL)").run(id, title, fingerprint, iso());
      return true;
    });
  }
  function claim() {
    return atomic(() => {
      const now = Date.now();
      if (db.prepare("SELECT 1 FROM wiki_jobs WHERE status='running' AND deadline>?").get(now)) return;
      const row = db.prepare("SELECT * FROM wiki_jobs WHERE status IN ('queued','running') ORDER BY updated_at,rowid LIMIT 1").get();
      if (!row) return;
      const token = randomUUID();
      db.prepare("UPDATE wiki_jobs SET status='running',updated_at=?,token=?,deadline=? WHERE id=?")
        .run(iso(), token, now + lease, row.id);
      return { ...row, token };
    });
  }
  const current = job => Boolean(db.prepare("SELECT 1 FROM wiki_jobs WHERE id=? AND token=?").get(job.id, job.token));
  function renew(job) {
    return db.prepare("UPDATE wiki_jobs SET deadline=? WHERE id=? AND token=?").run(Date.now() + lease, job.id, job.token).changes;
  }
  function finish(job, status, reason = null) {
    db.prepare("UPDATE wiki_jobs SET status=?,error=?,updated_at=?,deadline=NULL,token=NULL WHERE id=? AND token=?")
      .run(status, reason, iso(), job.id, job.token);
  }
  function skip(id) {
    return db.prepare("UPDATE wiki_jobs SET status='skipped',updated_at=?,error=NULL,deadline=NULL,token=NULL WHERE id=?")
      .run(iso(), id).changes;
  }
  const reviews = () => db.prepare("SELECT payload FROM wiki_reviews WHERE decision IS NULL ORDER BY rowid DESC")
    .all().map(row => JSON.parse(row.payload));
  function propose(review) {
    if (review.kind === "stale") {
      db.prepare("INSERT OR REPLACE INTO wiki_reviews (id,payload) VALUES(?,?)").run(review.id, JSON.stringify(review));
      return;
    }
    db.prepare("INSERT OR IGNORE INTO wiki_reviews (id,payload) VALUES(?,?)").run(review.id, JSON.stringify(review));
  }
  function decide(id, accept) {
    db.prepare("UPDATE wiki_reviews SET decision=? WHERE id=? AND decision IS NULL").run(Number(accept), id);
  }
  function invalidate(ids) {
    db.exec("DELETE FROM wiki_settings WHERE key='report'");
    const changed = db.prepare("UPDATE wiki_jobs SET fingerprint='', status='failed',error='恢复后知识页有变化，请核对并重新整理。',updated_at=? WHERE id=? AND status='done'");
    for (const id of ids) changed.run(iso(), id);
  }
  return { atomic, get, set, settings, jobs, enqueue, claim, current, renew, finish, skip, reviews, propose, decide, invalidate,
    candidates: createWikiIndex(db, atomic) };
}
