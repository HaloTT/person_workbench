import { answerVideoBrief } from "./video-brief.mjs";
import { join, resolve } from "node:path";
import { runAssistantTask } from "../entries/wechat/assistant.mjs";
import { progressKey } from "../entries/wechat/development-checkpoint.mjs";
import { createDevelopmentJobs } from "../entries/wechat/development-jobs.mjs";
import { planDevelopment as propose } from "../entries/wechat/development-plan.mjs";
import { runCodex } from "../video-notes/codex-summary.mjs";

function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function request(text) {
  if (typeof text !== "string" || !text.trim() || text.length > 12_000) reject("请输入 1 至 12000 字的任务。");
  return text.trim();
}

export async function planDevelopment({ text, signal, history = [], generate }) {
  const context = history.slice(-8).map(({ role, text }) => ({ role, text: text.slice(0, 1000) }));
  const plan = await propose({ request: request(text), context, availableTools: [] }, { signal, generate });
  signal?.throwIfAborted();
  if (plan.question) return plan;
  if (plan.existing) return { question: "已有功能可以完成。\n" + plan.existing + "\n还需要补充什么功能？" };
  return [`目标：${plan.goal}`, `技术方案：${plan.approach}`, `影响范围：${plan.impact}`,
    `验收：${plan.verification}`].join("\n");
}

// A second web process can open this database before discovering that the port is in use.
function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

