import { join } from "node:path";
import { wechatReceiverDatabaseName } from "./activity.mjs";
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
      image_resume_until INTEGER
    );`);
  const columns = () => new Set(db.prepare("PRAGMA table_info(outbox)").all().map(column => column.name));
  const existing = columns();
  if (!existing.has("result_ticket") || !existing.has("image") || !existing.has("image_resume_until")) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const locked = columns();
      if (!locked.has("result_ticket")) db.exec("ALTER TABLE outbox ADD COLUMN result_ticket INTEGER");
      if (!locked.has("image")) db.exec("ALTER TABLE outbox ADD COLUMN image BLOB");
      if (!locked.has("image_resume_until")) db.exec("ALTER TABLE outbox ADD COLUMN image_resume_until INTEGER");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const insert = db.prepare("INSERT OR IGNORE INTO outbox(id,body,note_id,result_ticket,image) VALUES(?,?,?,?,?)");

  function enqueue(id, body, noteId = null, resultTicket = null, image = null) {
    return Boolean(insert.run(id, body, noteId, resultTicket, image).changes);
  }

  function notify(pluginId, notice) {
    const { id, text } = notice ?? {};
    if (typeof pluginId !== "string" || !pluginId.trim() ||
        typeof id !== "string" || !id.trim() || typeof text !== "string" || !text.trim()) {
      throw new Error("插件提醒需要插件标识、事件 ID 和正文。");
    }
    const bytes = noticeImageBytes(notice.image);
    return { id, status: enqueue(pluginNoticeKey(pluginId, id), text, null, null, bytes) ? "queued" : "duplicate" };
  }

  return { enqueue, notify };
}
