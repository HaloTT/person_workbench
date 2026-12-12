import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pluginNoticeKey, wechatReceiverDatabasePath } from "./outbox.mjs";

// Keep the evidence in the same transaction as the queue transition. No copies of
// notification content, binding tokens, or plugin error messages enter the journal.
export function createDeliveryJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_events (
    seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL, stage TEXT NOT NULL,
    step TEXT, time INTEGER NOT NULL, api_code INTEGER
  );
  CREATE INDEX IF NOT EXISTS delivery_event_message ON delivery_events(message_id,seq);`);
  const append = db.prepare("INSERT INTO delivery_events(message_id,stage,step,time,api_code) VALUES(?,?,?,?,?)");
  return (id, stage, step = null, error) => {
    append.run(id, stage, step, Date.now(), Number.isSafeInteger(error?.apiCode) ? error.apiCode : null);
  };
}

export function hasDeliveryJournal(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='delivery_events'").get());
}

const blockedGroup = `EXISTS (
  SELECT 1 FROM meta WHERE key='image-cards:' || o.image_card_group
    AND value=coalesce((SELECT value FROM meta WHERE key='context_ticket'),'')
)`;
const deliveryQuery = `SELECT o.rowid AS cursor,o.id,o.state,o.queued_at AS queuedAt,o.triggered_at AS triggeredAt,
  o.expires_at AS expiresAt,o.image_resume_until AS resumeUntil,o.attempts,
  o.attachment_kind AS attachmentKind,o.attachment IS NOT NULL AS hasAttachment,
  o.image_card_group IS NOT NULL AS isCard,o.image IS NOT NULL AS hasImage,o.note_id IS NOT NULL AS isNote,
  o.body<>'' AS hasText,${blockedGroup} AS blocked,
  EXISTS (SELECT 1 FROM meta WHERE key='context' AND value<>'') AS hasContext
  FROM outbox o`;
const awaitingAction = `(o.state IN ('undelivered','waiting_plugin_image','waiting_plugin_text')
  OR (o.state='pending_image' AND ${blockedGroup}))`;

function deliveryStatus(row, now) {
  if (row.state === "sent") return "sent";
  if (row.state === "expired" || (row.expiresAt !== null && row.expiresAt <= now)) return "expired";
  if (row.blocked || ["undelivered", "waiting_plugin_image", "waiting_plugin_text"].includes(row.state) ||
      (row.resumeUntil !== null && row.resumeUntil < now)) return "paused";
  if (["pending", "pending_image"].includes(row.state)) return "queued";
  return "unknown";
}

function readDelivery(row, journal, now) {
  const status = deliveryStatus(row, now);
  const events = journal.all(row.id);
  const last = events.at(-1);
  const sentAt = status === "sent" && last?.stage === "confirmed" ? last.time : null;
  const automatic = row.state !== "undelivered";
  const pending = row.isCard ? "图卡" : row.state.endsWith("_image") ? "图片" : row.attachmentKind ? "附件" : row.isNote ? "笔记" : "正文";
  let reason = "";
  let retry = false;
  if (status === "paused") {
    if (row.id.startsWith("workspace-code:")) reason = "请在本人微信重新发送「工作台登录」。";
    else if (row.attachmentKind && !row.hasAttachment) reason = "附件已清理，请重新选择并发送。";
    else if (row.state.startsWith("waiting_plugin_") && !row.resumeUntil) reason = "旧记录的补发期限未知，无法安全补发。";
    else if (row.resumeUntil !== null && row.resumeUntil < now) reason = "图文补发期限已过，已停止重试。";
    else if (automatic) reason = pending + "暂停发送。请从本人微信发一条新消息，自动续发有效步骤。";
    else if (row.hasImage || last?.stage !== "paused" || !row.hasText) reason = "旧记录的失败步骤未知，无法安全补发。";
    else if (!row.hasContext) reason = "请先从本人微信发一条新消息，再重试。";
    else { reason = pending + "未获微信确认，可沿用原编号重试。"; retry = true; }
  } else if (status === "queued") {
    reason = !row.hasContext ? "等待本人微信发来新消息以建立会话。" :
      row.attempts ? pending + "未获确认，等待自动重试。" : "等待发送" + pending + "。";
  }
  return { id: row.id, cursor: row.cursor, status, triggeredAt: row.triggeredAt, queuedAt: row.queuedAt,
    sentAt, expiresAt: row.expiresAt, resumeUntil: row.resumeUntil, events, reason, retry };
}

function deliveries(db, rows, history = false) {
  const journal = db.prepare(`SELECT seq,stage,step,time,api_code AS code FROM delivery_events WHERE message_id=?
    ORDER BY seq ${history ? "ASC" : "DESC LIMIT 1"}`);
  const now = Date.now();
  return rows.map(row => readDelivery(row, journal, now));
}

export function listNotifications(db, { before = null, query = "" } = {}) {
  if (!hasDeliveryJournal(db)) return { available: false, items: [], next: null };
  const rows = db.prepare(`${deliveryQuery} WHERE o.id GLOB 'plugin:*' AND o.rowid < ?
    AND instr(o.id,?)>0 ORDER BY o.rowid DESC LIMIT 31`).all(before ?? Number.MAX_SAFE_INTEGER, query);
  const items = deliveries(db, rows.slice(0, 30), true);
  return { available: true, items, next: rows.length > items.length ? items.at(-1).cursor : null };
}

export function failedDeliveries(db) {
  const rows = db.prepare(`${deliveryQuery} WHERE o.state IN ('undelivered','waiting_plugin_image','waiting_plugin_text','pending_image')
    AND ${awaitingAction} ORDER BY o.rowid DESC`).all();
  return deliveries(db, rows).filter(item => item.status === "paused");
}

export function retryDelivery(db, id, version) {
  const row = db.prepare(`${deliveryQuery} WHERE o.id=?`).get(id);
  if (!row) return false;
  const [item] = deliveries(db, [row]);
  if (!item.retry || item.events.at(-1).seq !== version) return false;
  const update = db.prepare(`UPDATE outbox SET state='pending', attempts=0, next_try=0
    WHERE id=? AND state='undelivered' AND (expires_at IS NULL OR expires_at>?)`).run(id, Date.now());
  if (!update.changes) return false;
  db.prepare("INSERT INTO delivery_events(message_id,stage,time) VALUES(?,'resumed',?)").run(id, Date.now());
  return true;
}

// An opaque, per-plugin identity for a pending notice. Credential rotation is
// unrelated to delivery scope, but another owner or bot must not inherit it.
export function notificationScope(pluginId, account) {
  if (![pluginId, account?.bot, account?.owner].every(value => typeof value === "string" && value.trim())) return;
  return createHash("sha256").update(JSON.stringify([pluginId, account.bot, account.owner])).digest("hex");
}

function binding(dataDirectory) {
  return JSON.parse(readFileSync(join(dataDirectory, "wechat", "account.json"), "utf8"));
}

export function currentNotificationScope(dataDirectory, pluginId) {
  try { return notificationScope(pluginId, binding(dataDirectory)); }
  catch { return undefined; }
}

// Only expose the instance-local event status. Re-read the active binding so a
// rebind does not turn an old account's delivery into today's confirmation.
export function pluginNotificationStatus(dataDirectory, pluginId, id) {
  const unknown = { status: "unknown", queuedAt: null, sentAt: null };
  if (!dataDirectory || typeof id !== "string" || !id.trim()) return unknown;
  let db;
  try {
    const directory = join(dataDirectory, "wechat");
    const account = binding(dataDirectory);
    if (![account.bot, account.owner].every(value => typeof value === "string" && value.trim())) return unknown;
    db = new DatabaseSync(wechatReceiverDatabasePath(directory, account), { readOnly: true });
    if (!hasDeliveryJournal(db)) return unknown;
    db.exec("BEGIN");
    const row = db.prepare(`${deliveryQuery} WHERE o.id=?`).get(pluginNoticeKey(pluginId, id));
    if (!row) return unknown;
    const [{ status, queuedAt, sentAt }] = deliveries(db, [row]);
    return { status, queuedAt, sentAt };
  } catch { return unknown; }
  finally { db?.close(); }
}
