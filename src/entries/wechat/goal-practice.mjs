import { createHash } from "node:crypto";
import { disabledCapabilityMessage } from "./conversation.mjs";

export const practiceCommand = /^记录实践\s*[|｜]/u;

function fit(text, limit) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function describeStage(stages, { stage, completed_at: done = [] }, limit) {
  const current = stages[stage];
  if (!current) return ["当前阶段  尚未选择", "下一步  在「我的目标」中选择当前阶段。"];
  const title = fit(current.title, Math.floor(limit / 3));
  const heading = `当前阶段  第 ${stage + 1} 阶段 · ${title}${done[stage] ? "（已完成）" : ""}`;
  const room = Math.floor((limit - heading.length - 20) / 2);
  let action = current.approach;
  if (done[stage]) {
    const next = stages.find((_, i) => !done[i]);
    action = next ? `在「我的目标」选择未完成的阶段，例如「${fit(next.title, room - 30)}」。` : "全部阶段已确认完成。";
  }
  return [heading, "完成条件  " + fit(current.done_when, room), "下一步  " + fit(action, room)];
}

export async function describeWechatGoal(goal, progress, limit) {
  const lines = [goal.title];
  let stages = goal.plan?.stages ?? [];
  if (stages.length && goal.id && (progress?.stageStatus || progress?.get)) {
    try {
      const state = progress.stageStatus ? await progress.stageStatus(goal.id) : await progress.get(goal.id);
      stages = state.stages ?? stages;
      lines.push(...describeStage(stages, state, limit - goal.title.length - 1));
    } catch {
      lines.push("当前阶段  暂时无法读取，请稍后再查。");
    }
  }
  if (goal.plan?.outcome) lines.push("预期成果  " + goal.plan.outcome);
  if (stages.length) lines.push("确认的阶段  " + stages.slice(0, 4).map(stage => stage.title).join(" → "));
  return fit(lines.join("\n"), limit);
}

const usage = "请发「记录实践｜目标全名｜知识点｜我怎样试了、结果如何」。可在末尾另起一行写「待复核：疑问」或「片段：/notes/任务编号/#t=起秒,止秒」。";

function parse(text) {
  if (text.length > 6000) throw new Error("这条实践超过 6000 字，请缩短后重发。");
  const match = /^记录实践\s*[|｜]([^|｜\n]+)[|｜]([^|｜\n]+)[|｜]([\s\S]+)$/u.exec(text);
  if (!match || match.slice(1).some(part => !part.trim())) throw new Error(usage);
  const [, title, topic, body] = match;
  const lines = body.split("\n");
  const refs = [];
  let review = "";
  while (lines.length > 1) {
    const option = /^(待复核|片段)[：:]\s*(.*)$/u.exec(lines.at(-1).trim());
    if (!option) break;
    lines.pop();
    if (option[1] === "待复核") {
      if (review || !option[2]) throw new Error(usage);
      review = option[2];
    } else {
      const ref = /^\/notes\/([\da-f-]{36})\/#t=(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/iu.exec(option[2]);
      if (!ref) throw new Error(usage);
      refs.unshift({ task_id: ref[1].toLowerCase(), start: Number(ref[2]), end: Number(ref[3]) });
    }
  }
  return { title: title.trim(), topic: topic.trim(), text: lines.join("\n"), refs, review };
}

export async function recordWechatPractice({ workbench, capabilities, text, messageId }) {
  if (!capabilities.goalLookup) return disabledCapabilityMessage("goalLookup");
  if (!workbench.goalProgress) return "当前工作台暂不支持记录实践。";
  const { title, ...practice } = parse(text);
  if (practice.refs.length && !capabilities.videoLookup) return disabledCapabilityMessage("videoLookup");
  const goals = (await workbench.listGoals()).filter(goal => goal.active && goal.title === title);
  if (!goals.length) throw new Error("没有找到这个进行中的目标，请核对目标全名。");
  if (goals.length !== 1) throw new Error("有多个同名目标，请先在「我的目标」中改名或直接记录。");
  const [{ id }] = goals;
  const { revision, stage, stages } = workbench.goalProgress.get(id);
  if (stage === null) throw new Error("请先到「我的目标」选择当前阶段。");
  const request_id = createHash("sha256").update(JSON.stringify(messageId)).digest("hex");
  workbench.goalProgress.update(id, { ...practice, action: "record", revision, stage, request_id }, "wechat");
  return `已记录「${title}」的实践 · ${practice.topic}\n当前阶段「${stages[stage].title}」，进度保持不变。`;
}
