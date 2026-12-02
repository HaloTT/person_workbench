import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createGoalInterviewService } from "../src/knowledge/goal-interviews.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const draft = {
  title: "提升演示片的声音可懂度", outcome: "在真实听音环境中听清对白与关键提示音。",
  context: "收到了对白偏轻的试看片反馈。", experience: "试过调整响度。", interests: "比较监听场景和动态范围。",
  stages: [
    { title: "建立试听基线", approach: "在两种设备上记录当前问题。", done_when: "整理出带时间码的问题列表。" },
    { title: "复核调音方案", approach: "挑两个版本盲听。", done_when: "能解释选择哪一版及原因。" }
  ]
};

test("goal interview resumes, revises a stale proposal, and activates only a user-confirmed plan", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-goal-interview-"));
  const path = join(directory, "workbench.sqlite");
  const store = openStore(path);
  const other = openStore(path);
  const calls = [];
  const generateTurn = async (input) => {
    calls.push(input.action);
    if (input.action === "start") return { question: "你希望听众具体听清什么？", suggestion: "可先挑选最影响理解的一类声音。", proposal: null };
    if (input.action === "answer") {
      assert.equal(input.messages.at(-1).text, "希望先解决对白太轻的问题。");
      return { question: null, suggestion: null, proposal: draft };
    }
    assert.equal(input.action, "revise");
    assert.equal(input.goal.interests, "关注不同音箱试听");
    return { question: null, suggestion: null, proposal: { ...draft, interests: input.goal.interests } };
  };
  const workbench = createWorkbench({ store, dataDirectory: directory,
    goalInterviews: createGoalInterviewService({ goals: store.goals, generateTurn }) });
  const server = createWebServer({ workbench, dataDirectory: directory });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    other.close();
    await workbench.close();
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const goal = workbench.saveGoal({ title: "改善成片音频" });
  const route = `/api/goals/${goal.id}/interview`;
  const request = (input, extraHeaders) => fetch(base + route, {
    method: input ? "POST" : "GET", body: input ? JSON.stringify(input) : undefined,
    headers: { "content-type": "application/json", ...extraHeaders }
  });
  assert.equal((await fetch(base + route)).status, 200);
  assert.equal((await request({ action: "start", revision: 0 }, { origin: "https://unrelated.test" })).status, 403);
  const first = await (await request()).json();
  assert.equal(first.interview.status, "new");
  const question = await (await request({ action: "start", revision: 0 })).json();
  assert.equal(question.interview.status, "question");
  assert.equal(question.interview.messages.length, 1);
  assert.equal(other.goals.interview(goal.id).messages[0].text, "你希望听众具体听清什么？");
  assert.equal((await request({ action: "start", revision: 0 })).status, 409);
  assert.equal((await request({ action: "answer", revision: 1, text: " " })).status, 400);
  const proposal = await (await request({ action: "answer", revision: 1, text: "希望先解决对白太轻的问题。" })).json();
  assert.equal(proposal.interview.status, "proposal");
  assert.equal(proposal.interview.proposal.stages[1].done_when, draft.stages[1].done_when);
  assert.equal(proposal.goal.plan, undefined);
  assert.equal(proposal.goal.title, "改善成片音频");

  other.goals.save({ interests: "关注不同音箱试听" }, goal.id);
  assert.equal((await request({ action: "confirm", revision: 2 })).status, 409);
  assert.equal(other.goals.get(goal.id).plan, undefined);
  const revised = await (await request({ action: "revise", revision: 2, text: "把不同音箱试听纳入关注点。" })).json();
  assert.equal(revised.interview.proposal.interests, "关注不同音箱试听");
  const confirmed = await (await request({ action: "confirm", revision: 3 })).json();
  assert.equal(confirmed.interview.status, "confirmed");
  assert.deepEqual(other.goals.get(goal.id).plan, { title: draft.title, outcome: draft.outcome, stages: draft.stages });
  assert.equal(other.goals.get(goal.id).experience, draft.experience);
  const context = createPersonalizationContext({ goals: store.goals, store, wiki: { names: () => [] } });
  const { goals } = context({ source: { title: "检查演示片音频" }, note: { summary: draft.outcome } });
  assert.equal(goals[0].outcome, draft.outcome);
  assert.match(goals[0].stages, /建立试听基线/);
  assert.deepEqual(calls, ["start", "answer", "revise"]);
});

test("a failed agent answer leaves the question and revision intact for retry", async (t) => {
  const store = openStore(":memory:");
  t.after(() => store.close());
  let attempt = 0;
  const goal = store.goals.save({ title: "学习收音" });
  const interviews = createGoalInterviewService({ goals: store.goals, generateTurn: async () => {
    if (++attempt === 2) throw new Error("synthetic provider failure");
    return { question: `第 ${attempt} 问`, suggestion: "", proposal: null };
  } });
  const first = await interviews.advance(goal.id, { action: "start", revision: 0 });
  const answer = { action: "answer", revision: 1, text: "想减少环境声。" };
  await assert.rejects(interviews.advance(goal.id, answer), { statusCode: 502 });
  assert.deepEqual(interviews.get(goal.id), first);
  const next = await interviews.advance(goal.id, answer);
  assert.deepEqual(next.interview.messages.map(message => message.text), ["第 1 问", answer.text, "第 3 问"]);
});
