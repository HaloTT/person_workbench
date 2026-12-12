import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openAgentChat } from "../src/agent/chat.mjs";
import { sharedAgentMemories } from "../src/agent/memory.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { saveWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { openStore } from "../src/submissions/store.mjs";

const action = (action, text = "", facts = []) => ({ action, text, facts, ticket: 0, continue: true });
const webAction = (action, query = "", target = 0) => ({ action, query, target, text: "", sources: [] });
const sentQuestion = input => ({ action: "send", turn: randomUUID(), text: input });
const decision = chat => {
  const turn = chat.turns.at(-1);
  return { action: "confirm", id: chat.id, turn: turn.id, operation: turn.card.id };
};
const args = { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false };
const item = text => ({ type: 1, text_item: { text } });

function fixture(t, workbench, handle, plugins) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "agent-channels-"));
  const db = new DatabaseSync(":memory:");
  const account = { bot: "sample-bot", owner: "sample-owner" };
  const sent = [], calls = [], errors = [];
  workbench.sharedAgentMemories = () => sharedAgentMemories(dataDirectory);
  function generate(prompt, schema, signal, options) {
    const input = JSON.parse(prompt.split("\n").at(-1));
    calls.push(input);
    try {
      assert.ok(options.disableExtraTools);
      const result = handle(input, schema.properties.action?.enum);
      if (result.action) assert.ok(schema.properties.action.enum.includes(result.action), result.action);
      return result;
    } catch (error) { errors.push(error); throw error; }
  }
  const web = openAgentChat({ dataDirectory, workbench, generate, plugins });
  const receiver = createReceiver({ db, account, workbench, dataDirectory, generate,
    urlFor: () => "https://example.org/reading", transport: { send: async text => sent.push(text) } });
  t.after(async () => {
    await web.close();
    db.close();
    rmSync(dataDirectory, { recursive: true, force: true });
    assert.ifError(errors[0]);
  });
  async function send(text, { id = randomUUID(), quoted = false, items } = {}) {
    const message = { message_type: 1, from_user_id: account.owner, message_id: id, context_token: "sample",
      item_list: items ?? [item(text)], ...(quoted && { forward_msg: {} }) };
    receiver.accept({ msgs: [message, message] });
    while (await receiver.processOne()) {}
    while (await receiver.deliverOne()) {}
    assert.ifError(errors[0]);
    return sent.splice(0).join("\n");
  }
  async function ask(text, id) {
    const chat = web.action({ ...sentQuestion(text), id }).chat;
    await setImmediate();
    assert.ifError(errors[0]);
    const result = web.snapshot(chat.id).chat;
    assert.equal(result.turns.at(-1).state, "done", result.turns.at(-1).error);
    return result;
  }
  return { web, receiver, send, ask, calls, settings: patch => saveWechatCapabilities(dataDirectory, patch) };
}

test("both channels read archive dates, verified highlights, goals and practice across multiple lookups", async t => {
  const store = openStore(":memory:");
  const workbench = createWorkbench({ store });
  t.after(() => workbench.close());
  const goal = workbench.saveGoal({ title: "采访剪辑" });
  store.mastery.record({ goal_id: goal.id, topic: "提前入声", kind: "application", text: "试剪过两次", refs: [] });
  for (const [i, title] of ["剪辑方法甲", "剪辑方法乙"].entries()) {
    const id = String(i + 1).repeat(64);
    const source = { id, platform: "upload", title };
    const row = store.registerSource("upload:" + id, source);
    store.markTranscriptReady(row.id, store.claimTranscription(row.id), [{ start: 4, end: 12, text: "提前入声" }]);
    store.saveNote(row.id, { source, title, summary: "采访剪辑", highlights: [{ title: "提前入声", start: 4, end: 12 }] });
  }
  const { send, ask, web } = fixture(t, workbench, input => {
    const { steps, actions, message } = input;
    if (message === "这要练多久？") return action("reply", "半小时。");
    if (message === "还是第二种") {
      assert.match(input.history.at(-3).text, /第二种/);
      return action("reply", "第二种，练提前入声。");
    }
    const plan = actions ? [
      webAction("archive", "本周 剪辑"), webAction("goals"), webAction("practice", "本周", 3), webAction("note", "", 2),
      { ...webAction("reply"), sources: [6], text: "第二种，提前入声。" }
    ] : [
      action("archive", "本周 剪辑"), action("goals"), action("practice", "本周", ["w2.1"]), action("note", "", ["w1.2"]),
      action("reply", "第一种，留白。第二种，提前入声。", ["w4.2"])
    ];
    if (steps.length === 4) {
      assert.match(JSON.stringify(input), /试剪过两次/);
      assert.match(JSON.stringify(input), /提前入声/);
      assert.doesNotMatch(JSON.stringify(input), new RegExp(goal.id));
    }
    return plan[steps.length];
  });
  const text = "最近存的剪辑视频里，哪些方法值得我学？";
  assert.match(await send(text), /第二种.*提前入声[\s\S]*0:04–0:12/);
  await send("这要练多久？");
  assert.match(await send("还是第二种"), /提前入声/);
  const chat = await ask(text);
  assert.equal(chat.turns[0].sources[0].start, 4);
  assert.equal(web.snapshot(chat.id).chat.turns.length, 1);
});

