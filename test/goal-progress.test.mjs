import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { knowledgeReply } from "../src/entries/wechat/knowledge-reply.mjs";
import { saveWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { createGoalStore } from "../src/knowledge/goals.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const plan = {
  title: "改善录音", context: "", experience: "", interests: "", outcome: "录制清晰的访谈。",
  stages: [
    { title: "试听录音", approach: "分别用两种设备试听。", done_when: "列出三处噪音。" },
    { title: "测试降噪", approach: "在安静房间录制两次。", done_when: "比较两次的听感。" }
  ]
};

function confirm(store, id, proposal) {
  const { revision } = store.goals.interview(id);
  store.goals.saveInterview(id, revision, { status: "proposal", messages: [], proposal });
  store.goals.saveInterview(id, revision + 1, { status: "confirmed", messages: [], proposal: null }, { confirmation: proposal });
}

async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-goal-progress-"));
  const path = join(dataDirectory, "synthetic.sqlite");
  const store = openStore(path);
  const workbench = createWorkbench({ store, dataDirectory });
  const { id } = workbench.saveGoal({ title: plan.title });
  const task = store.registerSource("upload:" + "a".repeat(64), { id: "a".repeat(64), platform: "upload", title: "合成录音" });
  const ref = { task_id: task.id, start: 12.5, end: 18.5 };
  const line = { start: ref.start, end: ref.end, text: "试录之前先录房间底噪。" };
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), [line]);
  store.saveNote(task.id, { source: task.source, title: "访谈录音", summary: "录音测试", highlights: [],
    cleaned_transcript: [line], personal_points: [{ ...line, title: "录制底噪", goal_id: id, goal_title: plan.title }] });
  t.after(async () => {
    await workbench.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { id, ref, store, workbench, path, dataDirectory };
}

async function serve(t, options) {
  const server = createWebServer(options);
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

test("confirmed plans require explicit selection and completion, and practice stays searchable across instances", async t => {
  const { store, workbench, id, ref, path, dataDirectory } = await fixture(t);
  const base = await serve(t, { workbench, dataDirectory });
  const route = base + "/api/goals/" + id;
  const request = (input, headers = {}) => fetch(route + "/progress", {
    method: input ? "POST" : "GET", body: input ? JSON.stringify(input) : undefined,
    headers: { "content-type": "application/json", ...headers }
  });
  assert.equal((await request()).status, 409);
  confirm(store, id, plan);
  const initial = await (await request()).json();
  assert.equal(initial.stage, null);
  assert.deepEqual(initial.stages, plan.stages);
  assert.equal(initial.related[0].start, 12.5);
  const select = { revision: initial.revision, action: "select", stage: 1 };
  assert.equal((await request(select, { origin: "https://other.test" })).status, 403);
  assert.equal((await request({ ...select, stage: -1 })).status, 400);
  assert.equal((await request({ ...select, action: "complete" })).status, 409);
  const selected = await (await request(select)).json();
  assert.equal(selected.stage, 1);
  assert.equal((await request(select)).status, 409);
  store.readingFeedback.setRead(ref.task_id, true);
  assert.deepEqual(workbench.getGoalEvidence(id), { evidence: [], observations: [] });
  assert.deepEqual(workbench.goalProgress.get(id).completed_at, [null, null]);
  const { clips } = await (await fetch(route + "/clips?q=房间底噪")).json();
  assert.equal(clips[0].task_id, ref.task_id);
  const attempt = { action: "record", stage: 1, revision: selected.revision, channel: "wechat",
    text: "我先录了风扇声。\n  对比后发现人声更清楚。", topic: "风扇噪声", request_id: "try-one-1",
    refs: [ref], review: "换房间是否有效？" };
  assert.equal((await request({ ...attempt, refs: [{ ...ref, end: 20 }] })).status, 400);
  assert.equal((await request({ ...attempt, text: " " })).status, 400);
  assert.deepEqual(store.mastery.list(), []);
  const recorded = await (await request(attempt)).json();
  assert.equal(recorded.recent[0].text, attempt.text);
  assert.deepEqual(recorded.recent[0].refs, [ref]);
  assert.equal(recorded.related[0].title, "访谈录音");
  assert.equal(recorded.related[0].text, attempt.topic);
  const matches = await (await fetch(route + "/evidence?q=风扇声%20测试降噪")).json();
  assert.deepEqual(matches.observations, recorded.recent);
  assert.deepEqual((await (await fetch(route + "/evidence?q=毫不相关")).json()).observations, []);
  assert.deepEqual(recorded.recent[0].practice, { channel: "web", stage: 1, stage_title: plan.stages[1].title, review: attempt.review });
  assert.deepEqual(recorded.completed_at, [null, null]);
  assert.equal(recorded.pending[0].text, attempt.review);
  assert.equal((await request(attempt)).status, 200);
  assert.equal((await request({ ...attempt, text: "覆盖历史" })).status, 400);
  const other = openStore(path);
  try {
    const search = createKnowledgeSearch({ store: other, wiki: { names: () => [] } });
    assert.deepEqual(search("风扇声 测试降噪").observations, recorded.recent);
    assert.ok(Number.isFinite(Date.parse(recorded.recent[0].observed_at)));
    assert.deepEqual(other.mastery.list(), recorded.recent);
    const complete = { action: "complete", revision: recorded.revision, stage: 1 };
    const done = await (await request(complete)).json();
    assert.ok(done.completed_at[1]);
    assert.equal(done.completed_at[0], null);
    assert.equal(done.stage, 1);
    assert.equal(other.goalProgress.get(id).stage, 1);
    const reopened = other.goalProgress.update(id, { action: "reopen", stage: 1, revision: done.revision });
    assert.deepEqual(reopened.completed_at, [null, null]);
    const changed = { ...plan, stages: [{ ...plan.stages[1], done_when: "新条件" }] };
    confirm(other, id, changed);
    assert.equal((await request({ ...complete, revision: reopened.revision })).status, 409);
    const reset = await (await request()).json();
    assert.equal(reset.stage, null);
    assert.deepEqual(reset.completed_at, [null]);
    assert.deepEqual(reset.recent, recorded.recent);
  } finally { other.close(); }
});

test("reviews do not rewrite answers or observations and stay private to their goal and workspace", async t => {
  const { store, id, ref, workbench, dataDirectory } = await fixture(t);
  confirm(store, id, plan);
  store.mastery.record({ goal_id: id, kind: "self_report", topic: "混音", text: "我觉得会混音。" });
  store.readingFeedback.saveQuestions(ref.task_id, [{ id: "q", topic: "降噪", prompt: "先录什么？",
    correct_choice: 0, options: ["底噪", "对白"], explanation: "原话明确说明。", evidence: { ...ref, quote: "先录房间底噪" },
    goal_title: plan.title, goal_id: id }]);
  store.readingFeedback.answer(ref.task_id, "q", 1);
  const { pending, revision } = store.goalProgress.get(id);
  assert.deepEqual(pending.map(row => row.reason), ["自述待验证", "首次自测答错"]);
  const review = { action: "review", item: pending[1].item, revision };
  const second = store.goals.save({ title: "另一个目标" });
  confirm(store, second.id, plan);
  assert.throws(() => store.goalProgress.update(second.id, review), /待复核点/);
  assert.equal(store.goalProgress.update(id, review).pending.length, 1);
  assert.equal(workbench.getGoalEvidence(id).evidence[0].correct, false);
  assert.deepEqual(store.goalProgress.update(id, { ...review, action: "undo_review" }).pending, pending);
  const remote = await serve(t, { workbench, dataDirectory, remoteWorkspace: { hasSession: () => false, origin: "https://example.test" } });
  const route = remote + "/api/goals/" + id;
  assert.equal((await fetch(route + "/progress")).status, 401);
  assert.equal((await fetch(route + "/clips?q=降噪")).status, 401);
  assert.equal((await fetch(route + "/progress", { method: "POST", headers: { origin: "https://example.test" } })).status, 401);
});

test("only an explicit owner WeChat message records a practice, deduplicated even after receiver replay", async t => {
  const { id, ref, store, workbench, dataDirectory } = await fixture(t);
  confirm(store, id, plan);
  const { revision } = store.goalProgress.get(id);
  workbench.goalProgress.update(id, { action: "select", stage: 0, revision });
  const text = `记录实践｜改善录音｜底噪｜录了 30 秒。\n空调干扰很小。\n待复核：室外呢？\n片段：/notes/${ref.task_id}/#t=12.5,18.5`;
  async function deliver(key, body = text, extra = {}) {
    const db = new DatabaseSync(":memory:");
    try {
      const sent = [];
      const receiver = createReceiver({ db, dataDirectory, workbench, account: { owner: "owner", bot: "bot" },
        transport: { send: async reply => sent.push(reply) },
        generate: async () => ({ action: "reply", text: "普通对话", ticket: 0, facts: [], continue: false }) });
      receiver.registerWechatCommand("synthetic", { match: /^记录实践/u, handle: () => "不应被插件拦截" }, new AbortController().signal);
      const msg = { message_id: key, message_type: 1, from_user_id: "owner", context_token: "synthetic",
        item_list: [{ type: 1, text_item: { text: body } }], ...extra };
      receiver.accept({ msgs: [msg, msg] });
      await receiver.processOne(undefined, "conversation");
      while (await receiver.deliverOne()) {}
      return sent[0];
    } finally { db.close(); }
  }
  assert.equal(await deliver("foreign", text, { from_user_id: "stranger" }), undefined);
  await deliver("quoted", text, { ref_msg: {} });
  await deliver("chat", "我刚才记录实践，结果很好。");
  assert.equal(store.mastery.list().length, 0);
  assert.match(await deliver("m1"), /已记录/);
  assert.match(await deliver("m1"), /已记录/);
  const [saved] = store.mastery.list();
  assert.equal(saved.text, "录了 30 秒。\n空调干扰很小。");
  assert.deepEqual(saved.refs, [ref]);
  assert.equal(saved.practice.channel, "wechat");
  assert.equal(saved.practice.review, "室外呢？");
  const retrieved = await knowledgeReply({ searchKnowledge: createKnowledgeSearch({ store, wiki: { names: () => [] } }), query: "空调干扰" });
  assert.ok(retrieved.includes(saved.text));
  assert.ok(retrieved.includes(ref.task_id));
  assert.match(retrieved, /\d{2}:\d{2} · 微信 · 实际应用 · 试听录音/);
  assert.match(await deliver("m2", text.replace("18.5", "30")), /区间/);
  assert.match(await deliver("too-long", text + "很长".repeat(3000)), /6000/);
  await saveWechatCapabilities(dataDirectory, { videoLookup: false });
  assert.match(await deliver("no-video"), /已关闭/);
  await saveWechatCapabilities(dataDirectory, { goalLookup: false });
  assert.match(await deliver("m3"), /已关闭/);
  assert.equal(store.mastery.list().length, 1);
  assert.deepEqual(store.goalProgress.get(id).completed_at, [null, null]);
});

test("WeChat goal status follows the chosen stage without inferring completion or disclosing practice", async t => {
  const { id, store, workbench, dataDirectory } = await fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const receiver = createReceiver({ db, dataDirectory, workbench, account: { owner: "owner", bot: "bot" },
    transport: { send: async body => sent.push(body) },
    generate: async () => ({ action: "goals", text: "虚构的阶段", ticket: 0, facts: [], continue: false }) });
  let sequence = 0;
  async function ask() {
    receiver.accept({ msgs: [{ message_id: ++sequence, message_type: 1, from_user_id: "owner", context_token: "synthetic",
      item_list: [{ type: 1, text_item: { text: "我的目标目前在哪个阶段？" } }] }] });
    assert.equal(await receiver.processOne(undefined, "conversation"), true);
    while (await receiver.deliverOne()) {}
    assert.equal(sent.length, 1);
    const body = sent.pop();
    assert.doesNotMatch(body, /虚构的阶段|私密实践|私密疑问|已暂停的目标/);
    return body;
  }
  store.goals.save({ title: "已暂停的目标", active: false });
  const legacy = await ask();
  assert.ok(legacy.includes(plan.title));
  assert.doesNotMatch(legacy, /当前阶段|完成条件/);
  confirm(store, id, plan);
  const initial = await ask();
  assert.match(initial, /当前阶段.*未选择/);
  assert.match(initial, /试听录音 → 测试降噪/);
  assert.doesNotMatch(initial, /完成条件/);
  const update = (action, stage, fields = {}) => store.goalProgress.update(id, {
    revision: store.goalProgress.get(id).revision, action, stage, ...fields
  });
  update("select", 1);
  update("record", 1, { topic: "合成", text: "私密实践", review: "私密疑问", request_id: "wx-status-1" });
  const selected = await ask();
  assert.match(selected, /当前阶段.*测试降噪/);
  assert.match(selected, /完成条件.*比较两次的听感/);
  assert.match(selected, /下一步.*在安静房间录制两次/);
  assert.doesNotMatch(selected, /完成条件.*列出三处噪音/);
  update("complete", 1);
  const completed = await ask();
  assert.match(completed, /当前阶段.*测试降噪.*已完成/);
  assert.match(completed, /下一步.*选择.*试听录音/);
  assert.equal(store.goalProgress.get(id).stage, 1);
  update("select", 0);
  assert.match(await ask(), /完成条件.*列出三处噪音/);
  update("complete", 0);
  assert.match(await ask(), /下一步.*全部阶段.*完成/);
  update("reopen", 0);
  assert.match(await ask(), /下一步.*分别用两种设备试听/);

  for (let i = 1; i <= 4; i++) {
    const title = "合成目标" + i;
    const other = store.goals.save({ title });
    const longText = "试听🎧".repeat(200);
    confirm(store, other.id, { ...plan, title, outcome: longText, stages: [
      { title: "录音" + i + longText, approach: "行动" + i + longText, done_when: "条件" + i + longText }
    ] });
    store.goalProgress.update(other.id, { action: "select", stage: 0, revision: store.goalProgress.get(other.id).revision });
  }
  const multiple = await ask();
  assert.ok(multiple.length <= 2800 && multiple.isWellFormed());
  assert.equal(multiple.match(/下一步/g)?.length, 5);
  for (let i = 1; i <= 4; i++) {
    assert.ok(multiple.includes("条件" + i) && multiple.includes("行动" + i));
  }
  let reads = 0;
  const read = workbench.goalProgress.stageStatus;
  workbench.goalProgress.stageStatus = goalId => {
    reads++;
    if (goalId === id) throw new Error("私密疑问");
    return read(goalId);
  };
  const partial = await ask();
  assert.match(partial, /当前阶段.*暂时无法读取/);
  assert.match(partial, /下一步.*行动1/);
  await saveWechatCapabilities(dataDirectory, { goalLookup: false });
  assert.match(await ask(), /工作台目标查询已关闭/);
  assert.equal(reads, 5);
});

test("existing observations remain intact and long practices outlive unrelated observations", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-old-goals-"));
  const path = join(dataDirectory, "legacy.sqlite");
  const previous = new DatabaseSync(path);
  previous.exec(`CREATE TABLE mastery_observations (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id), topic TEXT NOT NULL,
    kind TEXT NOT NULL, text TEXT NOT NULL, observed_at TEXT NOT NULL, recorded_at TEXT NOT NULL, refs TEXT NOT NULL
  )`);
  const goals = createGoalStore(previous);
  const { id } = goals.save({ title: plan.title });
  confirm({ goals }, id, plan);
  const timestamp = "2026-01-01T00:00:00.000Z";
  previous.prepare("INSERT INTO mastery_observations VALUES (?,?,?,?,?,?,?,?)")
    .run("legacy", id, "旧知识点", "application", "原样保存的实践", timestamp, timestamp, "[]");
  previous.close();
  const store = openStore(path);
  t.after(async () => { store.close(); await rm(dataDirectory, { recursive: true, force: true }); });
  const initial = store.goalProgress.get(id);
  assert.equal(initial.stage, null);
  assert.equal(initial.recent[0].practice, undefined);
  assert.equal(initial.recent[0].observed_at, timestamp);
  const selected = store.goalProgress.update(id, { action: "select", stage: 0, revision: initial.revision });
  const attempt = { action: "record", stage: 0, revision: selected.revision,
    text: "保持原文".repeat(2000), topic: "长记录", request_id: "long-text-1" };
  assert.throws(() => store.goalProgress.update(id, { ...attempt, text: attempt.text + "。" }), /8000/);
  store.goalProgress.update(id, attempt);
  for (let index = 0; index < 101; index++) {
    store.mastery.record({ goal_id: id, kind: "explanation", topic: "话筒", text: String(index) });
  }
  const { recent, completed_at } = store.goalProgress.get(id);
  assert.equal(recent[0].text, attempt.text);
  assert.deepEqual(recent[1], initial.recent[0]);
  assert.deepEqual(completed_at, [null, null]);
  assert.equal(store.mastery.list({ query: "旧知识点" })[0].text, "原样保存的实践");
});
