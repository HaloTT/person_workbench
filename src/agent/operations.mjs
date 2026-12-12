import { videoBrief } from "./video-brief.mjs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { extractPublicVideoUrl } from "../submissions/public-video-source.mjs";
import { planDevelopment } from "./jobs.mjs";

const labels = {
  goal_create: "新增目标", goal_rename: "重命名目标", goal_pause: "暂停目标", goal_resume: "恢复目标",
  goal_context: "修改目标背景", goal_interests: "修改关注内容", note_rename: "重命名笔记",
  retry: "重试视频任务", summarize: "生成视频笔记", submit: "投递视频",
  remember: "保存长期记忆", assistant: "后台文字任务", development: "开发工作台功能"
};
const patches = { goal_pause: ["active", false], goal_resume: ["active", true], goal_rename: ["title"],
  goal_context: ["context"], goal_interests: ["interests"] };
const invalid = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const unavailable = "操作对象已变更或不可用，请重新提出要求。";
const expired = created => Date.now() - created > 24 * 3600_000;

export function availableOperations(memory) {
  return Object.keys(labels).filter(key => memory || key !== "remember");
}

export function parsePluginArgs(tool, value) {
  if (!value || typeof value !== "object" || JSON.stringify(value).length > 2000) invalid("插件参数无效。");
  const result = z.fromJSONSchema(tool.inputSchema).safeParse(value);
  if (!result.success) invalid("插件参数不完整，请补充条件。");
  return result.data;
}

function proposed(kind, detail, payload, title = labels[kind]) {
  return { text: "请核对以下内容，确认后再执行。", sources: [], proposal: { kind, title, detail, payload } };
}

function taskLabel(task) {
  return task.note_title || task.source?.title || task.label || "视频任务";
}

async function targetTask(workbench, id, kind) {
  if (kind === "note_rename") {
    const note = await workbench.readArchivedNote(id);
    return note && { task_id: id, status: "complete", note_title: note.title };
  }
  return (await workbench.listTasks({ exportNote: false })).find(item => item.task_id === id);
}

