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

function setup(t, generate = async () => ({ action:"reply", text:"普通对话" })) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const open = () => createReceiver({ db, account, workbench: {}, dataDirectory: ".",
    transport: { send: async body => sent.push(body), sendImage:async ({filename}) => sent.push(filename),
      sendFile:async ({filename}) => sent.push(filename) }, generate });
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
    ["plugin-command", "conversation", "conversation", "media", "conversation", "query", "workspace-login", "assistant"]);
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
