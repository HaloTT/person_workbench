import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { createReadingFeedbackService, generateReadingExercises } from "../src/knowledge/reading-exercises.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const source = { platform: "upload", id: "a".repeat(64), title: "合成录屏" };
const transcript = [{ start: 1.5, end: 4.25, text: "导出之前需要先保存剪辑项目。" }];
const note = { title: source.title, source, summary: "剪辑项目导出的顺序。",
  highlights: [{ start: 1.5, end: 4.25, title: "剪辑项目导出", summary: "导出之前先保存项目。" }] };
const item = { topic: "剪辑项目导出", prompt: "按视频的做法，导出之前应先完成哪一步？",
  options: ["保存剪辑项目", "删除工程缓存", "关闭预览"], correct_choice: 0,
  explanation: "保存项目后再导出。", candidate_id: "1", quote: "导出之前需要先保存剪辑项目", goal_id: null };

test("exercise generation only preserves questions with exact source excerpts and valid goal IDs", async () => {
  const goal = { id: "goal", title: "学习剪辑", active: true };
  const generate = async (prompt, schema) => {
    assert.match(prompt, /学习剪辑/);
    assert.match(prompt, /导出之前需要先保存剪辑项目/);
    assert.equal(schema.properties.questions.maxItems, 3);
    return { questions: [{ ...item, goal_id: goal.id },
      { ...item, topic: "错误示例", quote: "导出之后才保存剪辑项目" },
      { ...item, topic: "错误目标", goal_id: "unknown" }] };
  };
  const questions = await generateReadingExercises({ note, transcript, goals: [goal] }, { generate });
  assert.equal(questions.length, 1);
  assert.equal(questions[0].goal_title, goal.title);
  assert.deepEqual(questions[0].evidence, { start: 1.5, end: 4.25, quote: item.quote });
  await assert.rejects(generateReadingExercises({ note, transcript, goals: [] }, {
    generate: async () => ({ questions: [{ ...item, quote: "未经作者说过的话" }] }),
  }), /原文依据/);
});

test("signed notes contain owner feedback controls without exposing or accepting someone else's evidence", { timeout: 6000 }, async () => {
  const temporary = await mkdtempDisposable(tmpdir() + "/workbench-reading-feedback-");
  const store = openStore(":memory:");
  const goal = store.goals.save({ title: "学习剪辑" });
  const task = store.registerSource("upload:" + source.id, source);
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
  store.saveNote(task.id, note);
  let calls = 0;
  const start = Promise.withResolvers();
  const readingFeedback = createReadingFeedbackService({ store, generate: async input => {
    calls++;
    if (calls === 1) throw new Error("temporary model failure");
    await start.promise;
    return generateReadingExercises(input, { generate: async () => ({ questions: [{ ...item, goal_id: goal.id }] }) });
  } });
  const workbench = createWorkbench({ store, readingFeedback, dataDirectory: temporary.path });
  const origin = "https://notes.example";
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64) });
  const cookie = "workbench-test=owner";
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const server = createWebServer({ workbench, readingLinks, remoteWorkspace, readingOnly: true, dataDirectory: temporary.path });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const signed = new URL(readingLinks.urlFor(task.id));
    const taskApi = "/api/reading-feedback/" + task.id;
    const request = (path, options) => fetch(base + path, options);
    const post = (input, headers = { Cookie: cookie, Origin: origin }) => request(taskApi, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(input),
    });
    const owner = async () => (await request(taskApi, { headers: { Cookie: cookie } })).json();
    async function waitFor(predicate) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const state = await owner();
        if (predicate(state)) return state;
        await delay(20);
      }
      assert.fail("等待阅读反馈状态超时");
    }

    const publicPage = await request(signed.pathname + signed.search);
    assert.equal(publicPage.status, 200);
    const html = await publicPage.text();
    assert.doesNotMatch(html, /reading-feedback\.js/);
    assert.match(await (await request(signed.pathname + signed.search, { headers: { Cookie: cookie } })).text(), /reading-feedback\.js/);
    assert.doesNotMatch(html, /<video\b|导出之前需要先保存剪辑项目|学习剪辑/);
    const downloaded = await request(signed.pathname + signed.search + "&download=html");
    assert.equal(downloaded.status, 200);
    assert.doesNotMatch(await downloaded.text(), /reading-feedback\.js/);
    assert.equal((await request("/reading-feedback.js")).status, 401);
    assert.equal((await request("/reading-feedback.js", { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await request(taskApi + signed.search)).status, 401);
    assert.equal((await post({ action: "read", read: true }, { Origin: origin })).status, 401);
    assert.equal((await post({ action: "read", read: true }, { Origin: "https://unrelated.example", Cookie: cookie })).status, 403);
    assert.deepEqual(await owner(), { read_at: null, prepared: false, questions: [] });
    assert.ok((await (await post({ action: "read", read: true })).json()).read_at);
    const evidencePath = "/api/goals/" + goal.id + "/evidence";
    const goalEvidence = async () => (await request(evidencePath, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(await goalEvidence(), { evidence: [], observations: [] });
    const observation = store.mastery.record({ goal_id: goal.id, topic: "剪辑项目导出", kind: "self_report",
      text: "我还记得剪辑项目导出的步骤。" });
    assert.equal((await request(evidencePath + signed.search)).status, 401);
    assert.deepEqual((await goalEvidence()).observations, [observation]);

    assert.equal((await post({ action: "prepare" })).status, 202);
    assert.match((await waitFor(state => state.prepare_error)).prepare_error, /稍后重试/);
    const preparing = await post({ action: "prepare" });
    assert.equal(preparing.status, 202);
    assert.equal((await preparing.json()).preparing, true);
    assert.equal((await post({ action: "prepare" })).status, 202);
    start.resolve();
    const prepared = await waitFor(state => state.prepared);
    assert.equal(calls, 2);
    assert.equal(prepared.questions[0].answer, undefined);
    assert.equal(prepared.questions[0].correct_choice, undefined);
    assert.equal(prepared.questions[0].evidence, undefined);
    const answer = (await (await post({ action: "answer", question_id: "1", choice: 1 })).json()).questions[0].answer;
    assert.equal(answer.correct, false);
    assert.equal(answer.evidence.quote, item.quote);
    const duplicate = await (await post({ action: "answer", question_id: "1", choice: 0 })).json();
    assert.deepEqual(duplicate.questions[0].answer, answer);
    const { evidence } = await goalEvidence();
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].task_id, task.id);
    assert.equal(evidence[0].correct, false);

    const recompute = createPersonalizationContext({ goals: store.goals, wiki: { names: () => [] }, store });
    assert.deepEqual(recompute({ taskId: "next", source, note }).mastery, [
      { goal_id: goal.id, topic: "剪辑项目导出", result: "review" },
    ]);
    assert.deepEqual(recompute({ taskId: "next", source, note }).observations, [{
      goal_id: goal.id, topic: observation.topic, kind: "self_report", text: observation.text, observed_at: observation.observed_at,
    }]);
  } finally {
    start.resolve();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await temporary.remove();
  }
});
