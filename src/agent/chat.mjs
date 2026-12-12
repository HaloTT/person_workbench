import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { doubaoSettings } from "../video-notes/doubao-generation.mjs";
import { answerAgent, AgentAnswerError } from "./answer.mjs";
import { createAgentJobs } from "./jobs.mjs";
import { createAgentMemory } from "./memory.mjs";
import { createAgentAttachments } from "./attachments.mjs";
import { createAgentContext } from "./context.mjs";
import { createOperations } from "./operations.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function readQuestion({ text, context = [], tools = {}, useFallback = false, mode = "chat",
  memory = true, history = true, operations = true, effort = "auto" }) {
  if (typeof text !== "string" || !text.trim() || text.length > 12000) reject("请输入 1 至 12000 字。");
  const { workspace = true, web = false } = tools ?? {};
  if (!tools || typeof tools !== "object" || Array.isArray(tools) ||
      ![workspace, web, useFallback, memory, history, operations].every(value => typeof value === "boolean") ||
      !["auto", "low", "medium", "high"].includes(effort) || !["chat", "assistant", "development"].includes(mode) ||
      (mode !== "chat" && (!workspace || !operations))) reject("请核对工具权限。");
  if (useFallback && !doubaoSettings()) reject("尚未配置豆包备用模型。");
  if (!Array.isArray(context) || context.length > 5 || (!workspace && context.length)) reject("请开启工作台查询，最多附加 5 项资料。");
  const refs = context.map(item => {
    if (!["task", "goal", "chat", "wiki", "plugin"].includes(item?.type) || typeof item.id !== "string" ||
        (["wiki", "plugin"].includes(item.type) ? !item.id.trim() || item.id.length > 160 : !uuid.test(item.id)) ||
        typeof item.title !== "string" || !item.title.trim()) reject("请选择有效的引用资料。");
    return { type: item.type, id: item.id, title: item.title.slice(0, 160) };
  });
  return { text: text.trim(), context: refs, tools: { workspace, web }, useFallback, mode, memory, history, operations, effort };
}

