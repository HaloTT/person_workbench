import { randomUUID } from "node:crypto";

const leaseMs = 60_000;
export const dayMs = 86_400_000;
export const defaultRetentionDays = 7;
export const isUploadId = id => typeof id === "string" && /^[a-f0-9]{64}$/u.test(id);
export const validRetentionDays = days => Number.isInteger(days) && days > 0 && Number.isSafeInteger(days * dayMs);

export function createUploadMediaStore(db, transaction) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS upload_media (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','ready','failed')),
      lease_token TEXT, lease_until INTEGER,
      approved_at INTEGER, original_deleted_at INTEGER,
      size_bytes INTEGER, mode TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS video_storage_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      retention_days INTEGER NOT NULL CHECK (retention_days > 0)
    );
  `);
  const insert = db.prepare("INSERT OR IGNORE INTO upload_media(id) VALUES(?)");
  const read = db.prepare("SELECT * FROM upload_media WHERE id=?");
  const readDays = db.prepare("SELECT retention_days FROM video_storage_settings WHERE id=1");
  const writeDays = db.prepare(`INSERT INTO video_storage_settings VALUES(1,?)
    ON CONFLICT(id) DO UPDATE SET retention_days=excluded.retention_days`);
  const pending = db.prepare(`SELECT id FROM upload_media
    WHERE state='pending' OR (state='processing' AND lease_until<=?) ORDER BY rowid LIMIT 1`);
  const claim = db.prepare(`UPDATE upload_media SET state='processing',lease_token=?,lease_until=?
    WHERE id=? AND (state='pending' OR (state='processing' AND lease_until<=?))`);
  const renew = db.prepare(`UPDATE upload_media SET lease_until=? WHERE id=? AND lease_token=?
    AND state='processing' AND lease_until>?`);
  const failed = db.prepare(`UPDATE upload_media SET state='failed',error=?,lease_token=NULL,lease_until=NULL
    WHERE id=? AND lease_token=? AND state='processing'`);
  const complete = db.prepare(`UPDATE upload_media SET state='ready',approved_at=?,size_bytes=?,mode=?,error=NULL,
    lease_token=NULL,lease_until=NULL WHERE id=?`);
  const requeued = db.prepare("UPDATE upload_media SET state='pending',error=NULL WHERE id=? AND state='failed'");
  const canceled = db.prepare("DELETE FROM upload_media WHERE id=? AND state<>'ready'");
  const originals = db.prepare(`SELECT id FROM upload_media WHERE state='ready'
    AND approved_at<=? AND original_deleted_at IS NULL`);
  const deleted = db.prepare("UPDATE upload_media SET original_deleted_at=? WHERE id=? AND state='ready'");
  const resetOriginal = db.prepare("UPDATE upload_media SET original_deleted_at=NULL WHERE id=? AND original_deleted_at IS NOT NULL");

  return {
    register(id, received = false) {
      if (!isUploadId(id)) throw new Error("录播来源标识无效。");
      transaction(() => {
        insert.run(id);
        if (received) resetOriginal.run(id);
      });
    },
    get: id => read.get(id),
    next: now => pending.get(now)?.id,
    claim(id, now) {
      const token = randomUUID();
      return claim.run(token, now + leaseMs, id, now).changes ? token : null;
    },
    renew: (id, token, now) => Boolean(renew.run(now + leaseMs, id, token, now).changes),
    finish(id, token, now, { size, mode }, publish) {
      return transaction(() => {
        const current = read.get(id);
        if (current?.state !== "processing" || current.lease_token !== token || current.lease_until <= now) return false;
        publish();
        complete.run(now, size, mode, id);
        return true;
      });
    },
    fail: (id, token, error) => failed.run(error, id, token),
    retry: id => requeued.run(id),
    cancel: id => canceled.run(id),
    originalsDue: now => originals.all(now),
    originalDeleted: (id, now) => deleted.run(now, id),
    settings: () => ({ retention_days: readDays.get()?.retention_days ?? defaultRetentionDays }),
    saveSettings(days) {
      if (!validRetentionDays(days)) throw new RangeError("原片保留时间须为有效的正整数天数。");
      writeDays.run(days);
      return { retention_days: days };
    }
  };
}
