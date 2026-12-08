import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

const account = { bot: "synthetic-bot", owner: "synthetic-owner" };
const textItem = text => ({ type: 1, text_item: { text } });
const inbound = (message_id, item_list, extra = {}) => ({ message_id, item_list, message_type: 1,
  from_user_id: account.owner, to_user_id: account.bot, context_token: "synthetic-context", ...extra });

function setup(t, generate = async () => ({ action:"reply", text:"普通对话" }), searchWeb) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const open = () => createReceiver({ db, account, workbench: {}, dataDirectory: ".",
    proposeDevelopment: async () => ({ question: "具体要调整哪个合成示例？" }),
    transport: { send: async body => sent.push(body), sendImage:async ({filename}) => sent.push(filename),
      sendFile:async ({filename}) => sent.push(filename) }, generate, searchWeb });
  return { open, db, sent };
}

test("the documented plugin receives an original owner message, and reserved or quoted inputs follow their existing routes", async t => {
  const { open, db, sent } = setup(t);
  const receiver = open();
  const directory = await mkdtemp(join(tmpdir(), "example-wechat-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "plugins.json");
  await writeFile(file, JSON.stringify({ plugins: [{ id: "example", module:
    fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url)) }] }));
  const stop = await startConfiguredPlugins({ file, notify: () => {}, registerWechatCommand: receiver.registerWechatCommand });
  t.after(stop);
  const item = textItem("查看合成示例状态");
  const original = inbound("a", [item]);
  receiver.accept({ msgs: [
    inbound("b", [item], { from_user_id: "someone-else" }), inbound("c", [item], { group_id: "group" }),
    inbound("d", [item], { to_user_id: "other-bot" }), original, original,
    inbound("e", [{ ...item, ref_msg: {} }]), inbound("f", [item], { forward_msg: {} }),
    inbound("g", [item, { type: 4 }]), inbound("h", [item, textItem("另一条消息")]),
    inbound("i", [textItem("查结果 1")]), inbound("j", [textItem("工作台登录")]),
    inbound("k", [textItem("开发：查看合成示例状态")]),
  ] });
  assert.deepEqual(db.prepare("SELECT kind FROM inbox ORDER BY ticket").all().map(row => row.kind),
    ["plugin-command", "conversation", "conversation", "media", "conversation", "query", "workspace-login", "development-plan"]);
  while (await receiver.processOne(undefined, "conversation")) {}
  while (await receiver.deliverOne()) {}
  assert.equal(sent.filter(text => text === "合成示例已启用。").length, 1);
  assert.equal(sent.filter(text => text === "普通对话").length, 3);
  await stop();
  receiver.accept({ msgs: [inbound("after-stop", [item])] });
  assert.equal(db.prepare("SELECT kind FROM inbox ORDER BY ticket DESC LIMIT 1").get().kind, "conversation");
});