export async function prepareOperation({ kind, value = "", target, text, workbench, history, signal, onProgress,
  tool, args, planner = planDevelopment }) {
  const ask = text => ({ text, sources: [] });
  if (tool) {
    const params = parsePluginArgs(tool, args);
    return proposed("plugin", tool.description + "\n" + JSON.stringify(params, null, 2),
      { tool, args: params }, "调用插件 · " + tool.id);
  }
  if (kind === "development") {
    onProgress("正在核对源码与拟定方案");
    const plan = await planner({ text, signal, history });
    if (plan?.question) return ask(plan.question);
    if (typeof plan !== "string" || !plan.trim()) return ask("暂时没有取得完整方案，请补充开发要求。");
    const request = "用户需求\n" + text + "\n\n已确认的开发方案\n" + plan;
    if (request.length > 12000) return ask("需求和方案过长，请缩短后再试。");
    return proposed(kind, request + "\n\n仅在独立源码副本生成草案，不合并或上线。", { text: request });
  }
  if (kind === "assistant") {
    const request = value || text;
    return proposed(kind, request + "\n\n后台 Codex 仅接收上面的文字任务。", { text: request });
  }
  if (kind === "remember") {
    if (!value || value.length > 500) return ask("请用 500 字以内描述要长期记住的内容。");
    return proposed(kind, value + "\n\n会在允许使用记忆的其他对话中作为参考。", { text: value });
  }
  if (kind === "goal_create") {
    if (!value || value.length > 100) return ask("目标名称是什么？请控制在 100 字以内。");
    return proposed(kind, "新增并启用「" + value + "」，用于后续笔记推荐。", { title: value });
  }
  if (Object.hasOwn(patches, kind)) {
    const goal = target?.goal && (await workbench.listGoals()).find(row => row.id === target.goal);
    if (!goal) return ask("需要更新哪个目标？请用 @ 选择。");
    const [field, fixed] = patches[kind];
    const next = fixed ?? value;
    if (fixed === undefined && (!value || value.length > (field === "title" ? 100 : 600))) return ask("请补充有效的新内容。");
    if (goal[field] === next) return ask("「" + goal.title + "」已经符合要求，无需修改。");
    const desc = field === "active" ? (next ? "重新纳入笔记推荐" : "暂停用于笔记推荐") :
      (goal[field] || "未填写") + "\n→ " + next;
    return proposed(kind, "「" + goal.title + "」\n" + desc, { id: goal.id, revision: goal.updated_at, patch: { [field]: next } });
  }
  if (kind === "submit") {
    try {
      const link = extractPublicVideoUrl(text);
      const request = videoBrief(text);
      const scope = request ? "\n确认后在后台生成或复用笔记，再核对原片。\n附带要求：" + request : "";
      return proposed(kind, "按工作台视频流程受理，已处理的原作会复用。\n" + link + scope, { link, request });
    } catch { return ask("请在这条消息中附上抖音、B 站或 YouTube 的视频链接。"); }
  }
  const task = target?.task && await targetTask(workbench, target.task, kind);
  if (!task) return ask("请用 @ 指定要处理的视频任务。");
  if (kind === "note_rename" && (!value || value.length > 200 || /[\r\n\u0000]/u.test(value))) {
    return ask("请提供 200 字以内的单行笔记标题。");
  }
  if (kind === "retry") {
    if (task.status === "ready" && task.error?.stage === "summary") kind = "summarize";
    else if (task.status !== "failed" && task.video_archive?.state !== "failed") {
      return ask(task.status === "complete" ? "已完成，未重复处理。" : "当前未失败，无需重试。");
    }
  }
  if (kind === "summarize" && task.status !== "ready") return ask("请指定已取得时间稿、等待生成笔记的视频。");
  const title = taskLabel(task);
  const effect = kind === "note_rename" ? "新标题为「" + value + "」，保留原阅读链接。" :
    kind === "retry" ? "重新启动原任务，沿用原有处理和通知设置。" : "将时间稿交给笔记模型并保存生成的笔记。";
  return proposed(kind, "「" + title + "」\n" + effect, { id: task.task_id, title, status: task.status, archive: task.video_archive?.state, value });
}

