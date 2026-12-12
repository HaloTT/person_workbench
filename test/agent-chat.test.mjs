import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openAgentChat } from "../src/agent/chat.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

const send = (text, id) => ({ action: "send", turn: randomUUID(), text, ...(id && { id }) });
const reply = text => ({ text, sources: [] });

async function fixture(t, answer) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-chat-"));
  const open = () => openAgentChat({ dataDirectory, workbench: {}, answer });
  let chat = open();
  t.after(async () => {
    await chat.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { chat, async restart() {
    await chat.close();
    chat = open();
    return chat;
  } };
}

test("each Agent chat retains its own history and sources across a restart", async t => {
  const calls = [];
  const sources = [{ title: "采访笔记", start: 18, end: 42 }];
  const { chat, restart } = await fixture(t, async input => {
    calls.push(input);
    return { text: "答复：" + input.text, sources };
  });
  const context = [{ type: "task", id: randomUUID(), title: "采访练习" }];
  const request = { ...send("分析素材"), context, tools: { workspace: true, web: false } };
  const { id } = chat.action(request).chat;
  await setImmediate();
  const other = chat.action(send("独立会话")).chat.id;
  await setImmediate();
  assert.deepEqual(calls[1].history, []);
  assert.deepEqual(calls[0].context, [{ type: "task", id: context[0].id }]);
  assert.deepEqual(calls[0].tools, request.tools);
  const restored = await restart();
  assert.equal(restored.snapshot(other).chat.turns[0].answer, "答复：独立会话");
  assert.deepEqual(restored.snapshot(id).chat.turns[0].sources, sources);
  assert.equal(restored.action(request).chat.id, id);
  restored.action(send("再解释一下", id));
  await setImmediate();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].history, [
    { role: "user", text: "分析素材" }, { role: "assistant", text: "答复：分析素材" }
  ]);
  assert.equal(restored.snapshot(id).chat.turns.length, 2);
});

test("replaying a turn never runs it twice and stopping it discards late progress and answers", async t => {
  const pending = Promise.withResolvers();
  const calls = [];
  const { chat } = await fixture(t, async input => {
    calls.push(input);
    input.onProgress("正在查找资料");
    if (calls.length > 1) return reply("新答复");
    await pending.promise;
    input.onProgress("迟到的进度");
    return reply("迟到的答复");
  });
  const request = send("查询");
  const { id } = chat.action(request).chat;
  try {
    await setImmediate();
    const duplicate = chat.action(request);
    assert.equal(duplicate.chat.id, id);
    assert.equal(duplicate.chat.turns.length, 1);
    assert.equal(duplicate.chat.turns[0].state, "running");
    assert.ok(duplicate.chat.turns[0].progress.includes("正在查找资料"));
    assert.throws(() => chat.action({ ...request, text: "另一个请求" }), { statusCode: 409 });
    assert.throws(() => chat.action(send("挤占正在生成的回答", id)), { statusCode: 409 });
    assert.throws(() => chat.action({ action: "archive", id, value: true }), { statusCode: 409 });
    assert.equal(calls.length, 1);
    chat.action({ action: "stop", id, turn: randomUUID() });
    assert.equal(calls[0].signal.aborted, false);
    chat.action({ action: "stop", id, turn: request.turn });
    assert.equal(calls[0].signal.aborted, true);
    chat.action(send("再试一次", id));
    await setImmediate();
  } finally {
    pending.resolve();
  }
  await setImmediate();
  const { chat: result, chats } = chat.snapshot(id);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].history, []);
  assert.equal(chats[0].busy, 0);
  assert.deepEqual(result.turns.map(turn => turn.state), ["stopped", "done"]);
  assert.doesNotMatch(JSON.stringify(result), /迟到/);
  assert.equal(result.turns[1].answer, "新答复");
});

test("failed answers hide internal errors and do not contaminate later questions", async t => {
  const { chat } = await fixture(t, async ({ text, history }) => {
    if (text === "第一次") throw new Error("private path");
    return reply(history.length ? "错误" : "完成");
  });
  const { id } = chat.action(send("第一次")).chat;
  await setImmediate();
  const [failed] = chat.snapshot(id).chat.turns;
  assert.equal(failed.state, "failed");
  assert.ok(failed.error);
  assert.doesNotMatch(failed.error, /private path/);
  chat.action(send("重试", id));
  await setImmediate();
  assert.equal(chat.snapshot(id).chat.turns[1].answer, "完成");
});

