import { join } from "node:path";
import { wechatReceiverDatabaseName } from "./activity.mjs";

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
      attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0, result_ticket INTEGER
    );`);
  const hasResultTicket = () => db.prepare("PRAGMA table_info(outbox)").all().some(column => column.name === "result_ticket");
  if (!hasResultTicket()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasResultTicket()) db.exec("ALTER TABLE outbox ADD COLUMN result_ticket INTEGER");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const insert = db.prepare("INSERT OR IGNORE INTO outbox(id,body,note_id,result_ticket) VALUES(?,?,?,?)");

  function enqueue(id, body, noteId = null, resultTicket = null) {
    return Boolean(insert.run(id, body, noteId, resultTicket).changes);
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
