import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createWechatOutbox, wechatReceiverDatabasePath } from "./outbox.mjs";
import { maxMediaBytes, validWechatFilename } from "./ilink.mjs";
import { readReceiverHealth } from "./health.mjs";
import { listNotifications } from "./notifications.mjs";
import { deliveryVersion, retryFailedDelivery, wechatTasks } from "./tasks.mjs";

export { wechatReceiverDatabaseName } from "./outbox.mjs";

const seenKey = "conversation_view_seen";
const recentLimit = 80;
const maxAvatarBytes = 2 * 1024 * 1024;
const activityTypes = new Set(["incoming", "agent", "decision", "tool", "handoff", "delivery", "error"]);
// These labels identify previously recorded receipt deliveries. Append future labels to keep their history readable.
const receiptDeliveryLabels = ["微信已确认发送受理回执"];
export const receiptDeliveryLabel = receiptDeliveryLabels.at(-1);

function composedMessages(db) {
  const columns = new Set(db.prepare("PRAGMA table_info(outbox)").all().map(column => column.name));
  if (!columns.has("composed_at")) return [];
  return db.prepare(`SELECT id,body,state,composed_at AS time,
    ${columns.has("attachment_kind") ? "attachment_kind" : "NULL"} AS attachment
    FROM outbox
    WHERE composed_at IS NOT NULL ORDER BY rowid DESC LIMIT ?`).all(recentLimit)
    .map(({ body, attachment, ...row }) => ({ ...row, text: visibleText(body), ...(attachment && { attachment }) }));
}

const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
const jpegSignature = Buffer.from("ffd8ff", "hex");

