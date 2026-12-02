const actionStates = {
  start: ["new", "confirmed"],
  answer: ["question"],
  plan: ["question"],
  revise: ["proposal", "confirmed"],
  confirm: ["proposal"]
};
export const goalPlanLimits = { title: 100, outcome: 500, context: 600, experience: 600, interests: 600 };
export const goalStageLimits = { title: 120, approach: 500, done_when: 400 };

function requestError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function text(value, limit, optional = false) {
  if (typeof value !== "string") throw new Error("需要文字内容。");
  const trimmed = value.trim();
  if ((!optional && !trimmed) || [...trimmed].length > limit) throw new Error("文字长度无效。");
  return trimmed;
}

export function validateGoalPlan(proposal) {
  if (!Array.isArray(proposal?.stages) || !proposal.stages.length || proposal.stages.length > 6) {
    throw new Error("方案中的阶段目标无效。");
  }
  const fields = Object.fromEntries(Object.entries(goalPlanLimits).map(([key, limit]) =>
    [key, text(proposal[key], limit, key !== "title" && key !== "outcome")]));
  const stages = proposal.stages.map(stage => Object.fromEntries(Object.entries(goalStageLimits).map(([key, limit]) =>
    [key, text(stage?.[key], limit)])));
  return { ...fields, stages };
}

export function createGoalInterviewService({ goals, generateTurn }) {
  function get(id) {
    const goal = goals.get(id);
    return goal ? { goal, interview: goals.interview(id) } : null;
  }

  async function advance(id, input, { signal } = {}) {
    const current = get(id);
    if (!current) return null;
    const { action, revision } = input ?? {};
    if (typeof action !== "string" || !Object.hasOwn(actionStates, action) ||
      !Number.isSafeInteger(revision) || revision < 0) throw requestError(400, "无法识别这次梳理操作。");
    const { goal, interview } = current;
    if (revision !== interview.revision || !actionStates[action].includes(interview.status)) {
      throw requestError(409, "梳理内容已更新，请查看当前这一步。");
    }
    if (action === "confirm") {
      return goals.saveInterview(id, revision, { status: "confirmed", messages: interview.messages, proposal: null }, {
        confirmation: interview.proposal, goalUpdatedAt: interview.goal_updated_at
      });
    }

    const messages = [...interview.messages];
    if (action === "answer" || action === "revise") {
      let answer;
      try { answer = text(input.text, 2000); }
      catch { throw requestError(400, "请填写 1 至 2000 字的回答或修改意见。"); }
      messages.push({ role: "user", text: answer });
    }

    let next;
    try {
      signal?.throwIfAborted();
      const result = await generateTurn({ goal, messages, action, proposal: interview.proposal }, { signal });
      signal?.throwIfAborted();
      if (result?.proposal && action !== "start") {
        next = { status: "proposal", messages, proposal: validateGoalPlan(result.proposal), goal_updated_at: goal.updated_at };
      } else if (result?.question && action !== "plan") {
        const question = { role: "agent", text: text(result.question, 500) };
        const suggestion = text(result.suggestion ?? "", 500, true);
        if (suggestion) question.suggestion = suggestion;
        next = { status: "question", messages: [...messages, question], proposal: null };
      } else {
        throw new Error("Agent 返回的梳理内容无效。");
      }
    } catch {
      signal?.throwIfAborted();
      throw requestError(502, "Agent 暂时无法完成这一步。请稍后重试。");
    }
    return goals.saveInterview(id, revision, next, { goalUpdatedAt: goal.updated_at });
  }

  return { get, advance };
}
