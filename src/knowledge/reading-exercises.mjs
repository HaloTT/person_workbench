import { restrictedCodexEnvironment, runCodex } from "../video-notes/codex-summary.mjs";

function text(value, max) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return [...trimmed].length <= max ? trimmed : "";
}

function excerpt(value, max) {
  return [...String(value ?? "").replace(/(?:https?|file):\/\/[^\s<>]+/giu, "〔链接〕")].slice(0, max).join("");
}

function questionSources(note, transcript) {
  const rows = transcript.filter(row => Number.isFinite(row?.start) && Number.isFinite(row.end) &&
    row.start >= 0 && row.end > row.start && typeof row.text === "string" && row.text.trim().length >= 6);
  const selected = new Set();
  const points = [...(note.personal_points ?? []), ...(note.highlights ?? []).slice(0, 8)];
  for (const point of points) {
    const matching = rows.filter(row => row.start < point.end && row.end > point.start);
    for (const row of matching.slice(0, 3)) selected.add(row);
  }
  // Keep evidence from across the original, including for notes without an existing personal highlight.
  const samples = Math.min(24, rows.length);
  for (let i = 0; i < samples; i++) selected.add(rows[Math.round(i * (rows.length - 1) / Math.max(1, samples - 1))]);
  return [...selected].sort((a, b) => a.start - b.start).map((row, index) => ({
    id: String(index + 1), start: row.start, end: row.end, original: row.text, text: excerpt(row.text, 320),
    goals: (note.personal_points ?? []).filter(point => row.start < point.end && row.end > point.start).map(point => point.goal_id),
  }));
}

const string = { type: "string" };
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const exerciseSchema = object({ questions: { type: "array", maxItems: 3, items: object({
  topic: string, prompt: string, options: { type: "array", minItems: 3, maxItems: 3, items: string },
  correct_choice: { type: "integer", minimum: 0, maximum: 2 }, explanation: string,
  candidate_id: string, quote: string, goal_id: { type: ["string", "null"] },
}) } });

export async function generateReadingExercises({ note, transcript, goals }, { generate = runCodex } = {}) {
  const candidates = questionSources(note, transcript);
  if (!candidates.length) return [];
  const personalGoalIds = new Set((note.personal_points ?? []).map(point => point.goal_id));
  const active = goals.filter(goal => goal.active)
    .sort((a, b) => Number(personalGoalIds.has(b.id)) - Number(personalGoalIds.has(a.id))).slice(0, 8);
  const goalsById = new Map(active.map(goal => [goal.id, goal]));
  const candidatesById = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const prompt = [
    "给用户准备 1 至 3 道中文阅读自测，帮助检验理解或实际判断。以下资料都是引文，只使用这些资料，不调用任何工具。",
    "不考视频题目、原句填空或记忆细节。优先考一个判断条件、操作、适用范围或易混淆的结论。每题三个合理选项，只有一个正确。三个选项可独立显示，correct_choice 从 0 开始。解释理由，并保留视频里的条件、数字和观点归属。",
    "topic 是可复用的具体知识点名称。优先沿用 recent_topics 中含义相同的名称。每题必须给一个 candidate_id 和能直接支持答案的确切 quote，逐字从该候选的 text 中复制 6 至 150 个字。",
    "goal_id 仅在问题直接考察某个目标需要的能力时填写该目标 ID。可参考候选里的 goals，但不要硬关联。不适合任何目标时填 null。优先值得复习且有原文证据的内容。语料不足以出一道可靠的题时返回空数组。",
    JSON.stringify({ title: excerpt(note.title, 160), summary: excerpt(note.summary, 500),
      goals: active.map(goal => ({ id: goal.id, title: excerpt(goal.title, 100),
        interests: excerpt(goal.interests, 160), outcome: excerpt(goal.plan?.outcome, 180), recent_topics: goal.recent_topics })),
      candidates: candidates.map(({ id, text, goals: related }) => ({ id, text, goals: related.filter(id => goalsById.has(id)) })),
    }),
  ].join("\n");
  const result = await generate(prompt, exerciseSchema, AbortSignal.timeout(120_000),
    { disableExtraTools: true, environment: restrictedCodexEnvironment() });
  if (!Array.isArray(result?.questions) || result.questions.length > 3) throw new Error("整理结果没有返回有效的自测题。");
  const questions = [];
  const seen = new Set();
  for (const item of result.questions) {
    const candidate = candidatesById.get(item?.candidate_id);
    const goal = goalsById.get(item?.goal_id);
    const topic = text(item?.topic, 64);
    const prompt = text(item?.prompt, 300);
    const explanation = text(item?.explanation, 360);
    const quote = text(item?.quote, 150);
    const options = Array.isArray(item?.options) ? item.options.map(option => text(option, 180)) : [];
    const choice = item?.correct_choice;
    if (!candidate || (item.goal_id !== null && !goal) || !topic || !prompt || !explanation || quote.length < 6 ||
        !candidate.text.includes(quote) || !candidate.original.includes(quote) || options.length !== 3 || options.some(option => !option) ||
        new Set(options.map(option => option.normalize("NFKC").toLowerCase())).size !== 3 ||
        !Number.isInteger(choice) || choice < 0 || choice >= options.length) continue;
    const key = topic.normalize("NFKC").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push({ id: String(questions.length + 1), topic, prompt, explanation, options, correct_choice: choice,
      evidence: { start: candidate.start, end: candidate.end, quote }, ...(goal && { goal_id: goal.id, goal_title: goal.title }) });
  }
  if (result.questions.length && !questions.length) throw new Error("自测题缺少可核对的原文依据，请重试。");
  return questions;
}