function visibleText(value, limit = 4000) {
  if (typeof value !== "string") return "";
  return value.replace(/\b(?:Bearer\s+[A-Za-z0-9+/_=.-]{16,}|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[A-Za-z0-9_-]{25,})/gi, "〔凭据〕")
    .replace(/([?&](?:key|token|eo_token|context_token|access_token|auth_key|signature|sign|x-signature|x-amz-signature|x-amz-credential|a_bogus|msToken)=)[^\s&#<>]+/gi, "$1〔已隐藏〕")
    .replace(/(https?:\/\/[^\s/<>]+\/s\/)[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/gu, "$1〔已隐藏〕")
    .replace(/(https?:\/\/suol\.cc\/)[A-Za-z0-9_-]{1,24}(?![A-Za-z0-9_-])/giu, "$1〔已隐藏〕")
    .replace(/(\/session\/open#login=)[A-Za-z0-9_.-]+/gu, "$1〔已隐藏〕")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim().slice(0, limit);
}

export function createWechatActivity(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticket INTEGER NOT NULL, type TEXT NOT NULL,
    label TEXT NOT NULL, detail TEXT NOT NULL, time INTEGER NOT NULL, notify INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS conversation_activity_ticket ON conversation_activity(ticket, id);
  CREATE UNIQUE INDEX IF NOT EXISTS conversation_activity_incoming ON conversation_activity(ticket) WHERE type='incoming';`);
  const append = db.prepare("INSERT OR IGNORE INTO conversation_activity(ticket,type,label,detail,time,notify) VALUES(?,?,?,?,?,?)");
  const prune = db.prepare(`DELETE FROM conversation_activity WHERE ticket < (
    SELECT ticket FROM conversation_activity WHERE type='incoming' ORDER BY ticket DESC LIMIT 1 OFFSET ?
  )`);

  function record(ticket, type, label, detail = "", { notify = false, createdAt } = {}) {
    if (!Number.isSafeInteger(ticket) || ticket < 1 || !activityTypes.has(type)) return;
    const time = type === "incoming" && Number.isSafeInteger(createdAt) && createdAt > 0 && Number.isFinite(new Date(createdAt).getTime())
      ? createdAt : Date.now();
    const saved = append.run(ticket, type, visibleText(label, 120), visibleText(detail, type === "incoming" ? 6000 : 700),
      time, Number(type === "incoming" || (type === "delivery" && notify === true)));
    if (type === "incoming" && saved.changes) prune.run(recentLimit - 1);
  }
  return { record };
}

function empty(available) { return { available, unread: 0, latestTicket: 0, latestNotification: 0, entries: [] }; }

function conversationSnapshot(db, summary) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!tables.has("inbox")) return empty(false);
  const activity = tables.has("conversation_activity");
  const legacy = tables.has("conversation_turns");
  const seen = Number(db.prepare("SELECT value FROM meta WHERE key=?").get(seenKey)?.value) || 0;
  const recentActivities = activity ? "SELECT ticket FROM conversation_activity WHERE type='incoming'" : "SELECT NULL AS ticket WHERE 0";
  const recentTurns = legacy ? "SELECT ticket FROM conversation_turns" : "SELECT NULL AS ticket WHERE 0";
  const visible = `${recentActivities} UNION ${recentTurns}`;
  const latestTicket = db.prepare(`SELECT coalesce(max(ticket),0) AS ticket FROM (${visible})`).get().ticket;
  const latestNotification = activity ? db.prepare("SELECT coalesce(max(id),0) AS id FROM conversation_activity WHERE notify=1").get().id : 0;
  const unread = activity ? db.prepare(`SELECT count(DISTINCT CASE WHEN a.type='incoming' THEN json_extract(i.message_key,'$[0]') END)
    + count(CASE WHEN a.type='delivery' THEN 1 END) AS count FROM conversation_activity a JOIN inbox i ON i.ticket=a.ticket
    WHERE a.notify=1 AND a.id>?`).get(seen).count : 0;
  if (summary) return { available: true, unread, latestTicket, latestNotification, entries: [] };
  const messages = composedMessages(db);
  const outgoing = messages.length ? { outgoing: messages } : {};
  if (!latestTicket) return { available: true, unread, latestTicket, latestNotification, entries: [], ...outgoing };

  const entries = db.prepare(`SELECT i.ticket,i.state,i.result,
      r.body AS receipt, r.state AS receipt_state, p.state AS reply_state,
      ${activity ? "a.detail AS input,a.time AS received_at" : "NULL AS input,NULL AS received_at"},
      ${legacy ? "c.user_text,c.reply AS previous_reply" : "NULL AS user_text,NULL AS previous_reply"}
    FROM (SELECT ticket FROM (${visible}) ORDER BY ticket DESC LIMIT ?) recent
    JOIN inbox i ON i.ticket=recent.ticket
    ${activity ? "LEFT JOIN conversation_activity a ON a.ticket=i.ticket AND a.type='incoming'" : ""}
    ${legacy ? "LEFT JOIN conversation_turns c ON c.ticket=i.ticket" : ""}
    LEFT JOIN outbox r ON r.id='received:' || i.ticket
    LEFT JOIN outbox p ON p.id=coalesce(
      (SELECT id FROM outbox WHERE id='reply:continued:' || i.ticket), 'reply:' || i.ticket)
    ORDER BY i.ticket`).all(recentLimit);
  const byTicket = new Map(entries.map(entry => [entry.ticket, { receiptAt: null, replyAt: null, events: [] }]));
  if (activity && entries.length) {
    const placeholders = entries.map(() => "?").join(",");
    const list = db.prepare(`SELECT ticket,type,label,detail,time,notify FROM conversation_activity
      WHERE type<>'incoming' AND ticket IN (${placeholders}) ORDER BY id`).all(...byTicket.keys());
    for (const { ticket, notify, ...event } of list) {
      const entry = byTicket.get(ticket);
      entry.events.push(event);
      if (event.type !== "delivery" || !Number.isSafeInteger(event.time) || event.time <= 0) continue;
      if (event.label === "微信已确认发送续办结果") entry.replyAt = event.time;
      else if (notify === 1) entry.replyAt ??= event.time;
      else if (receiptDeliveryLabels.includes(event.label)) entry.receiptAt ??= event.time;
    }
  }
  return { available: true, unread, latestTicket, latestNotification, ...outgoing, entries: entries.map(row => {
    const receipt = visibleText(row.receipt);
    const reply = visibleText(row.result ?? row.previous_reply);
    return { ticket: row.ticket, text: visibleText(row.input ?? row.user_text, 6000), receivedAt: row.received_at,
      reply: reply === receipt ? "" : reply, receipt, state: row.state,
      receiptState: row.receipt_state, replyState: row.reply_state, ...byTicket.get(row.ticket) };
  }) };
}

export function createWechatConversationViewer(dataDirectory) {
  const directory = dataDirectory && join(dataDirectory, "wechat");
  const avatarPath = directory && join(directory, "avatar.png");

  async function hasAvatar() {
    if (!avatarPath) return false;
    const info = await stat(avatarPath).catch(() => null);
    return Boolean(info?.isFile() && info.size > 8 && info.size <= maxAvatarBytes);
  }

  async function appearance() {
    const [settings, avatar] = await Promise.all([
      readFile(join(directory, "appearance.json"), "utf8").then(JSON.parse).catch(() => null),
      hasAvatar()
    ]);
    return { ownerName: visibleText(settings?.ownerName, 32), avatarCredit: visibleText(settings?.avatarCredit, 160), hasAvatar: avatar };
  }

  async function withAccount(write, operation, prepare) {
    if (!directory) return empty(false);
    let account;
    try { account = JSON.parse(await readFile(join(directory, "account.json"), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return empty(false);
      throw Object.assign(new Error("微信绑定记录暂时无法读取。"), { statusCode: 503 });
    }
    if (![account?.bot, account?.owner].every(id => typeof id === "string" && id.trim())) return empty(false);
    const path = wechatReceiverDatabasePath(directory, account);
    const info = await stat(path).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info?.isFile()) return empty(false);
    const db = new DatabaseSync(path, { readOnly: !write });
    try {
      db.exec("PRAGMA busy_timeout=2000");
      const prepared = prepare?.(db);
      db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const result = operation(db, prepared, account);
        db.exec("COMMIT");
        return result;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    } finally { db.close(); }
  }

  async function enqueueMessage(id, body, attachment) {
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) {
      throw Object.assign(new Error("无法识别要发送的消息编号。"), { statusCode: 400 });
    }
    const key = "manual:" + id;
    const result = await withAccount(true, (db, outbox) => {
      const existing = db.prepare("SELECT body,attachment_kind,attachment_digest FROM outbox WHERE id=?").get(key);
      if (existing) {
        if (existing.body !== body || existing.attachment_kind !== (attachment?.kind ?? null) ||
            existing.attachment_digest !== (attachment?.digest ?? null)) {
          throw Object.assign(new Error("此消息编号已使用。"), { statusCode: 409 });
        }
      } else {
        const context = db.prepare("SELECT value FROM meta WHERE key='context'").get();
        if (!context?.value) return null;
        if (attachment) outbox.enqueueAttachment(key, body, Date.now(), attachment);
        else outbox.enqueue(key, body, null, null, null, Date.now());
      }
      return { id: key, status: "queued" };
    }, createWechatOutbox);
    if (!result?.id) {
      throw Object.assign(new Error("请先从微信给已绑定的助手发一条消息，再回来发送。"), { statusCode: 409 });
    }
    return result;
  }

  return {
    health: async () => {
      const snapshot = await withAccount(false, db => ({ available: true, health: readReceiverHealth(db) }));
      return { available: snapshot.available, health: snapshot.health ?? null };
    },
    tasks: async () => {
      const snapshot = await withAccount(false, (db, _, account) => wechatTasks(db, account, visibleText));
      return { available: snapshot.available, items: snapshot.items ?? [] };
    },
    notifications: async options => {
      const snapshot = await withAccount(false, (db, _, account) => {
        const result = listNotifications(db, options);
        for (const item of result.items) item.version = deliveryVersion(account, item.id, item.events.at(-1)?.seq);
        return result;
      });
      return { available: snapshot.available, items: snapshot.items ?? [], next: snapshot.next ?? null };
    },
    retry: async request => {
      const retried = await withAccount(true, (db, _, account) => retryFailedDelivery(db, account, request));
      if (retried !== true) throw Object.assign(new Error("消息已变化或无法继续，请刷新后核对。"), { statusCode: 409 });
      return { status: "queued" };
    },
    read: async ({ summary = false } = {}) => {
      const snapshot = await withAccount(false, db => conversationSnapshot(db, summary));
      return summary || !snapshot.available ? snapshot : { ...snapshot, appearance: await appearance() };
    },
    avatar: async () => {
      if (!await hasAvatar()) return null;
      const bytes = await readFile(avatarPath).catch(() => null);
      return bytes && bytes.length <= maxAvatarBytes && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? bytes : null;
    },
    send: ({ id, text } = {}) => {
      const body = typeof text === "string" ? text.trim() : "";
      if (!body || body.length > 2000) {
        throw Object.assign(new Error("请输入 1 至 2000 个字符的消息。"), { statusCode: 400 });
      }
      return enqueueMessage(id, body);
    },
    sendAttachment: ({ id, filename, source, bytes }) => {
      if (!validWechatFilename(filename) || !["album", "file", "voice"].includes(source) ||
          !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxMediaBytes) {
        throw Object.assign(new Error("请选择文件名有效、大小在 1 字节至 100 MiB 之间的附件。"), { statusCode: 400 });
      }
      const photo = source === "album" && (pngSignature.equals(bytes.subarray(0, pngSignature.length)) ||
        jpegSignature.equals(bytes.subarray(0, jpegSignature.length)));
      const kind = photo ? "image" : source === "voice" ? "voice" : "file";
      return enqueueMessage(id, filename, { kind, bytes, digest: createHash("sha256").update(bytes).digest("hex") });
    },
    markSeen: through => {
      if (!Number.isSafeInteger(through) || through < 0) throw Object.assign(new Error("无法识别消息编号。"), { statusCode: 400 });
      return withAccount(true, db => {
        const current = conversationSnapshot(db, true);
        if (!current.available || !through || through > current.latestNotification) return current;
        db.prepare(`INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key)
          DO UPDATE SET value=excluded.value WHERE cast(meta.value AS INTEGER) < cast(excluded.value AS INTEGER)`).run(seenKey, String(through));
        return conversationSnapshot(db, true);
      });
    }
  };
}
