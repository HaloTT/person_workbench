import { privateExcerpt, searchWorkspace, stages, uuid } from "../../agent/workspace.mjs";

const capability = { archive: "videoLookup", tasks: "videoLookup", knowledge: "videoLookup",
  note: "videoLookup", goals: "goalLookup", practice: "goalLookup" };
const clock = seconds => Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");

export function availableFacts(steps, settings) {
  return steps.flatMap((step, i) => step.action === "workspace" && settings[capability[step.args.name]]
    ? (step.items ?? []).flatMap((item, j) => {
      if (item.task && !settings.videoLookup) return [];
      const { task, goal, ...fact } = item;
      return [{ id: "w" + (i + 1) + "." + (j + 1), task, goal,
        visible: { ...fact, ...(task && { video: true }), ...(goal && { goal: true }) } }];
    }) : []);
}

export function workspaceCall(reply, facts, actions) {
  const name = reply?.action;
  if (!actions.includes(name) || !Object.hasOwn(capability, name) && name !== "retry") return;
  if (["goals", "knowledge"].includes(name) && reply.continue !== true && !facts.length) return;
  const query = typeof reply.text === "string" ? reply.text.trim().slice(0, 300) : "";
  const targets = Array.isArray(reply.facts) ? reply.facts.map(id => facts.find(item => item.id === id)).filter(Boolean) : [];
  const id = name === "practice" ? targets[0]?.goal : name === "note" ? targets[0]?.task : undefined;
  if (name === "retry") {
    const tasks = [...new Set(targets.filter(row => row.visible.status && row.task).map(row => row.task))];
    if (tasks.length) return { action: "workspace", effect: "write", args: { name, tasks } };
  } else if (id || !["practice", "note"].includes(name)) {
    return { action: "workspace", effect: "read", args: { name, query, ...(id && { id }) } };
  }
  return { action: "clarify", text: "请指定要处理的目标或视频。" };
}

async function retryTasks(workbench, ids, stop, settings) {
  const outcomes = [];
  for (const id of ids) {
    stop.throwIfAborted();
    const current = settings();
    if (!current?.videoLookup || !current.videoSubmission) {
      outcomes.push("视频投递或查询已关闭，余下项目未重试。");
      break;
    }
    let title = "视频任务";
    try {
      const task = (await workbench.listTasks({ exportNote: false })).find(row => row.task_id === id);
      if (!task) { outcomes.push("未找到对应任务，请补充任务号。"); continue; }
      title = privateExcerpt(task.note_title || task.source?.title || task.label || title, 80);
      const summary = task.status === "ready" && task.error?.stage === "summary";
      if (!summary && task.status !== "failed") {
        outcomes.push(title + (task.status === "complete" ? "已完成，未重复处理。" : "未处于失败状态，已跳过。"));
        continue;
      }
      stop.throwIfAborted();
      const result = await (summary ? workbench.summarizeTask(id) : workbench.retryTask(id));
      outcomes.push(title + (result?.status === "complete" ? "已完成。" :
        !result || result.retry_error || result.error || ["deleted", "failed"].includes(result.status)
          ? "未能重新启动，请核对任务详情。" : "已受理重试，尚未完成。"));
    } catch { outcomes.push(title + "未取得回执，请先核对状态。"); }
  }
  return { ok: true, text: outcomes.join("\n") };
}

export async function runWorkspace({ args }, workbench, settings, stop, record) {
  const { name, query, id, tasks } = args;
  const current = settings();
  if (!current?.conversation) return { ok: false, text: "对话已关闭。" };
  if (name === "retry") {
    record("核对状态，仅重试失败项");
    return retryTasks(workbench, tasks, stop, settings);
  }
  if (!current[capability[name]]) return { ok: false, text: "此查询已关闭。" };
  record(stages[name]);
  const items = [];
  const add = (source, data, task, goal) => {
    if (!source) return;
    const { start, end } = source;
    const title = privateExcerpt(source.title, 120) || "资料";
    const range = Number.isFinite(start) ? " " + clock(start) + "–" + clock(end) : "";
    const label = "《" + title + "》" + range;
    items.push({ label, ...data, ...(uuid.test(task) && { task }), ...(uuid.test(goal) && { goal }) });
  };
  const lookup = searchWorkspace(workbench, add, { includeVideo: current.videoLookup });
  await lookup(name, query, id);
  stop.throwIfAborted();
  return { ok: true, items, text: items.length ? "已查询到 " + items.length + " 条资料。" : "在本次范围内未查到资料。" };
}