export function createAgentJobs({ db, dataDirectory, workbench, briefGenerate, runAssistant = runAssistantTask, generate = runCodex, developmentClock }) {
  const directory = join(resolve(dataDirectory), "development-checkpoints", "agent");
  const development = createDevelopmentJobs(db, { checkpointDirectory: directory, ...developmentClock });
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_jobs (
      ticket INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL, progress TEXT NOT NULL,
      result TEXT, error TEXT, updated INTEGER NOT NULL, owner INTEGER
    );
    CREATE INDEX IF NOT EXISTS agent_queue ON agent_jobs(state,updated);
    CREATE TRIGGER IF NOT EXISTS agent_job_removed AFTER DELETE ON agent_jobs
      BEGIN DELETE FROM development_runs WHERE ticket=OLD.ticket; END;
  `);
  const read = db.prepare("SELECT * FROM agent_jobs WHERE id=?");
  const save = db.prepare(`UPDATE agent_jobs SET state=?, progress=?, result=?, error=?, updated=?, owner=NULL WHERE id=?`);
  const take = db.prepare(`UPDATE agent_jobs SET state='running',progress='正在启动',updated=?,owner=?
    WHERE ticket=(SELECT ticket FROM agent_jobs WHERE state='queued' AND updated<=? ORDER BY updated,ticket LIMIT 1) RETURNING *`);
  let active, retryTimer;
  let scheduled = false;
  let closed = false;

  function job(id) {
    const row = typeof id === "string" && read.get(id);
    if (!row) reject("找不到这项后台任务。", 404);
    return row;
  }

  function visible({ ticket, owner, ...row }) {
    if (row.kind === "video") row.text = JSON.parse(row.text).request;
    return row;
  }
  function list() {
    return db.prepare("SELECT * FROM agent_jobs ORDER BY updated DESC,ticket DESC").all().map(visible);
  }
  function update(row, state, progress, result = null, error = null) {
    save.run(state, progress, result, error, Date.now(), row.id);
  }
  function nextRound(row, state, reason) {
    if (state === "assistant_paused") {
      const detail = development.status(row.ticket, state).split("\n").slice(1)
        .filter(line => !line.startsWith("回复「")).join("\n");
      update(row, "paused", "开发草案已暂停", null, detail);
    } else update(row, "queued", reason);
  }
  function recover(row) {
    nextRound(row, development.recover(row.ticket), "服务重启后继续排队");
  }
  for (const row of db.prepare("SELECT * FROM agent_jobs WHERE state='running'").all()) {
    if (!ownerAlive(row.owner)) recover(row);
  }

  async function run(row, signal) {
    const progress = label => {
      if (signal.aborted || !label || row.progress === label) return;
      row.progress = label;
      db.prepare("UPDATE agent_jobs SET progress=?,updated=? WHERE id=? AND state='running'").run(label, Date.now(), row.id);
    };
    const onActivity = (type, label) => progress(label);
    const options = { signal, dataDirectory, onActivity, generate };
    try {
      let result;
      if (row.kind === "video") {
        const { task, request } = JSON.parse(row.text);
        let video = await workbench.getVideoTask(task);
        signal.throwIfAborted();
        if (video.status === "ready" && !video.error) {
          video = await workbench.summarizeTask(task);
          signal.throwIfAborted();
        }
        if (video.status === "failed" || video.status === "deleted" || video.error) {
          return update(row, "failed", "笔记尚未完成", null, "请先在最近任务核对视频状态，再继续核对片段。");
        }
        if (video.status !== "complete") {
          // Release the worker while the independent submission queue owns transcription or summary.
          const stage = video.status === "summarizing" ? "正在整理笔记" : "等待视频转录";
          save.run("queued", stage, null, null, Date.now() + 3000, row.id);
          return;
        }
        progress("按附带要求核对原片");
        result = await answerVideoBrief({ task, request, workbench, signal, generate: briefGenerate });
      } else if (row.kind === "development") {
        let noDraft = false;
        development.add(row.ticket);
        // Keep checkpoint and finished copy names independent of WeChat tickets and untrusted request IDs.
        const checkpointPath = join(directory, progressKey([row.id, row.chat, row.text]) + ".sqlite");
        const outcome = await development.run(row.ticket, signal, round =>
          runAssistant({ mode: "development", text: row.text }, { ...options, ...round, checkpointPath,
            onNoDraft() { noDraft = true; },
            onProgress(stage) { round.onProgress(stage); progress(stage); } }), onActivity);
        if (signal.aborted) return;
        if (outcome.state) return nextRound(row, outcome.state, "本轮结束，已保存进度并继续排队");
        result = outcome.answer;
        if (noDraft) return update(row, "no_draft", "请补充需求后重新拟定方案。", result);
      } else {
        result = await runAssistant({ mode: "general", text: row.text }, { ...options, onProgress: progress });
      }
      if (!signal.aborted) update(row, "done", "已完成", result);
    } catch {
      if (!signal.aborted) update(row, "failed", "处理失败", null, "请检查本机 Codex 登录和网络后重试。");
    }
  }

  // One worker takes the next committed row. An aborted run must settle before a resumed
  // task can open the same checkpoint again.
  function wake() {
    if (closed || active || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      clearTimeout(retryTimer);
      const now = Date.now();
      const row = take.get(now, process.pid, now);
      if (!row) {
        const { due } = db.prepare("SELECT min(updated) AS due FROM agent_jobs WHERE state='queued'").get();
        if (due) retryTimer = setTimeout(wake, Math.max(1, due - now)).unref();
        return;
      }
      const controller = new AbortController();
      active = { row, controller };
      active.done = run(row, controller.signal).finally(() => {
        active = null;
        wake();
      });
    });
  }

  function enqueue({ id, chat, kind, text }) {
    if (![id, chat].every(key => typeof key === "string" && key.trim() && key.length <= 200) ||
        !["assistant", "development", "video"].includes(kind)) reject("无效的后台任务。");
    text = request(text);
    db.prepare(`INSERT INTO agent_jobs(id,chat,kind,text,state,progress,updated)
      VALUES(?,?,?,?,'queued','等待处理',?) ON CONFLICT(id) DO NOTHING`).run(id, chat, kind, text, Date.now());
    const row = job(id);
    if (row.chat !== chat || row.kind !== kind || row.text !== text) reject("此编号已用于其他后台任务。", 409);
    wake();
    return visible(row);
  }

  function stop(id) {
    const row = job(id);
    if (["running", "queued"].includes(row.state)) {
      update(row, "stopped", "已停止");
      if (active?.row.id === id) active.controller.abort();
    }
    return visible(job(id));
  }

  function resume(id) {
    const row = job(id);
    if (["stopped", "paused", "failed"].includes(row.state)) {
      if (development.has(row.ticket) && !development.resume(row.ticket)) reject("源码已变化，请重新拟定并确认方案。", 409);
      update(row, "queued", "已重新排队");
      wake();
    }
    return visible(job(id));
  }

  function deleteChat(chat) {
    if (active?.row.chat === chat) active.controller.abort();
    db.prepare("DELETE FROM agent_jobs WHERE chat=?").run(chat);
  }

  async function close() {
    closed = true;
    clearTimeout(retryTimer);
    const running = active;
    if (!running) return;
    running.controller.abort();
    await running.done;
    const row = read.get(running.row.id);
    if (row?.state === "running") recover(row);
  }

  wake();
  return { enqueue, list, stop, resume, deleteChat, close };
}
