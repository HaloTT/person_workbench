import { createHash } from "node:crypto";
import { join } from "node:path";

export function wechatReceiverDatabasePath(directory, { bot, owner }) {
  const key = createHash("sha256").update(JSON.stringify([bot, owner])).digest("hex");
  return join(directory, `receiver-${key}.sqlite`);
}

export function pluginNoticeKey(pluginId, id) {
  return "plugin:" + JSON.stringify([pluginId, id]);
}

export function createWechatOutbox(db) {
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS outbox(
      id TEXT PRIMARY KEY, body TEXT NOT NULL, note_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0
    );`);
  const insert = db.prepare("INSERT OR IGNORE INTO outbox(id,body,note_id) VALUES(?,?,?)");

  function enqueue(id, body, noteId = null) {
    return Boolean(insert.run(id, body, noteId).changes);
  }

  function notify(pluginId, notice) {
    const { id, text } = notice ?? {};
    if (typeof pluginId !== "string" || !pluginId.trim() ||
        typeof id !== "string" || !id.trim() || typeof text !== "string" || !text.trim()) {
      throw new Error("插件提醒需要插件标识、事件 ID 和正文。");
    }
    return { id, status: enqueue(pluginNoticeKey(pluginId, id), text) ? "queued" : "duplicate" };
  }

  return { enqueue, notify };
}