test("only the chosen web conversation transfers, without unrelated chats, private preferences, grants or proposals", async t => {
  const tool = { id: "demo/write", plugin: "demo", version: "v1", effect: "write",
    description: "设置示例提醒", inputSchema: args };
  const writes = [];
  const plugins = { list: () => [tool], execute: request => {
    writes.push(request.id);
    return { ok: true, text: "已创建一条提醒" };
  } };
  const { send, ask, web, receiver, settings } = fixture(t, {}, (input, actions) => {
    if (input.actions) {
      if (input.message === "设置示例提醒") return { ...webAction("tool:0"), args: { name: "私有草案" } };
      return { ...webAction("reply"), text: "前文：" + input.message };
    }
    if (input.handoff) {
      assert.doesNotMatch(JSON.stringify(input), /无关的演出|私有草案|私密偏好|设置示例提醒/);
      assert.match(JSON.stringify(input), /先给结论/);
      assert.equal(input.handoff.exchanges.length, 1);
      assert.deepEqual(input.history, []);
      assert.ok(!actions.includes("tool:demo/write"));
      return action("reply", input.handoff.exchanges[0].answer);
    }
    if (!actions.includes("tool:demo/write")) return action("reply", "只讨论");
    return input.steps.length ? action("reply") : { ...action("tool:demo/write"), args: { name: "示例" } };
  }, plugins);
  receiver.registerWechatAgentTool("demo", { name: "write", description: "提醒", inputSchema: args, effect: "write",
    handle({ id }) { writes.push(id); return { ok: true, text: "已创建微信提醒" }; } }, new AbortController().signal);
  const [plugin] = web.snapshot().plugins;
  web.action({ action: "pluginGrant", value: { ...plugin, enabled: true } });
  const save = text => web.action({ action: "memorySave", value: { text } }).memories[0];
  save("私密偏好");
  web.action({ action: "memoryShare", value: { id: save("先给结论").id, shared: true } });
  const chat = await ask("提前入声");
  const pending = await ask("设置示例提醒", chat.id);
  await ask("无关的演出");
  await settings({ pluginTools: false });
  assert.match(await send("继续网页对话《提前入声》，再讲讲"), /前文：提前入声/);
  assert.equal(web.snapshot(chat.id).chat.turns.length, 2);
  assert.equal(writes.length, 0);
  web.action(decision(pending));
  web.action(decision(pending));
  await setImmediate();
  assert.equal(writes.length, 1);
  await settings({ pluginTools: true });
  assert.match(await send("先说说怎么改，别真的改"), /只讨论/);
  assert.match(await send("设置提醒", { quoted: true }), /只讨论/);
  assert.match(await send("设置提醒", { id: "direct" }), /已创建微信提醒/);
  assert.equal(await send("设置提醒", { id: "direct" }), "");
  assert.equal(new Set(writes).size, 2);
  assert.equal(writes.length, 2);
  await ask("提前入声");
  assert.match(await send("继续网页对话《提前入声》"), /多段/);
  await settings({ conversationHistory: false });
  assert.match(await send("继续网页对话《提前入声》"), /先开启/);
});

test("video instructions survive intake and do not fabricate a second time range on either channel", async t => {
  const task = { task_id: randomUUID(), status: "complete", source: { title: "合成剪辑" } };
  let submissions = 0;
  const workbench = {
    submitVideo() { submissions++; return task; },
    getVideoTask() { return task; },
    readArchivedNote() { return { title: "合成剪辑", highlights: [{ title: "先剪开头", startSeconds: 6, endSeconds: 10 }] }; }
  };
  const { send, ask, web } = fixture(t, workbench, input => {
    if (input.actions) return webAction("submit");
    if (input.message) return action("reply", "收到引用");
    assert.match(input.request, /只找怎么剪开头/);
    assert.doesNotMatch(input.request, /https/);
    return { answer: "提前入声", sources: [1, 1, 119] };
  });
  const link = "https://v.douyin.com/sample/";
  const request = "只找怎么剪开头，给我两处时间码";
  const result = await send("", { items: [item(link), item(request)] });
  assert.match(result, /已收到投递[\s\S]*附带要求[\s\S]*0:06–0:10[\s\S]*只核实到 1 处/);
  await send(link, { quoted: true });
  assert.equal(submissions, 1);
  const chat = await ask(link + " " + request);
  assert.match(chat.turns[0].card.detail, /只找怎么剪开头/);
  assert.equal(submissions, 1);
  web.action(decision(chat));
  await setImmediate();
  const [job] = web.snapshot(chat.id).jobs;
  assert.equal(job.state, "done");
  assert.match(job.result, /0:06–0:10[\s\S]*只核实到 1 处/);
  assert.equal(submissions, 2);
});