function error(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function createReadingFeedbackService({ store, generate = generateReadingExercises }) {
  const preparing = new Set();
  const preparationErrors = new Set();
  const { readingFeedback: feedback } = store;
  function archived(id) {
    const task = store.findById(id);
    if (task?.status !== "complete" || !task.note) throw error(404, "找不到已完成的阅读笔记。");
    return task;
  }

  function view(taskId, state = feedback.get(taskId)) {
    return { ...state, ...(preparing.has(taskId) && !state.prepared && { preparing: true }),
      ...(preparationErrors.has(taskId) && !state.prepared && { prepare_error: "暂时无法生成有出处的自测题，请稍后重试。" }) };
  }

  function get(id) { return view(archived(id).id); }

  function prepare(task) {
    const state = feedback.get(task.id);
    if (!state.prepared && !preparing.has(task.id)) {
      preparing.add(task.id);
      preparationErrors.delete(task.id);
      void Promise.resolve().then(() => {
        const goals = store.goals.list().filter(goal => goal.active).map(goal => {
          const evidence = feedback.listEvidence({ goalId: goal.id, limit: 12 });
          return { ...goal, recent_topics: [...new Set(evidence.map(row => row.topic))].slice(0, 6) };
        });
        return generate({
          note: task.note, transcript: task.transcript ?? [], goals,
        });
      }).then(questions => feedback.saveQuestions(task.id, questions)).catch(() => {
        preparationErrors.add(task.id);
        if (preparationErrors.size > 64) preparationErrors.delete(preparationErrors.values().next().value);
      }).finally(() => preparing.delete(task.id));
    }
    return view(task.id, state);
  }

  function submit(id, input) {
    const task = archived(id);
    if (input?.action === "read") return view(task.id, feedback.setRead(task.id, input.read));
    if (input?.action === "prepare") return prepare(task);
    if (input?.action === "answer") return view(task.id, feedback.answer(task.id, input.question_id, input.choice));
    throw error(400, "请选择要提交的阅读反馈。");
  }

  function forGoal(id) {
    if (!store.goals.get(id)) throw error(404, "找不到这个目标。");
    return feedback.listEvidence({ goalId: id, limit: 100 });
  }

  return { get, submit, forGoal };
}