export function createOperations({ db, workbench, jobs, memory, plugins }) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_operations (
    id TEXT PRIMARY KEY, turn TEXT UNIQUE NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL, receipt TEXT, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent_retry_items (
    id TEXT PRIMARY KEY, turn TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, payload TEXT NOT NULL,
    state TEXT NOT NULL, receipt TEXT, created INTEGER NOT NULL
  )`);
  const inflight = new Map();

  function save(turn, proposal) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const [i, item] of [proposal, ...(proposal.others ?? [])].entries()) {
        const table = i ? "agent_retry_items" : "agent_operations";
        db.prepare("INSERT INTO " + table + " VALUES(?,?,?,?,?,?,'pending',NULL,?)")
          .run(randomUUID(), turn, item.kind, item.title, item.detail, JSON.stringify(item.payload), Date.now());
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function cards(chat) {
    const rows = db.prepare(`SELECT o.id, o.turn, o.kind, o.title, o.detail, o.state, o.receipt, o.created
      FROM (SELECT * FROM agent_operations UNION ALL SELECT * FROM agent_retry_items) o
      JOIN turns t ON o.turn=t.id WHERE t.chat=?`).all(chat);
    for (const row of rows) {
      if (row.state === "pending" && expired(row.created)) {
        row.state = "expired";
        row.receipt = "请重新提出要求并核对操作内容。";
      }
      if (row.state === "executing" && !inflight.has(row.id)) {
        row.state = "failed";
        row.receipt = "执行时服务中断，请先核对实际结果。";
      }
    }
    const byTurn = new Map();
    for (const row of rows) {
      const first = byTurn.get(row.turn);
      if (first) (first.others ??= []).push(row);
      else byTurn.set(row.turn, row);
    }
    return byTurn;
  }

  async function execute({ id, kind, payload, chat }, signal) {
    const p = JSON.parse(payload);
    if (kind === "remember") { memory.save(p); return "已保存，可在工具中的长期记忆查看。"; }
    if (kind === "assistant" || kind === "development") {
      jobs.enqueue({ id, chat, kind, text: p.text });
      return "已加入后台任务。";
    }
    if (kind === "plugin") {
      const tool = plugins?.list().find(item => item.id === p.tool.id);
      if (!tool || tool.version !== p.tool.version || tool.effect !== "write") invalid("插件已变更或离线，请重新查询。");
      const result = await plugins.execute({ id, tool, args: parsePluginArgs(tool, p.args), signal });
      if (!result?.ok) invalid(result?.text || "插件未确认成功，请先核对结果。");
      return result.text || "插件已确认执行。";
    }
    if (kind === "goal_create") {
      const goal = await workbench.saveGoal({ title: p.title });
      return "已创建目标「" + goal.title + "」。";
    }
    if (Object.hasOwn(patches, kind)) {
      const goal = (await workbench.listGoals()).find(row => row.id === p.id);
      if (!goal || goal.updated_at !== p.revision || !await workbench.saveGoal(p.patch, p.id)) invalid(unavailable);
      return "已更新「我的目标」。";
    }
    if (kind === "submit") {
      const result = await workbench.submitVideo(p.link, { signal });
      if (!result || result.retry_error || ["failed", "deleted"].includes(result.status)) {
        invalid("投递未成功，请核对最近任务中的失败原因。");
      }
      if (p.request && result.task_id) {
        jobs.enqueue({ id, chat, kind: "video", text: JSON.stringify({ task: result.task_id, request: p.request }) });
        return result.status === "complete" ? "已复用笔记，正在核对附带要求。" : "投递已受理，笔记完成后按附带要求核对片段。";
      }
      if (result.status === "complete") return "这条视频已有笔记，已复用原作。";
      return "投递已受理，请在最近任务查看。";
    }
    const task = await targetTask(workbench, p.id, kind);
    if (!task || task.status !== p.status || taskLabel(task) !== p.title || task.video_archive?.state !== p.archive) invalid(unavailable);
    if (kind === "note_rename") {
      if (!await workbench.renameVideoNote(p.id, p.value)) invalid(unavailable);
      return "已重命名笔记。";
    }
    if (!["retry", "summarize"].includes(kind)) invalid("不支持这项操作。");
    const result = await (kind === "retry" ? workbench.retryTask(p.id) : workbench.summarizeTask(p.id));
    if (!result || result.retry_error || result.status === "deleted" || result.status === "failed") invalid("任务没有成功启动，请核对最近任务。");
    return "已受理，请在最近任务查看处理进度。";
  }

  function decide({ id, turn, operation, action }) {
    const table = db.prepare("SELECT 1 FROM agent_retry_items WHERE id=?").get(operation ?? null)
      ? "agent_retry_items" : "agent_operations";
    const row = db.prepare(`SELECT o.*,t.chat FROM ${table} o JOIN turns t ON o.turn=t.id
      JOIN chats c ON c.id=t.chat WHERE o.id=? AND o.turn=? AND t.chat=? AND t.state='done' AND c.archived=0`)
      .get(operation ?? null, turn ?? null, id);
    if (!row) invalid("找不到可确认的操作。", 404);
    if (row.state !== "pending") return;
    if (action === "cancel") {
      db.prepare("UPDATE " + table + " SET state='cancelled' WHERE id=? AND state='pending'").run(row.id);
      return;
    }
    if (expired(row.created)) invalid("确认已过期，请重新提出要求。", 409);
    if (!db.prepare("UPDATE " + table + " SET state='executing' WHERE id=? AND state='pending'").run(row.id).changes) return;
    const finish = db.prepare("UPDATE " + table + " SET state=?,receipt=? WHERE id=?");
    const promise = execute(row, AbortSignal.timeout(120000)).then(
      result => finish.run("done", result, row.id),
      error => finish.run("failed", error.statusCode ? error.message : "未能确认执行结果，请核对后再试。", row.id)
    ).finally(() => inflight.delete(row.id));
    inflight.set(row.id, { promise, chat: id });
  }
  return { save, cards, decide, busy: () => [...inflight.values()].map(item => item.chat),
    close: () => Promise.all([...inflight.values()].map(item => item.promise)) };
}
