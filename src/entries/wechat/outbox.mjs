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
      attachment BLOB, attachment_kind TEXT, attachment_digest TEXT, expires_at INTEGER, image_first INTEGER NOT NULL DEFAULT 0,
      image_card_group TEXT, image_card TEXT, image_card_batch TEXT, queued_at INTEGER, triggered_at INTEGER
    );`);
  const columns = () => new Set(db.prepare("PRAGMA table_info(outbox)").all().map(column => column.name));
  const migrations = { result_ticket: "INTEGER", image: "BLOB", image_resume_until: "INTEGER", result_text: "TEXT",
    composed_at: "INTEGER", attachment: "BLOB", attachment_kind: "TEXT", attachment_digest: "TEXT", expires_at: "INTEGER",
    image_first: "INTEGER NOT NULL DEFAULT 0", image_card_group: "TEXT", image_card: "TEXT", image_card_batch: "TEXT",
    queued_at: "INTEGER", triggered_at: "INTEGER" };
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
    WHERE expires_at IS NOT NULL AND state IN ('pending','pending_image','waiting_plugin_text','waiting_plugin_image','undelivered');
    CREATE INDEX IF NOT EXISTS outbox_actions ON outbox(state)
    WHERE state IN ('undelivered','waiting_plugin_image','waiting_plugin_text','pending_image')`);
  const insert = db.prepare(`INSERT OR IGNORE INTO outbox(id,body,note_id,result_ticket,image,composed_at,expires_at,image_first,state,
      image_card_group,image_card,queued_at,triggered_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insertAttachment = db.prepare(`INSERT INTO outbox(id,body,composed_at,attachment,attachment_kind,attachment_digest,queued_at)
    VALUES(?,?,?,?,?,?,?)`);
  const saveResultText = db.prepare("UPDATE outbox SET result_text=COALESCE(result_text,?) WHERE id=? RETURNING result_text");

  function enqueue(id, body, noteId = null, resultTicket = null, image = null, composedAt = null, expiresAt = null, imageFirst = false,
    cardGroup = null, card = null, triggeredAt = null) {
    const state = imageFirst || card ? "pending_image" : "pending";
    return Boolean(insert.run(id, body, noteId, resultTicket, image, composedAt, expiresAt, Number(imageFirst), state,
      cardGroup, card, Date.now(), triggeredAt).changes);
  }

  function notify(pluginId, notice) {
    const { id, text, expiresAt, imageFirst = false, imageCard } = notice ?? {};
    if (typeof pluginId !== "string" || !pluginId.trim() ||
        typeof id !== "string" || !id.trim() || typeof text !== "string" || !text.trim()) {
      throw new Error("插件提醒需要插件标识、事件 ID 和正文。");
    }
    const bytes = noticeImageBytes(notice.image);
    if (typeof imageFirst !== "boolean" || (imageFirst && !bytes)) {
      throw new Error("先发图的提醒需要提供 PNG 图片。");
    }
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)) {
      throw new Error("插件提醒到期时间需要有效的 Unix 毫秒时间戳。");
    }
    let cardGroup = null;
    let card = null;
    if (imageCard !== undefined) {
      const { group, title, detail, triggeredAt } = imageCard ?? {};
      if (!bytes || !expiresAt || typeof group !== "string" || !group.trim() || group.length > 80 ||
          typeof title !== "string" || !title.trim() || title.length > 120 ||
          typeof detail !== "string" || !detail.trim() || detail.length > 600 ||
          !Number.isSafeInteger(triggeredAt) || triggeredAt <= 0 || triggeredAt >= expiresAt) {
        throw new Error("合发图片提醒需要 PNG、分组、标题、摘要和早于提醒到期时间的触发时间。");
      }
      cardGroup = JSON.stringify([pluginId, group]);
      card = JSON.stringify({ title, detail, triggeredAt });
    }
    const triggeredAt = imageCard?.triggeredAt ?? notice.triggeredAt;
    if (triggeredAt !== undefined && (!Number.isSafeInteger(triggeredAt) || triggeredAt <= 0 || triggeredAt >= expiresAt)) {
      throw new Error("插件提醒触发时间需要有效的 Unix 毫秒时间戳，且早于到期时间。");
    }
    const queued = enqueue(pluginNoticeKey(pluginId, id), text, null, null, bytes, null, expiresAt, imageFirst,
      cardGroup, card, triggeredAt);
    return { id, status: queued ? "queued" : "duplicate" };
  }

  function rememberResultText(id, text) { return saveResultText.get(text, id).result_text; }

  function enqueueAttachment(id, filename, time, { bytes, kind, digest }) {
    insertAttachment.run(id, filename, time, bytes, kind, digest, Date.now());
  }

  function enqueueAgentAttachments(ticket, images, files) {
    if (!Array.isArray(images) || !Array.isArray(files) || images.length + files.length > 5) {
      throw new Error("助手一次最多回复五个附件。");
    }
    const time = Date.now();
    const parts = [...images.map(item => ({item,kind:"image"})), ...files.map(item => ({item,kind:"file"}))];
    for (const [index,{ item, kind }] of parts.entries()) {
      const filename = item?.filename;
      if (typeof filename !== "string" || !/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,110}\.[a-z0-9]{1,12}$/iu.test(filename) ||
          (kind === "image" && !/\.png$/iu.test(filename))) {
        throw new Error("助手附件需要有效的文件名。");
      }
      const bytes = kind === "image" ? noticeImageBytes(item) : item.bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxMediaBytes) {
        throw new Error("助手附件需要提供有效的文件内容，最大 100 MiB。");
      }
      enqueueAttachment(`plugin-reply:${index + 1}:${ticket}`,filename,time,{
        bytes, kind, digest:createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }

  return { enqueue, enqueueAttachment, enqueueAgentAttachments, notify, rememberResultText };
}