test("one original plugin command replies with two PNGs, no text, even after replay", async t => {
  const {open,db,sent}=setup(t);
  const png=Buffer.from("89504e470d0a1a0a","hex");
  const register = receiver => receiver.registerWechatCommand("charts",{
    match:/^合成分时图$/u,
    handle:() => ({images:["合成一.png","合成二.png"].map(filename=>({filename,mimeType:"image/png",bytes:png}))}),
  },new AbortController().signal);
  let receiver=open();
  register(receiver);
  const message=inbound("charts",[textItem("合成分时图")]);
  receiver.accept({msgs:[message,message]});
  await receiver.processOne();
  await receiver.deliverOne();
  receiver=open();
  register(receiver);
  receiver.accept({msgs:[message]});
  assert.equal(await receiver.processOne(),false);
  while (await receiver.deliverOne()) {}
  assert.deepEqual(sent,["合成一.png","合成二.png"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox WHERE state='sent'").get().n,2);
});

test("an opted-in plugin handles natural requests using only the original owner message", async t => {
  const text = "把合成测试标的加入关注名单";
  const calls = [];
  const action = "command:example";
  const { open, sent } = setup(t, (_prompt, _schema, _signal, { fallbackSchema }) => {
    assert.ok(!fallbackSchema.properties.action.enum.includes(action));
    return { action, text: "模型改写的文字不能写入", ticket: 0, facts: [] };
  });
  const receiver = open();
  receiver.registerWechatCommand("example", { match: /^查看示例$/u, description: "管理合成测试关注名单",
    handle(request) { calls.push(request.text); return "已加入关注名单。"; } }, new AbortController().signal);
  const request = inbound("natural", [textItem(text)]);
  receiver.accept({ msgs: [request, request, inbound("quoted", [{ ...textItem(text), ref_msg: {} }])] });
  while (await receiver.processOne(undefined, "conversation")) {}
  while (await receiver.deliverOne()) {}
  assert.deepEqual(calls, [text]);
  assert.equal(sent[0], "已加入关注名单。");
});

test("matching a plugin does not bypass the Agent's decision to answer or execute", async t => {
  const question = "合成甲突破日内高点的提醒是怎么算的？";
  const request = "合成甲和合成乙突破日内高点的时候提醒我";
  const calls = [];
  const { open, db, sent } = setup(t, prompt => {
    assert.match(prompt, /"matchesText":true/u);
    const { message } = JSON.parse(prompt.split("\n").at(-1));
    return message === request ? { action: "command:example" } : { action: "reply", text: "以上一笔已观察到的日内高点为基准。" };
  });
  const receiver = open();
  receiver.registerWechatCommand("example", { match: /提醒/u, description: "支持多个标的的日内高点提醒。",
    handle({ text }) { calls.push(text); return "已开启合成甲和合成乙的提醒。"; },
  }, new AbortController().signal);
  receiver.accept({ msgs: [inbound("question", [textItem(question)]), inbound("request", [textItem(request)])] });
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox WHERE kind='conversation'").get().n, 2);
  while (await receiver.processOne(undefined, "conversation")) {}
  while (await receiver.deliverOne()) {}
  assert.deepEqual(calls, [request]);
  assert.deepEqual(sent, ["以上一笔已观察到的日内高点为基准。", "已开启合成甲和合成乙的提醒。"]);
});

test("the Agent can keep a completed write, look up a second target, and retry it with verified data", async t => {
  const text = "合成甲和合成乙突破日内高点的时候提醒我";
  const action = "tool:example/alert";
  const script = [
    { action, text: "合成甲" },
    { action, text: "合成乙" },
    { action: "web_search", text: "合成乙 证券代码", continue: true },
    { action, text: "合成乙 代码002" },
    { action: "reply", text: "" },
  ];
  const calls = [];
  const { open, db, sent } = setup(t, (prompt, schema, _signal, { fallbackSchema }) => {
    const { steps } = JSON.parse(prompt.split("\n").at(-1));
    const index = steps.length;
    assert.ok(schema.properties.action.enum.includes(action));
    assert.ok(!fallbackSchema.properties.action.enum.includes(action));
    if (index >= 1) assert.equal(steps[0].ok, true);
    if (index >= 2) assert.equal(steps[1].ok, false);
    if (index >= 3) assert.match(steps[2].text, /代码002/u);
    return script[index];
  }, async query => {
    assert.equal(query, "合成乙 证券代码");
    return "公开证券名录显示合成乙的代码002。";
  });
  const receiver = open();
  receiver.registerWechatAgentTool("example", { name: "alert", effect: "write", description: "为指定证券添加提醒。",
    handle(request) {
      assert.equal(request.originalText, text);
      calls.push({ id: request.id, text: request.text });
      const operationKey = request.text.split(" ")[0];
      return request.text === "合成乙" ? { ok: false, text: "合成乙的名称查询暂时无结果。", operationKey }
        : { ok: true, text: "已创建提醒：" + request.text, operationKey };
    },
  }, new AbortController().signal);
  const input = inbound("multi-step", [textItem(text)]);
  receiver.accept({ msgs: [input, input] });
  assert.equal(await receiver.processOne(undefined, "conversation"), true);
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
  await receiver.deliverOne();
  assert.deepEqual(calls.map(call => call.text), ["合成甲", "合成乙", "合成乙 代码002"]);
  assert.equal(new Set(calls.map(call => call.id)).size, 3);
  assert.match(sent[0], /已创建提醒：合成甲[\s\S]*已创建提醒：合成乙 代码002/u);
  assert.doesNotMatch(sent[0], /暂时无结果/u);
  assert.equal(db.prepare("SELECT count(*) AS n FROM wechat_agent_steps").get().n, 0);
});

test("an interrupted multi-step conversation replays only the unfinished write with the same id", async t => {
  const action = "tool:example/alert";
  const { open, sent } = setup(t, prompt => {
    const { steps } = JSON.parse(prompt.split("\n").at(-1));
    return steps.length === 2 ? { action: "reply", text: "" }
      : { action, text: steps.length ? "合成乙" : "合成甲" };
  });
  const calls = [];
  const firstRun = new AbortController();
  const started = Promise.withResolvers();
  function install(receiver, interrupt) {
    receiver.registerWechatAgentTool("example", { name: "alert", effect: "write", description: "为指定证券添加提醒。",
      async handle({ text, id, signal }) {
        calls.push([text, id]);
        if (interrupt && text === "合成乙") {
          started.resolve();
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return { ok: true, text: "已创建提醒：" + text };
      },
    }, new AbortController().signal);
  }
  let receiver = open();
  install(receiver, true);
  const input = inbound("interrupted-multi-step", [textItem("给合成甲和合成乙设提醒")]);
  receiver.accept({ msgs: [input] });
  const running = receiver.processOne(firstRun.signal, "conversation");
  await started.promise;
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
  firstRun.abort();
  await assert.rejects(running, { name: "AbortError" });
  receiver = open();
  install(receiver, false);
  receiver.accept({ msgs: [input] });
  assert.equal(await receiver.processOne(undefined, "conversation"), true);
  await receiver.deliverOne();
  assert.deepEqual(calls.map(call => call[0]), ["合成甲", "合成乙", "合成乙"]);
  assert.equal(calls[1][1], calls[2][1]);
  assert.match(sent[0], /已创建提醒：合成甲[\s\S]*已创建提醒：合成乙/u);
});

test("the conversation agent can select any registered read-only tool and relay its original result", async t => {
  const pending = [
    { action:"tool:finance/intraday", text:"合成甲", ticket:0, facts:[] },
    { action:"tool:finance/intraday", text:"合成乙", ticket:0, facts:[] },
    { action:"tool:records/export", text:"合成清单", ticket:0, facts:[] },
    { action:"tool:finance/intraday", text:"不应调用", ticket:0, facts:[] },
  ];
  const {open,db,sent}=setup(t,async (prompt,schema) => {
    const payload=JSON.parse(prompt.split("\n").at(-1));
    const upcoming=pending.shift();
    const actions=schema.properties.action.enum;
    if (payload.message==="同样给乙一张") assert.ok(payload.history.some(turn=>turn.text==="把甲的走势做成图片给我"));
    if (payload.message==="引用的查询") assert.ok(!actions.some(action=>action.startsWith("tool:")));
    else assert.ok(actions.includes(upcoming.action));
    return upcoming;
  });
  const receiver=open();
  const signal=new AbortController().signal;
  const calls=[];
  const png=Buffer.from("89504e470d0a1a0a","hex");
  receiver.registerWechatAgentTool("finance",{
    name:"intraday", description:"获取当前走势图图片。",
    handle({text}) { calls.push(text); return {images:[{filename:text+".png",mimeType:"image/png",bytes:png}]}; },
  },signal);
  receiver.registerWechatAgentTool("records",{
    name:"export", description:"返回只读清单文件。",
    handle({text}) { calls.push(text); return {files:[{filename:"合成清单.csv",bytes:Buffer.from("示例\n一")}],text:"已导出。"}; },
  },signal);
  for (const [index,text] of ["把甲的走势做成图片给我","同样给乙一张","把清单导出为文件","引用的查询"].entries()) {
    receiver.accept({msgs:[inbound("agent-" + index,[textItem(text)],index===3 ? {ref_msg:{}} : {})]});
    await receiver.processOne(undefined,"conversation");
    while (await receiver.deliverOne()) {}
  }
  assert.deepEqual(calls,["合成甲","合成乙","合成清单"]);
  assert.deepEqual(sent.slice(0,4),["合成甲.png","合成乙.png","合成清单.csv","已导出。"]);
  assert.equal(db.prepare("SELECT kind FROM inbox WHERE ticket=4").get().kind,"conversation");
});

test("a plugin can ask for a missing parameter and receive the owner's raw answer after restart", async t => {
  const { open, sent } = setup(t);
  const start = "合成标的涨到目标价提醒";
  const calls = [];
  const install = receiver => receiver.registerWechatCommand("example", {
    match: /^合成标的/u, followUp: /^\d+ 元$/u,
    handle({ text, previousText, canClarify }) {
      calls.push({ text, previousText });
      assert.equal(canClarify, true);
      return previousText ? "已开启提醒。" : { clarification: "目标价是多少元？" };
    },
  }, new AbortController().signal);
  let receiver = open();
  install(receiver);
  receiver.accept({ msgs: [inbound("missing", [textItem(start)])] });
  await receiver.processOne(undefined, "conversation");
  await receiver.deliverOne();
  assert.equal(sent.at(-1), "目标价是多少元？");
  receiver = open();
  install(receiver);
  receiver.accept({ msgs: [inbound("answer", [textItem("18 元")]), inbound("answer", [textItem("18 元")])] });
  while (await receiver.processOne(undefined, "conversation")) {}
  while (await receiver.deliverOne()) {}
  assert.deepEqual(calls, [{ text: start, previousText: undefined }, { text: "18 元", previousText: start }]);
  assert.equal(sent.at(-1), "已开启提醒。");
});

test("an interrupted plugin write replays with its original ID and returns the recorded receipt once", async t => {
  const { open, sent } = setup(t);
  let receiver = open();
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const committed = new Map();
  const match = /^记录合成任务/u;
  receiver.registerWechatCommand("example", { match, async handle({ id, text, signal }) {
    committed.set(id, "已记录。" + text);
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } }, controller.signal);
  const message = inbound("write", [textItem("记录合成任务 20")]);
  receiver.accept({ msgs: [message] });
  const running = receiver.processOne(undefined, "conversation");
  await started.promise;
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
  controller.abort();
  await assert.rejects(running, { name: "AbortError" });

  receiver = open();
  receiver.registerWechatCommand("example", { match, handle: ({ id }) => committed.get(id) }, new AbortController().signal);
  receiver.accept({ msgs: [message] });
  assert.equal(await receiver.processOne(undefined, "conversation"), true);
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
  while (await receiver.deliverOne()) {}
  assert.deepEqual(sent, ["已记录。记录合成任务 20"]);
});

test("overlapping plugins ask for clarification and a throwing handler sends a failure receipt", async t => {
  const { open, sent } = setup(t);
  const receiver = open();
  const lifecycle = new AbortController();
  const other = new AbortController();
  let calls = 0;
  const command = { match: /^合成请求$/u, handle() { calls++; throw new Error("private plugin error"); } };
  receiver.registerWechatCommand("first", command, lifecycle.signal);
  receiver.registerWechatCommand("second", command, other.signal);
  receiver.accept({ msgs: [inbound("ambiguous", [textItem("合成请求")])] });
  await receiver.processOne(undefined, "conversation");
  assert.equal(calls, 0);
  other.abort();
  receiver.accept({ msgs: [inbound("error", [textItem("合成请求")])] });
  await receiver.processOne(undefined, "conversation");
  while (await receiver.deliverOne()) {}
  assert.equal(calls, 1);
  assert.match(sent[0], /多个插件/u);
  assert.match(sent[1], /未能返回处理结果/u);
  assert.doesNotMatch(sent[1], /private plugin error/u);
});