test("invalid submissions create no chat and only the selected chat is renamed, pinned, archived and deleted", async t => {
  const { chat } = await fixture(t, async () => reply("完成"));
  for (const body of [null, {}, send("  "), { ...send("无效编号"), turn: "bad" },
    { ...send("不支持的资料"), context: [{ type: "file", title: "示例", id: randomUUID() }] },
    { ...send("禁止读取工作台"), context: [{ type: "goal", title: "示例", id: randomUUID() }], tools: { workspace: false } },
    { ...send("错误开关"), tools: { workspace: true, web: "false" } }]) {
    assert.throws(() => chat.action(body));
  }
  assert.equal(chat.snapshot().chats.length, 0);
  const { id } = chat.action(send("练习剪辑")).chat;
  await setImmediate();
  const other = chat.action(send("写作")).chat.id;
  await setImmediate();
  const update = (action, value) => chat.action({ action, id, value });
  assert.throws(() => update("rename", "  "));
  update("rename", "采访计划");
  update("pin", true);
  const list = chat.snapshot().chats;
  assert.equal(list[0].id, id);
  assert.equal(list[0].pinned, 1);
  assert.equal(list[0].title, "采访计划");
  assert.deepEqual(chat.snapshot(null, "采访").chats.map(item => item.id), [id]);
  assert.deepEqual(chat.action({ action: "search", value: "练习" }).chats.map(item => item.id), [id]);
  update("archive", true);
  assert.equal(chat.snapshot(id).chats.find(item => item.id === id).archived, 1);
  assert.throws(() => chat.action(send("无效续聊", id)), { statusCode: 409 });
  update("archive", false);
  update("delete");
  assert.throws(() => chat.snapshot(id), { statusCode: 404 });
  assert.deepEqual(chat.snapshot().chats.map(item => item.id), [other]);
  assert.equal(chat.snapshot(other).chat.turns[0].text, "写作");
});

async function endpoint(t, agentChat, options = {}) {
  const server = createWebServer({ workbench: {}, wechatConversation: {}, agentChat, ...options });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port + "/api/agent";
}

test("Agent HTTP access requires an owner and same-origin JSON writes", async t => {
  const calls = [];
  const agentChat = {
    action: input => { calls.push(input); return { chats: [] }; },
    snapshot: (id, q) => { calls.push({ id, q }); return { chats: [] }; }
  };
  const cookie = "session=owner";
  const origin = "https://workbench.example";
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const remote = await endpoint(t, agentChat, { remoteWorkspace, readingOnly: true });
  const local = await endpoint(t, agentChat);
  const shared = await endpoint(t, agentChat, { readingOnly: true });
  const input = send("个人资料");
  const post = (url, headers) => fetch(url, { method: "POST", body: JSON.stringify(input),
    headers: { "content-type": "application/json", ...headers } });
  assert.equal((await fetch(shared)).status, 404);
  assert.equal((await fetch(local, { headers: { "x-forwarded-for": "192.0.2.1" } })).status, 403);
  assert.equal((await post(local, { origin })).status, 403);
  assert.equal((await fetch(remote)).status, 401);
  assert.equal((await post(remote, { origin })).status, 401);
  assert.equal((await post(remote, { cookie })).status, 403);
  assert.equal((await post(remote, { cookie, origin: "https://other.example" })).status, 403);
  assert.equal((await post(remote, { cookie, origin, "content-type": "text/plain" })).status, 415);
  assert.deepEqual(calls, []);
  const id = randomUUID();
  const response = await fetch(remote + "?id=" + id, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await post(remote, { cookie, origin })).status, 200);
  assert.equal((await fetch(local)).status, 200);
  assert.deepEqual(calls, [{ id, q: undefined }, input, { id: null, q: undefined }]);
});

test("remote attachment uploads and WeChat imports require a signed-in same-origin owner", async t => {
  const cookie = "session=owner";
  const origin = "https://workbench.example";
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const wechatConversation = { read: () => ({ available: true, entries: [{ ticket: 12, text: "一", reply: "答" }] }) };
  const remote = await endpoint(t, {
    upload: ({ name }) => ({ name }), importWechat: row => ({ source: row.text })
  }, { remoteWorkspace, readingOnly: true, wechatConversation });
  for (const file of [true, false]) {
    const post = headers => fetch(remote + (file ? "/attachment" : ""), {
      method: "POST", headers: { "content-type": file ? "application/octet-stream" : "application/json",
        "x-agent-filename": "synthetic.txt", ...headers },
      body: file ? "合成文本" : JSON.stringify({ action: "importWechat", ticket: 12, text: "伪造问题" })
    });
    assert.equal((await post({ origin })).status, 401);
    assert.equal((await post({ cookie, origin: "https://other.example" })).status, 403);
    const ok = await post({ cookie, origin });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("cache-control"), /no-store/);
    assert.deepEqual(await ok.json(), file ? { name: "synthetic.txt" } : { source: "一" });
  }
});