// Both HTTP listeners share the database and the same in-flight requests.
export function openAgentChat({ dataDirectory, workbench, answer = answerAgent, plugins, generate, planner, runAssistant }) {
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
  const memory = createAgentMemory(db);
  const attachments = createAgentAttachments({ db, generate });
  const context = createAgentContext({ db, workbench, plugins });
  const jobs = createAgentJobs({ db, dataDirectory, workbench, briefGenerate: generate, runAssistant });
  const operations = createOperations({ db, workbench, jobs, memory, plugins: context.authorized });

  function snapshot(id, query) {
    const term = query?.trim().slice(0, 120) ?? "";
    const chats = db.prepare(`SELECT * FROM chats c WHERE ?='' OR instr(lower(title),lower(?)) OR EXISTS (
        SELECT 1 FROM turns WHERE chat=c.id AND
          (instr(lower(json_extract(question,'$.text')),lower(?)) OR instr(lower(answer),lower(?))))
      ORDER BY pinned DESC, updated DESC, rowid DESC`).all(term, term, term, term);
    const tasks = jobs.list();
    const busy = new Set([...running.keys(), ...operations.busy(),
      ...tasks.filter(row => ["running", "queued"].includes(row.state)).map(row => row.chat)]);
    for (const item of chats) item.busy = Number(busy.has(item.id));
    const chat = id && db.prepare("SELECT * FROM chats WHERE id=?").get(id);
    if (id && !chat) reject("这段对话已删除。", 404);
    if (chat) {
      // A stale in-progress row has no owner after restart. Opening a second listener
      // must never overwrite a turn in the live process.
      const job = running.get(id);
      const cards = operations.cards(id);
      chat.turns = db.prepare("SELECT * FROM turns WHERE chat=? ORDER BY rowid").all(id).map(row => {
        const interrupted = row.state === "running" && job?.id !== row.id;
        return { id: row.id, created: row.created, ...JSON.parse(row.question), card: cards.get(row.id), saved: context.saved(row.id),
          state: interrupted ? "failed" : row.state,
          progress: job?.id === row.id ? [...job.progress] : JSON.parse(row.progress),
          answer: row.answer, sources: JSON.parse(row.sources) ?? [],
          error: interrupted ? "服务重启，本轮回答已中断。" : row.error };
      });
    }
    return { chats, chat: chat || null, running: [...busy], fallbackAvailable: Boolean(doubaoSettings()),
      memories: memory.list(), plugins: context.catalog(), jobs: tasks };
  }

  function finish({ id, progress }, state, result = {}, error = null) {
    db.prepare(`UPDATE turns SET state=?, answer=?, sources=?, error=?, progress=? WHERE id=? AND state='running'`)
      .run(state, result.text ?? null, JSON.stringify(result.sources ?? []), error, JSON.stringify(progress), id);
  }

  async function run(chat, job, question, files, extra) {
    const { controller, progress } = job;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6 * 60_000)]);
    function onProgress(stage) {
      if (signal.aborted || progress.at(-1) === stage) return;
      progress.push(stage);
    }
    try {
      const previous = question.history ? db.prepare(`SELECT t.question,t.answer,o.kind,o.detail,o.state,o.receipt,
        j.result,j.state AS job_state,j.progress,j.error
        FROM turns t LEFT JOIN agent_operations o ON o.turn=t.id LEFT JOIN agent_jobs j ON j.id=o.id
        WHERE t.chat=? AND t.state='done' ORDER BY t.rowid DESC LIMIT 8`).all(chat) : [];
      const history = previous.reverse().flatMap(row => [
        { role: "user", text: JSON.parse(row.question).text }, { role: "assistant", text:
          row.answer + (row.job_state ? "\n" + ["后台任务", row.job_state, row.error || row.progress,
            row.result?.replace(/^本机目录：.*$/gmu, "").trim()].filter(Boolean).join("\n")
            : row.kind ? "\n" + [row.state, row.receipt, row.detail].filter(Boolean).join("\n") : "") }
      ]);
      onProgress("正在理解问题");
      const result = await answer({ ...question, context: question.context.map(({ type, id }) => ({ type, id })),
        attachments: files, extra, history, workbench, signal, onProgress, plugins: context.authorized, generate, planner,
        memories: question.memory ? memory.list().map(({ text, category }) => ({ text, category })) : [] });
      signal.throwIfAborted();
      if (!result?.text?.trim()) throw new Error("Empty response");
      if (result.proposal) {
        if (!question.operations || !question.tools.workspace) throw new Error("Operations disabled");
        operations.save(job.id, result.proposal);
      }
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
    const files = attachments.resolve(input.attachments);
    if ((files.length || question.context.length) && question.mode !== "chat") reject("请先在对话中整理附件和引用，再把所需文字放入任务。");
    question.attachments = files.map(({ id, name }) => ({ id, name }));
    const encoded = JSON.stringify(question);
    const existing = db.prepare("SELECT chat,question FROM turns WHERE id=?").get(turn);
    if (existing) {
      if ((requested && existing.chat !== requested) || existing.question !== encoded) reject("该编号已用于其他消息。", 409);
      return snapshot(existing.chat);
    }
    const chat = requested || randomUUID();
    const extra = context.records(question.context);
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
    job.done = run(chat, job, question, files, extra);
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
    if (["memorySave", "memoryDelete", "memoryShare", "pluginGrant"].includes(action)) {
      if (action === "pluginGrant") context.grant(value);
      else memory.manage(action, value);
      return snapshot(id);
    }
    if (!id || !db.prepare("SELECT 1 FROM chats WHERE id=?").get(id)) reject("找不到这段对话。", 404);
    if (action === "stop") stop(id, input.turn);
    else if (["confirm", "cancel"].includes(action)) {
      if (![input.turn, input.operation].every(item => typeof item === "string" && uuid.test(item))) reject("无效的确认编号。");
      operations.decide(input);
    } else if (action === "saveAnswer") context.saveAnswer(id, input.turn);
    else if (["jobStop", "jobResume"].includes(action)) {
      if (!jobs.list().some(job => job.id === value && job.chat === id)) reject("请选择当前对话中的任务。");
      if (action === "jobStop") jobs.stop(value);
      else jobs.resume(value);
    }
    else if (action === "rename" && typeof value === "string" && value.trim() && value.length <= 100) {
      db.prepare("UPDATE chats SET title=? WHERE id=?").run(value.trim(), id);
    } else if (action === "pin" && typeof value === "boolean") {
      db.prepare("UPDATE chats SET pinned=? WHERE id=?").run(Number(value), id);
    } else if (action === "archive" && typeof value === "boolean") {
      if (running.has(id)) reject("请先停止回答或等待完成。", 409);
      db.prepare("UPDATE chats SET archived=? WHERE id=?").run(Number(value), id);
    } else if (action === "delete") {
      if (operations.busy().includes(id)) reject("操作仍在执行，请等待回执。", 409);
      stop(id, running.get(id)?.id);
      jobs.deleteChat(id);
      db.prepare("DELETE FROM chats WHERE id=?").run(id);
      attachments.cleanup(true);
      return snapshot();
    } else reject("请检查对话操作或标题。");
    return snapshot(id);
  }

  async function close() {
    const current = [...running.values()];
    for (const [chat, job] of running) stop(chat, job.id);
    await Promise.all(current.map(job => job.done));
    await operations.close();
    await jobs.close();
    db.close();
  }
  return { snapshot, action, close, upload: attachments.upload, importWechat: entry => snapshot(memory.importWechat(entry)) };
}
