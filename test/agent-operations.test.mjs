import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openAgentChat } from "../src/agent/chat.mjs";
import { sharedAgentMemories } from "../src/agent/memory.mjs";
import { createGoalStore } from "../src/knowledge/goals.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { interpretWechatMessage } from "../src/entries/wechat/conversation.mjs";
import { defaultWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";

const call = (action, query = "", target = 0) => ({ action, query, target, text: "", sources: [] });
const reply = (text, sources = []) => ({ ...call("reply"), text, sources });
const last = snapshot => snapshot.chat.turns.at(-1);
const decision = ({ chat }, action = "confirm") => {
  const turn = chat.turns.at(-1);
  return { action, id: chat.id, turn: turn.id, operation: turn.card.id };
};

async function fixture(t, model, options = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-operations-"));
  const db = new DatabaseSync(":memory:");
  const goals = createGoalStore(db);
  const inputs = [];
  const chat = openAgentChat({ dataDirectory, workbench: { listGoals: goals.list, saveGoal: goals.save },
    generate(prompt) {
      const input = JSON.parse(prompt.split("\n").at(-1));
      inputs.push(input);
      return model(input);
    },
    planner: async () => { throw new Error("unexpected developer request"); },
    runAssistant: async () => { throw new Error("unexpected background task"); },
    ...options });
  t.after(async () => {
    await chat.close();
    db.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  async function send(text, fields = {}) {
    const { id } = chat.action({ action: "send", turn: randomUUID(), text, ...fields }).chat;
    await setImmediate();
    const snapshot = chat.snapshot(id);
    assert.equal(last(snapshot).state, "done", last(snapshot).error);
    return snapshot;
  }
  return { chat, goals, send, inputs, dataDirectory };
}

test("a confirmation belongs to one chat, turn and proposal and always uses the server-side payload once", async t => {
  const { chat, send, goals, inputs } = await fixture(t, input =>
    input.actions.includes("goal_create") ? call("goal_create", "采访剪辑") : reply("仅讨论"));
  const first = await send("新增采访剪辑目标");
  const other = await send("另一个窗口", { operations: false });
  assert.ok(!inputs.at(-1).actions.includes("goal_create"));
  assert.equal(last(first).card.state, "pending");
  assert.equal(last(first).card.payload, undefined);
  assert.match(last(first).card.detail, /采访剪辑/);
  const confirm = decision(first);
  for (const bad of [{ id: other.chat.id }, { turn: last(other).id }, { operation: randomUUID() }]) {
    assert.throws(() => chat.action({ ...confirm, ...bad }), { statusCode: 404 });
  }
  assert.deepEqual(goals.list(), []);
  chat.action({ ...confirm, payload: { title: "伪造目标" }, value: "未确认的改动" });
  chat.action(confirm);
  await setImmediate();
  assert.equal(last(chat.action(confirm)).card.state, "done");
  assert.deepEqual(goals.list().map(g => g.title), ["采访剪辑"]);
});

test("an expired proposal is visibly closed and cannot be replayed", async t => {
  const { chat, send, goals, dataDirectory } = await fixture(t, () => call("goal_create", "合成目标"));
  const pending = await send("请增加目标");
  const db = new DatabaseSync(join(dataDirectory, "agent.sqlite"));
  try { db.prepare("UPDATE agent_operations SET created=0 WHERE id=?").run(last(pending).card.id); }
  finally { db.close(); }
  assert.equal(last(chat.snapshot(pending.chat.id)).card.state, "expired");
  assert.throws(() => chat.action(decision(pending)), { statusCode: 409 });
  assert.deepEqual(goals.list(), []);
});

test("cancellation and a changed target invalidate a proposed goal update", async t => {
  const { chat, goals, send } = await fixture(t, () => call("goal_pause", "", 1));
  const goal = goals.save({ title: "采访" });
  const ask = () => send("请暂停该目标", { context: [{ type: "goal", id: goal.id, title: "采访" }] });
  const cancelled = await ask();
  chat.action(decision(cancelled, "cancel"));
  assert.equal(last(chat.action(decision(cancelled))).card.state, "cancelled");
  const stale = await ask();
  goals.save({ title: "新标题" }, goal.id);
  chat.action(decision(stale));
  await setImmediate();
  assert.equal(last(chat.snapshot(stale.chat.id)).card.state, "failed");
  assert.equal(goals.get(goal.id).active, true);
  chat.action(decision(await ask()));
  await setImmediate();
  assert.equal(goals.get(goal.id).active, false);
});

test("long-term memory requires confirmation, respects the current turn and shares with WeChat only by opt-in", async t => {
  const text = "偏好短句";
  const { chat, send, inputs, dataDirectory } = await fixture(t, ({ message }) =>
    message === "请记住我的偏好" ? call("remember", text) : reply("收到"));
  const pending = await send("请记住我的偏好");
  assert.deepEqual(pending.memories, []);
  chat.action(decision(pending));
  await setImmediate();
  const another = await send("新话题");
  const [{ id }] = another.memories;
  assert.deepEqual(inputs.at(-1).preferences, [{ category: "偏好", text }]);
  assert.deepEqual(sharedAgentMemories(dataDirectory), []);
  const share = shared => chat.action({ action: "memoryShare", value: { id, shared } });
  share(true);
  assert.deepEqual(sharedAgentMemories(dataDirectory).map(item => item.text), [text]);
  async function preferences(direct, conversationHistory) {
    let input;
    await interpretWechatMessage({ text: "你好", direct, capabilities: { ...defaultWechatCapabilities, conversationHistory },
      workbench: { sharedAgentMemories: () => sharedAgentMemories(dataDirectory) },
      generate: async prompt => {
        input = JSON.parse(prompt.split("\n").at(-1));
        return { action: "reply", text: "你好", ticket: 0 };
      } });
    return input.preferences;
  }
  assert.deepEqual((await preferences(true, true)).map(item => item.text), [text]);
  assert.equal(await preferences(false, true), undefined);
  assert.equal(await preferences(true, false), undefined);
  share(false);
  assert.deepEqual(sharedAgentMemories(dataDirectory), []);
  await send("独立问题", { id: another.chat.id, memory: false, history: false });
  assert.deepEqual(inputs.at(-1).history, []);
  assert.ok(!inputs.at(-1).actions.includes("remember"));
  assert.doesNotMatch(JSON.stringify(inputs.at(-1)), /偏好短句/);
  assert.deepEqual(chat.action({ action: "memoryDelete", value: { id } }).memories, []);
});

test("a development clarification does not enqueue work and a confirmed plan creates one observable job", async t => {
  const calls = [];
  const { chat, send } = await fixture(t, () => reply("讨论"), {
    planner: async ({ history }) => history.length ? "添加首页入口，核对窄屏" : { question: "哪个页面？" },
    runAssistant: async request => { calls.push(request); return "已生成独立草案"; }
  });
  const question = await send("新增入口", { mode: "development" });
  assert.equal(last(question).answer, "哪个页面？");
  assert.equal(last(question).card, undefined);
  const proposal = await send("首页", { id: question.chat.id, mode: "development" });
  assert.match(last(proposal).card.detail, /添加首页入口/);
  assert.deepEqual(proposal.jobs, []);
  const confirm = decision(proposal);
  chat.action(confirm);
  chat.action(confirm);
  await setImmediate();
  const snapshot = chat.snapshot(confirm.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "development");
  assert.match(calls[0].text, /已确认的开发方案[\s\S]*核对窄屏/);
  assert.equal(snapshot.jobs.length, 1);
  const [job] = snapshot.jobs;
  assert.equal(job.chat, confirm.id);
  assert.equal(job.id, confirm.operation);
  assert.equal(job.state, "done");
  assert.equal(job.result, "已生成独立草案");
  const other = await send("其他对话");
  assert.throws(() => chat.action({ action: "jobResume", id: other.chat.id, value: job.id }), { statusCode: 400 });
  assert.deepEqual(chat.action({ action: "delete", id: confirm.id }).jobs, []);
});

test("only granted plugin reads run directly and pending writes recheck authorization at confirmation", async t => {
  const inputSchema = { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false };
  const tools = ["read", "write"].map(effect => ({
    id: "demo/" + effect, plugin: "demo", description: "示例操作", version: "1", effect, inputSchema
  }));
  const calls = [];
  const plugins = { list: () => tools, execute: async request => {
    calls.push(request);
    return { ok: true, text: "示例结果" };
  } };
  const { chat, send, inputs } = await fixture(t, input => {
    if (!input.plugins || input.steps.length) return reply("回答", input.sources.map(item => item.id));
    return { ...call(input.message === "查询" ? "tool:0" : "tool:1"), args: { name: "示例" } };
  }, { plugins });
  const before = await send("查询");
  assert.equal(inputs.at(-1).plugins, undefined);
  const [plugin] = before.plugins;
  const grant = enabled => chat.action({ action: "pluginGrant", value: { ...plugin, enabled } });
  grant(true);
  const lookup = await send("查询", { operations: false });
  assert.equal(last(lookup).card, undefined);
  assert.deepEqual(inputs.at(-1).plugins.map(item => item.effect), ["read"]);
  assert.equal(inputs.at(-1).sources[0].result, "示例结果");
  const revoked = await send("写入");
  grant(false);
  chat.action(decision(revoked));
  await setImmediate();
  assert.equal(last(chat.snapshot(revoked.chat.id)).card.state, "failed");
  grant(true);
  const write = decision(await send("写入"));
  assert.equal(calls.length, 1);
  chat.action({ ...write, args: { name: "篡改" } });
  chat.action(write);
  await setImmediate();
  assert.deepEqual(calls.map(item => item.tool.effect), ["read", "write"]);
  assert.equal(calls[1].args.name, "示例");
  const online = tools.splice(0);
  assert.ok(chat.snapshot().plugins[0].offline);
  assert.throws(() => grant(true), { statusCode: 400 });
  grant(false);
  assert.deepEqual(chat.snapshot().plugins, []);
  tools.push(...online);
  assert.equal(chat.snapshot().plugins[0].enabled, false);
  grant(true);
  tools[0].version = "2";
  assert.equal(chat.snapshot().plugins[0].enabled, false);
  assert.throws(() => grant(true), { statusCode: 400 });
});

test("an explicit chat reference supplies only the selected exchange and rejects deleted history", async t => {
  const { chat, send, inputs } = await fixture(t, () => reply("回顾完成"));
  const entry = { ticket: 7, text: "现场录音", reply: "记录底噪样本" };
  const { id } = chat.importWechat(entry).chat;
  assert.equal(chat.importWechat(entry).chat.id, id);
  const unrelated = await send("无关内容");
  assert.doesNotMatch(JSON.stringify(inputs.at(-1)), /记录底噪样本/);
  const context = [{ type: "chat", id, title: "自填标题" }];
  await send("回顾", { context, id: unrelated.chat.id, history: false });
  const lastInput = JSON.stringify(inputs.at(-1));
  assert.match(lastInput, /记录底噪样本/);
  assert.doesNotMatch(lastInput, /无关内容|自填标题/);
  chat.action({ action: "delete", id });
  assert.throws(() => chat.action({ action: "send", turn: randomUUID(), text: "再看", context }), { statusCode: 400 });
});

test("saving a reply to the Wiki uses only the original server citations once", async t => {
  const task = randomUUID();
  const saved = [];
  const workbench = {
    readArchivedNote: () => ({ title: "采访", summary: "采样", highlights: [
      { title: "留出环境音", startSeconds: 4.25, endSeconds: 10 }
    ] }),
    rememberKnowledgeAnswer: value => saved.push(value)
  };
  const { chat, send } = await fixture(t, ({ sources }) => reply("留出环境音。", sources.map(row => row.id)), { workbench });
  const plain = await send("自由讨论");
  const save = snapshot => chat.action({ action: "saveAnswer", id: snapshot.chat.id,
    turn: last(snapshot).id, refs: [{ task_id: randomUUID(), start: 1, end: 2 }] });
  assert.throws(() => save(plain), { statusCode: 400 });
  const cited = await send("这段讲了什么？", { context: [{ type: "task", id: task, title: "采访" }] });
  assert.deepEqual(saved, []);
  assert.equal(last(save(cited)).saved, true);
  save(cited);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].messageId, last(cited).id);
  assert.equal(saved[0].channel, "agent");
  assert.deepEqual(saved[0].refs, [{ task_id: task, start: 4.25, end: 10 }]);
});

test("knowledge lookup can find a previous answer with verified original sources", async t => {
  const id = randomUUID();
  const workbench = { searchKnowledge: () => ({ questions: [
    { page: "采访", question: "如何采样", answer: "保留环境声", refs: [{ task_id: id, start: 4, end: 12 }] },
    { page: "采访", question: "缺少原始来源", answer: "不应引用", refs: [] }
  ] }) };
  const { send, inputs } = await fixture(t, input => input.steps.length ? reply("查到了", [1]) : call("knowledge", "采样"), { workbench });
  const result = await send("查找之前的采样问答");
  assert.equal(inputs.at(-1).sources.length, 1);
  assert.equal(inputs.at(-1).sources[0].previousAnswer, "保留环境声");
  assert.equal(last(result).sources[0].href, "/notes/" + id + "/#t=4");
});

test("a saved Agent answer round-trips through the Wiki with the original passage and remains searchable", async t => {
  const workbench = {};
  const { chat, dataDirectory, send, inputs } = await fixture(t, ({ message, steps }) =>
    steps.length ? reply("准备一段静音样本。", [1]) : call("knowledge", message), { workbench });
  const store = openStore(":memory:");
  t.after(() => store.close());
  const wiki = createKnowledgeWiki({ dataDirectory, store });
  const article = await wiki.transfer.importSource({ title: "录音说明", text: "采访前先采集底噪。" });
  workbench.searchKnowledge = createKnowledgeSearch({ store, wiki });
  workbench.rememberKnowledgeAnswer = wiki.rememberAnswer;
  workbench.agentWikiPage = wiki.read;
  const answer = await send("采集底噪");
  const turn = last(answer).id;
  chat.action({ action: "saveAnswer", id: answer.chat.id, turn });
  const [name] = wiki.names();
  assert.match(name, /^Agent问答-/);
  const [question] = wiki.read(name).questions;
  assert.equal(question.refs[0].task_id, article.id);
  assert.ok(question.refs[0].digest);
  await send("静音样本");
  assert.equal(inputs.at(-1).sources[0].previousAnswer, "准备一段静音样本。");
  await send("回顾", { context: [{ type: "wiki", id: name, title: name }] });
  assert.match(inputs.at(-1).sources[0].excerpt, /静音样本/);
});

test("an older note can be renamed after confirmation even if absent from recent tasks", async t => {
  const id = randomUUID();
  const changes = [];
  const workbench = {
    readArchivedNote: task => task === id && { title: "旧标题" },
    listTasks: () => [],
    renameVideoNote: (...args) => changes.push(args)
  };
  const { chat, send } = await fixture(t, () => call("note_rename", "采访练习", 1), { workbench });
  const pending = await send("改名为采访练习", { context: [{ type: "task", id, title: "旧标题" }] });
  assert.equal(changes.length, 0);
  chat.action(decision(pending));
  await setImmediate();
  assert.deepEqual(changes, [[id, "采访练习"]]);
});

test("a video submission reports resolution and retry failures instead of a success receipt", async t => {
  let submitted;
  const workbench = { submitVideo: () => submitted };
  const { chat, send } = await fixture(t, () => call("submit"), { workbench });
  for (submitted of [{ status: "failed" }, { status: "complete", retry_error: {} }, { status: "complete" }]) {
    const pending = await send("投递合成视频 https://youtu.be/abcdefghijk");
    chat.action(decision(pending));
    await setImmediate();
    assert.equal(last(chat.snapshot(pending.chat.id)).card.state, submitted.retry_error || submitted.status === "failed" ? "failed" : "done");
  }
});