test("retry checks live states, skips successes and in-progress items and reports failures", async t => {
  const tasks = ["complete", "failed", "transcribing", "failed"].map((status, i) =>
    ({ status, task_id: randomUUID(), label: "示例" + i }));
  const calls = [];
  const { send, ask, web } = fixture(t, {
    listTasks: () => tasks,
    retryTask(id) {
      calls.push(id);
      return { status: id === tasks[1].task_id ? "queued" : "failed" };
    }
  }, input => input.actions ? (input.steps.length ? { ...webAction("retry"), sources: [1, 2, 3, 4] } : webAction("tasks")) :
    [action("tasks"), action("retry", "", tasks.map((_, i) => "w1." + (i + 1))), action("reply")][input.steps.length]);
  const result = await send("刚才那批，没弄好的再试一下，做完的别动");
  assert.deepEqual(calls, [tasks[1].task_id, tasks[3].task_id]);
  const chat = await ask("刚才那批，没弄好的再试一下，做完的别动");
  const first = decision(chat);
  const [other] = chat.turns[0].card.others;
  assert.match(chat.turns[0].answer, /已完成/);
  assert.equal(calls.length, 2);
  web.action(first);
  web.action(first);
  await setImmediate();
  assert.equal(calls.length, 3);
  tasks[3].status = "complete";
  web.action({ ...first, operation: other.id });
  await setImmediate();
  assert.equal(calls.length, 3);
  const { card } = web.snapshot(chat.id).chat.turns[0];
  assert.equal(card.state, "done");
  assert.equal(card.others[0].state, "failed");
  assert.match(result, /示例0已完成[\s\S]*示例1已受理[\s\S]*示例2未处于失败[\s\S]*示例3未能/);
});

test("sensitive writes require a delivered, current and single-use WeChat confirmation", async t => {
  const calls = [];
  const { send, receiver, settings } = fixture(t, {}, () =>
    ({ ...action("tool:demo/remove"), args: { name: "合成项" } }));
  receiver.registerWechatAgentTool("demo", { name: "remove", inputSchema: args, effect: "write", description: "删除合成项",
    handle({ id }) { calls.push(id); return { ok: true, text: "已删除合成项" }; } }, new AbortController().signal);
  assert.match(await send("删除合成项"), /确认操作 #1/);
  assert.equal(calls.length, 0);
  await settings({ pluginTools: false });
  assert.match(await send("确认操作 #1"), /权限或工具已变更/);
  await settings({ pluginTools: true });
  assert.match(await send("删除合成项"), /确认操作 #3/);
  assert.match(await send("确认操作 #3"), /已删除合成项/);
  assert.match(await send("确认操作 #3"), /没有可确认/);
  assert.equal(calls.length, 1);
});

test("a failed group lookup allows a second source, then a narrower follow-up in the same conversation", async t => {
  const visits = [];
  const { send, receiver } = fixture(t, {}, ({ message, steps, history }) => {
    if (message === "那就只比前三天") {
      assert.match(history.at(-2).text, /甲组和乙组/);
      assert.match(history.at(-1).text, /12月1日|11月30日/);
      return action("reply", "按11月30日至12月2日比较甲组和乙组。");
    }
    if (steps.length < 3) return { ...action(steps.length < 2 ? "tool:demo/primary" : "tool:demo/backup"),
      args: { name: steps.length ? "乙组" : "甲组" } };
    assert.equal(steps[1].ok, false);
    assert.equal(steps[2].ok, true);
    return action("reply", "甲组和乙组仅11月30日至12月2日可比，无法覆盖整周。");
  });
  for (const name of ["primary", "backup"]) receiver.registerWechatAgentTool("demo", {
    name, inputSchema: args, description: "查练习", handle({ args }) {
      visits.push(name + "/" + args.name);
      if (name === "primary" && args.name === "乙组") throw new Error("synthetic timeout");
      return "11月30日至12月2日";
    }
  }, new AbortController().signal);
  assert.match(await send("对比上周甲组和乙组的练习"), /无法覆盖整周/);
  assert.match(await send("那就只比前三天"), /甲组和乙组/);
  assert.deepEqual(visits, ["primary/甲组", "primary/乙组", "backup/乙组"]);
});
