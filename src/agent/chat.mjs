import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { doubaoSettings } from "../video-notes/doubao-generation.mjs";
import { answerAgent, AgentAnswerError } from "./answer.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function readQuestion({ text, context = [], tools = {}, useFallback = false }) {
  if (typeof text !== "string" || !text.trim() || text.length > 12000) reject("请输入 1 至 12000 字。");
  const { workspace = true, web = false } = tools ?? {};
  if (!tools || typeof tools !== "object" || Array.isArray(tools) ||
      ![workspace, web, useFallback].every(value => typeof value === "boolean")) reject("请核对工具权限。");
  if (useFallback && !doubaoSettings()) reject("尚未配置豆包备用模型。");
  if (!Array.isArray(context) || context.length > 5 || (!workspace && context.length)) reject("请开启工作台查询，最多附加 5 项资料。");
  const refs = context.map(item => {
    if (!["task", "goal"].includes(item?.type) || typeof item.id !== "string" || !uuid.test(item.id) ||
        typeof item.title !== "string" || !item.title.trim()) reject("请选择有效的任务或目标。");
    return { type: item.type, id: item.id, title: item.title.slice(0, 160) };
  });
  return { text: text.trim(), context: refs, tools: { workspace, web }, useFallback };
}

// Both HTTP listeners share the database and the same in-flight requests.
export function openAgentChat({ dataDirectory, workbench, answer = answerAgent }) {
  const db = new DatabaseSync(join(dataDirectory, "agent.sqlite"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, updated INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL,
      progress TEXT NOT NULL DEFAULT '[]', answer TEXT, sources TEXT, error TEXT
    );
    CREATE INDEX IF NOT EXISTS by_chat ON turns(chat);
  `);
  const running = new Map();

  function snapshot(id, query) {
    const term = query?.trim().slice(0, 120) ?? "";
    const chats = db.prepare(`SELECT * FROM chats c WHERE ?='' OR instr(lower(title),lower(?)) OR EXISTS (
        SELECT 1 FROM turns WHERE chat=c.id AND
          (instr(lower(json_extract(question,'$.text')),lower(?)) OR instr(lower(answer),lower(?))))
      ORDER BY pinned DESC, updated DESC, rowid DESC`).all(term, term, term, term);
    for (const item of chats) item.busy = Number(running.has(item.id));
    const chat = id && db.prepare("SELECT * FROM chats WHERE id=?").get(id);
    if (id && !chat) reject("这段对话已删除。", 404);
    if (chat) {
      // A stale in-progress row has no owner after restart. Opening a second listener
      // must never overwrite a turn in the live process.
      const job = running.get(id);
      chat.turns = db.prepare("SELECT * FROM turns WHERE chat=? ORDER BY rowid").all(id).map(row => {
        const interrupted = row.state === "running" && job?.id !== row.id;
        return { id: row.id, created: row.created, ...JSON.parse(row.question),
          state: interrupted ? "failed" : row.state,
          progress: job?.id === row.id ? [...job.progress] : JSON.parse(row.progress),
          answer: row.answer, sources: JSON.parse(row.sources) ?? [],
          error: interrupted ? "服务重启，本轮回答已中断。" : row.error };
      });
    }
    return { chats, chat: chat || null, running: [...running.keys()], fallbackAvailable: Boolean(doubaoSettings()) };
  }

  function finish({ id, progress }, state, result = {}, error = null) {
    db.prepare(`UPDATE turns SET state=?, answer=?, sources=?, error=?, progress=? WHERE id=? AND state='running'`)
      .run(state, result.text ?? null, JSON.stringify(result.sources ?? []), error, JSON.stringify(progress), id);
  }

  async function run(chat, job, question) {
    const { controller, progress } = job;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6 * 60_000)]);
    function onProgress(stage) {
      if (signal.aborted || progress.at(-1) === stage) return;
      progress.push(stage);
    }
    try {
      const previous = db.prepare(`SELECT question,answer FROM turns
        WHERE chat=? AND state='done' ORDER BY rowid DESC LIMIT 8`).all(chat);
      const history = previous.reverse().flatMap(row => [
        { role: "user", text: JSON.parse(row.question).text }, { role: "assistant", text: row.answer }
      ]);
      onProgress("正在理解问题");
      const result = await answer({ ...question, context: question.context.map(({ type, id }) => ({ type, id })),
        history, workbench, signal, onProgress });
      signal.throwIfAborted();
      if (!result?.text?.trim()) throw new Error("Empty response");
      finish(job, "done", result);
    } catch (error) {
      if (!controller.signal.aborted) finish(job, "failed", {}, signal.aborted ? "本轮回答超时，请重试。" :
        error instanceof AgentAnswerError ? error.message : "暂时无法回答，请检查本机 Codex 登录和网络后重试。");
    } finally {
      if (running.get(chat) === job) running.delete(chat);
    }
  }

  function start(input) {
    const { id: requested, turn } = input;
    if (typeof turn !== "string" || !uuid.test(turn)) reject("无效的消息编号。");
    const question = readQuestion(input);
    const encoded = JSON.stringify(question);
    const existing = db.prepare("SELECT chat,question FROM turns WHERE id=?").get(turn);
    if (existing) {
      if ((requested && existing.chat !== requested) || existing.question !== encoded) reject("该编号已用于其他消息。", 409);
      return snapshot(existing.chat);
    }
    const chat = requested || randomUUID();
    if (requested) {
      const row = db.prepare("SELECT archived FROM chats WHERE id=?").get(chat);
      if (!row) reject("对话已删除，请新建对话。", 404);
      if (row.archived) reject("请先恢复归档的对话。", 409);
    }
    if (running.has(chat)) reject("请等待当前回答完成或先停止。", 409);
    if (running.size >= 3) reject("已有三段对话正在回答，请稍后再试。", 429);
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!requested) db.prepare("INSERT INTO chats(id,title,updated) VALUES(?,?,?)")
        .run(chat, Array.from(question.text.replace(/\s+/g, " ")).slice(0, 36).join(""), now);
      else db.prepare("UPDATE chats SET updated=? WHERE id=?").run(now, chat);
      db.prepare("INSERT INTO turns(id,chat,created,question,state) VALUES(?,?,?,?,'running')").run(turn, chat, now, encoded);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const job = { id: turn, controller: new AbortController(), progress: [] };
    running.set(chat, job);
    job.done = run(chat, job, question);
    return snapshot(chat);
  }

  function stop(chat, turn) {
    const job = running.get(chat);
    if (!job || turn !== job.id) return;
    finish(job, "stopped");
    job.controller.abort();
    running.delete(chat);
  }

  function action(input) {
    const { id, action, value } = input ?? {};
    if (id != null && (typeof id !== "string" || !uuid.test(id))) reject("无效的对话编号。");
    if (action === "send") return start(input);
    if (action === "search" && typeof value === "string") return snapshot(id, value);
    if (!id || !db.prepare("SELECT 1 FROM chats WHERE id=?").get(id)) reject("找不到这段对话。", 404);
    if (action === "stop") stop(id, input.turn);
    else if (action === "rename" && typeof value === "string" && value.trim() && value.length <= 100) {
      db.prepare("UPDATE chats SET title=? WHERE id=?").run(value.trim(), id);
    } else if (action === "pin" && typeof value === "boolean") {
      db.prepare("UPDATE chats SET pinned=? WHERE id=?").run(Number(value), id);
    } else if (action === "archive" && typeof value === "boolean") {
      if (running.has(id)) reject("请先停止回答或等待完成。", 409);
      db.prepare("UPDATE chats SET archived=? WHERE id=?").run(Number(value), id);
    } else if (action === "delete") {
      stop(id, running.get(id)?.id);
      db.prepare("DELETE FROM chats WHERE id=?").run(id);
      return snapshot();
    } else reject("请检查对话操作或标题。");
    return snapshot(id);
  }

  async function close() {
    const jobs = [...running.values()];
    for (const [chat, job] of running) stop(chat, job.id);
    await Promise.all(jobs.map(job => job.done));
    db.close();
  }
  return { snapshot, action, close };
}
