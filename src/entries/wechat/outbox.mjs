import { createHash } from "node:crypto";
import { join } from "node:path";
import { maxMediaBytes } from "./ilink.mjs";

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function noticeImageBytes(image) {
  if (image === undefined) return null;
  const bytes = image?.bytes;
  if (image?.mimeType !== "image/png" || !(bytes instanceof Uint8Array) || bytes.byteLength > maxMediaBytes ||
      !pngSignature.equals(bytes.subarray(0, pngSignature.length))) {
    throw new Error("插件提醒图片需要 PNG 字节内容，最大 100 MiB。");
  }
  return bytes;
}

export function wechatReceiverDatabaseName({ bot, owner }) {
  const key = createHash("sha256").update(JSON.stringify([bot, owner])).digest("hex");
  return `receiver-${key}.sqlite`;
}

export function wechatReceiverDatabasePath(directory, account) {
  return join(directory, wechatReceiverDatabaseName(account));
}

export function pluginNoticeKey(pluginId, id) {
  return "plugin:" + JSON.stringify([pluginId, id]);
}

export function createWechatOutbox(db) {
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS outbox(
      id TEXT PRIMARY KEY, body TEXT NOT NULL, note_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0, result_ticket INTEGER, image BLOB,
      image_resume_until INTEGER, result_text TEXT, composed_at INTEGER,
      attachment BLOB, attachment_kind TEXT, attachment_digest TEXT, expires_at INTEGER
    );`);
  const columns = () => new Set(db.prepare("PRAGMA table_info(outbox)").all().map(column => column.name));
  const migrations = { result_ticket: "INTEGER", image: "BLOB", image_resume_until: "INTEGER", result_text: "TEXT",
    composed_at: "INTEGER", attachment: "BLOB", attachment_kind: "TEXT", attachment_digest: "TEXT", expires_at: "INTEGER" };
  const existing = columns();
  if (Object.keys(migrations).some(column => !existing.has(column))) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const locked = columns();
      for (const [column, type] of Object.entries(migrations)) {
        if (!locked.has(column)) db.exec(`ALTER TABLE outbox ADD COLUMN ${column} ${type}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS outbox_expiring ON outbox(expires_at)
    WHERE expires_at IS NOT NULL AND state IN ('pending','pending_image','waiting_plugin_text','waiting_plugin_image','undelivered')`);
  const insert = db.prepare("INSERT OR IGNORE INTO outbox(id,body,note_id,result_ticket,image,composed_at,expires_at) VALUES(?,?,?,?,?,?,?)");
  const insertAttachment = db.prepare(`INSERT INTO outbox(id,body,composed_at,attachment,attachment_kind,attachment_digest)
    VALUES(?,?,?,?,?,?)`);
  const saveResultText = db.prepare("UPDATE outbox SET result_text=COALESCE(result_text,?) WHERE id=? RETURNING result_text");

  function enqueue(id, body, noteId = null, resultTicket = null, image = null, composedAt = null, expiresAt = null) {
    return Boolean(insert.run(id, body, noteId, resultTicket, image, composedAt, expiresAt).changes);
  }

  function notify(pluginId, notice) {
    const { id, text, expiresAt } = notice ?? {};
    if (typeof pluginId !== "string" || !pluginId.trim() ||
        typeof id !== "string" || !id.trim() || typeof text !== "string" || !text.trim()) {
      throw new Error("插件提醒需要插件标识、事件 ID 和正文。");
    }
    const bytes = noticeImageBytes(notice.image);
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)) {
      throw new Error("插件提醒到期时间需要有效的 Unix 毫秒时间戳。");
    }
    return { id, status: enqueue(pluginNoticeKey(pluginId, id), text, null, null, bytes, null, expiresAt) ? "queued" : "duplicate" };
  }

  function rememberResultText(id, text) { return saveResultText.get(text, id).result_text; }

  function enqueueAttachment(id, filename, time, { bytes, kind, digest }) {
    insertAttachment.run(id, filename, time, bytes, kind, digest);
  }

  return { enqueue, enqueueAttachment, notify, rememberResultText };
}
