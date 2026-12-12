import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

function invalid(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

const categories = ["偏好", "目标", "经验", "其他"];
const personal = /(?:\bBearer\s+\S+|\b(?:gh[pousr]_|github_pat_|sk-)\S{12,}|工作台登录|登录码|备用码|\/session\/open|一次性验证码)/iu;
const limit = 30;

export function createAgentMemory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_memory (
    id TEXT PRIMARY KEY, text TEXT NOT NULL UNIQUE, category TEXT NOT NULL, shared INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wechat_imports (
      digest TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE);`);
  const list = () => db.prepare("SELECT * FROM agent_memory ORDER BY created DESC, rowid DESC").all();
  function save({ text, category = "偏好" }) {
    if (typeof text !== "string" || !text.trim() || text.length > 500 || !categories.includes(category) || personal.test(text)) {
      invalid("请填写不含登录信息的记忆，每条最多 500 字。");
    }
    if (list().some(row => row.text === text.trim())) return;
    if (list().length >= limit) invalid("已保存 30 条记忆，请先移除不再需要的内容。");
    db.prepare("INSERT INTO agent_memory (id,text,category,created) VALUES(?,?,?,?)")
      .run(randomUUID(), text.trim(), category, Date.now());
  }
  function manage(action, value) {
    if (action === "memorySave" && value) return save(value);
    if (typeof value?.id !== "string") invalid("请选择一条记忆。");
    if (action === "memoryDelete") db.prepare("DELETE FROM agent_memory WHERE id=?").run(value.id);
    else if (action === "memoryShare" && typeof value.shared === "boolean") {
      db.prepare("UPDATE agent_memory SET shared=? WHERE id=?").run(Number(value.shared), value.id);
    } else invalid("无法修改记忆。");
  }
  // Only import the selected, redacted exchange. Never fetch attachments, send a reply, or advance the seen cursor.
  function importWechat(entry) {
    const { ticket, text, reply } = entry ?? {};
    if (!Number.isSafeInteger(ticket) || ticket < 1 || !text?.trim() || !reply?.trim() || personal.test(text + "\n" + reply)) {
      invalid("请选择一组不含登录信息的完整微信问答。");
    }
    const digest = createHash("sha256").update(JSON.stringify([ticket, text, reply])).digest("hex");
    const existing = db.prepare("SELECT chat FROM wechat_imports WHERE digest=?").get(digest);
    if (existing) return existing.chat;
    const id = randomUUID();
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const title = "微信 · " + Array.from(text.replace(/\s+/gu, " ")).slice(0, 30).join("");
      db.prepare("INSERT INTO chats(id,title,updated) VALUES(?,?,?)").run(id, title, now);
      db.prepare("INSERT INTO turns(id,chat,created,question,state,answer) VALUES(?,?,?,?,'done',?)")
        .run(randomUUID(), id, now, JSON.stringify({ text, context: [], wechat: ticket }), reply);
      db.prepare("INSERT INTO wechat_imports(digest,chat) VALUES(?,?)").run(digest, id);
      db.exec("COMMIT");
      return id;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  return { list, manage, save, importWechat };
}

export function sharedAgentMemories(dataDirectory) {
  let db;
  try {
    db = new DatabaseSync(join(dataDirectory, "agent.sqlite"), { readOnly: true });
    return db.prepare("SELECT category,text FROM agent_memory WHERE shared=1 ORDER BY created DESC LIMIT ?").all(limit);
  } catch {
    // Older workspaces and hosts that only run WeChat have no Agent database.
    return [];
  } finally { db?.close(); }
}
