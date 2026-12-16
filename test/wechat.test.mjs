import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runAssistantTask } from "../src/entries/wechat/assistant.mjs";
import { checkDevelopmentPlan, describeDevelopmentPlan, planDevelopment } from "../src/entries/wechat/development-plan.mjs";
import { openDevelopmentCheckpoint } from "../src/entries/wechat/development-checkpoint.mjs";
import { createIlink, downloadMedia, loginOwner } from "../src/entries/wechat/ilink.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { protectWechatDirectory } from "../src/entries/wechat/private-directory.mjs";

const account = { token: "test-only", bot: "bot@im.bot", owner: "owner@im.wechat", origin: "https://ilinkai.weixin.qq.com" };
const textItem = text => ({ type: 1, text_item: { text } });
const inbound = (id, items, extra) => ({
  message_id: id, from_user_id: account.owner, to_user_id: account.bot, message_type: 1,
  message_state: 2, context_token: "context-" + id, item_list: items, ...extra,
});
const logger = () => ({
  messages: [], files: [],
  async send(text, context, clientId) { this.messages.push({ text, context, clientId }); },
  async sendFile(attachment) { this.files.push(attachment); },
});
async function drain(operation) { while (await operation()) {} }

test("owner development tasks are acknowledged and queried while running, and a restart requeues the same task", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const transport = logger();
  const job = Promise.withResolvers();
  const abort = new AbortController();
  let runs = 0;
  const create = () => createReceiver({ db, account, workbench: {}, transport, dataDirectory: ".",
    proposeDevelopment: async ({ request }) => ({ goal: request, approach: "调整合成测试", impact: "合成测试文件", verification: "检查测试" }),
    generate: async () => ({ action: "reply", text: "收到。" }),
    runAssistant: async ({ mode, text }, { signal, ticket }) => {
      runs++;
      assert.equal(mode, "development");
      assert.match(text, /整理测试/);
      if (runs === 3) return "中断后续办完成。";
      if (ticket !== 2) {
        signal.throwIfAborted();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return job.promise;
    }
  });
  let receiver = create();
  const request = inbound("dev", [textItem("开发：整理测试文件")]);
  receiver.accept({ msgs: [{ ...request, from_user_id: "stranger" }, { ...request, group_id: "chat" }, request, request] });
  await receiver.processOne(undefined, "conversation");
  await drain(receiver.deliverOne);
  assert.equal(transport.messages.length, 1);
  assert.match(transport.messages[0].text, /开发方案 #1/);
  receiver.accept({ msgs: [inbound("confirm-dev", [textItem("确认方案 #1")])] });
  await receiver.processOne(undefined, "conversation");
  const running = receiver.processOne(undefined, "assistant");
  receiver.accept({ msgs: [inbound("status", [textItem("查助手任务 2")])] });
  await receiver.processOne(undefined, "control");
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /正在处理/);
  job.resolve("整理完合成测试示例。");
  await running;
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /整理完合成测试示例/);

  receiver.accept({ msgs: [
    inbound("quote", [{ ...textItem("开发：整理测试文件"), ref_msg: { message_id: 20 } }]),
    inbound("caption", [textItem("开发：整理测试文件"), { type: 4 }]),
    inbound("second", [textItem("开发：整理测试文档")]),
  ] });
  await drain(() => receiver.processOne(undefined, "conversation"));
  await drain(receiver.deliverOne);
  receiver.accept({ msgs: [inbound("confirm-second", [textItem("按这个方案做")])] });
  await receiver.processOne(undefined, "conversation");
  const interrupted = receiver.processOne(abort.signal, "assistant");
  abort.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  receiver = create();
  assert.equal(await receiver.processOne(undefined, "assistant"), true);
  assert.equal(await receiver.processOne(undefined, "assistant"), false);
  assert.equal(runs, 3);
  assert.equal(db.prepare("SELECT count(*) AS count FROM inbox WHERE kind='assistant'").get().count, 2);
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /中断后续办完成/);
});

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), "workbench-wechat-test-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

test("the development planner only exposes read-only source tools and requires a complete plan or a question", async () => {
  const input = { request: "那就把这个功能补上", context: [{ role: "user", text: "给合成列表添加日期筛选" }] };
  const result = await planDevelopment(input, { generate(prompt, schema, _signal, options) {
    assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)), input);
    assert.equal(options.disableExtraTools, true);
    assert.equal(options.mcpServers.workbench_source.args.includes("--delegate"), false);
    assert.ok(schema.required.includes("impact"));
    return { goal: "筛选合成列表", approach: "追加日期过滤条件", impact: "列表和查询接口", verification: "核对日期边界", question: "" };
  } });
  assert.match(describeDevelopmentPlan(7, result), /技术方案：追加日期过滤条件[\s\S]*影响范围：列表和查询接口[\s\S]*确认方案 #7/);
  assert.deepEqual(await planDevelopment(input, { generate: () => ({ question: "按哪个日期字段筛选？" }) }),
    { question: "按哪个日期字段筛选？" });
  await assert.rejects(planDevelopment(input, { generate: () => ({ goal: "合成目标" }) }), /方案不完整/);
});

test("development uses committed source to prepare an isolated draft without asking for an anchor", async t => {
  const directory = await workspace(t);
  const path = "src/entries/wechat/capabilities.mjs";
  const original = await readFile(new URL("../" + path, import.meta.url), "utf8");
  const request = "请把微信开发能力的设置名称改成「代码草案」，请另一个 Agent 检查。";
  let calls = 0;
  const reply = await runAssistantTask({ mode: "development", text: request }, {
    dataDirectory: directory,
    async generate(prompt, schema, signal, options) {
      calls++;
      assert.equal(options.disableExtraTools, true);
      assert.equal(options.model, "gpt-6.2-sol");
      assert.equal(options.reasoningEffort, "high");
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)), { request });
      const { command, args } = options.mcpServers.workbench_source;
      const client = new Client({ name: "test-development-agent", version: "1.0.0" });
      try {
        await client.connect(new StdioClientTransport({ command, args }));
        assert.ok((await client.listTools()).tools.some(tool => tool.name === "delegate_development"));
        async function call(name, args) {
          return client.callTool({ name, arguments: args });
        }
        const matches = JSON.parse((await call("search_source", { query: "wechatCapabilityLabels" })).content[0].text);
        assert.ok(matches.paths.includes(path));
        const output = await call("read_source", { path, start_line: 8 });
        assert.match(JSON.parse(output.content[0].text).text, /development: "开发任务"/);
        for (const hidden of [".workbench/local.env", "plugins/finance/package.json", "src/../README.md"]) {
          assert.equal((await call("read_source", { path: hidden })).isError, true);
        }
      } finally {
        await client.close();
      }
      return { summary: "更新微信设置名称。", edits: [{ path, before: 'development: "开发任务"', after: 'development: "代码草案"' }] };
    }
  });
  assert.equal(calls, 1);
  assert.match(reply, /已通过语法检查/);
  const jobs = join(directory, "assistant-jobs");
  const [job] = await readdir(jobs);
  assert.match(await readFile(join(jobs, job, path), "utf8"), /development: "代码草案"/);
  assert.equal(await readFile(new URL("../" + path, import.meta.url), "utf8"), original);
});

test("the development checkpoint survives interruption, feeds the resumed session and publishes one draft", async t => {
  const dataDirectory = await workspace(t);
  const checkpointPath = join(dataDirectory, "checkpoint", "2.sqlite");
  const path = "src/entries/wechat/capabilities.mjs";
  const request = "为合成验收修改开发设置标签";
  const summary = "已定位设置标签并保存编辑。";
  const edits = [{ path, before: 'development: "开发任务"', after: 'development: "开发草案"' }];
  const session = "00000000-0000-4000-8000-000000000002";
  const action = { mode: "development", text: request };
  const first = new AbortController();
  await assert.rejects(runAssistantTask(action, {
    dataDirectory, checkpointPath, signal: first.signal, async generate(_prompt, _schema, _signal, options) {
      assert.equal(options.persistSession, true);
      if (options.resumeSession) {
        assert.equal(options.resumeSession, session);
        first.abort();
        first.signal.throwIfAborted();
      }
      options.onEvent({ type: "thread.started", thread_id: session });
      const { command, args } = options.mcpServers.workbench_source;
      assert.ok(!args.includes(checkpointPath));
      const client = new Client({ name: "test-development-checkpoint", version: "1.0.0" });
      try {
        await client.connect(new StdioClientTransport({ command, args }));
        assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "save_progress"));
      } finally { await client.close(); }
      assert.ok(_schema.required.includes("complete"));
      return { complete: false, summary, edits };
    },
  }), { name: "AbortError" });
  const checkpoint = openDevelopmentCheckpoint(checkpointPath);
  try { assert.deepEqual(checkpoint.read("draft"), { summary, edits }); }
  finally { checkpoint.close(); }
  const signal = new AbortController().signal;
  const result = await runAssistantTask(action, { dataDirectory, checkpointPath, signal, generate(prompt, _schema, _signal, options) {
    assert.equal(options.resumeSession, session);
    assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)).savedDraft, { summary, edits });
    return { summary, edits };
  } });
  assert.match(result, /通过语法检查/);
  assert.equal(await runAssistantTask(action, { dataDirectory, checkpointPath, signal,
    generate: () => assert.fail("already published") }), result);
  assert.deepEqual(await readdir(join(dataDirectory, "assistant-jobs")), ["code-checkpoint-2"]);
});

test("only bound owner's DM is queued, replays after reopen are idempotent, results can be retrieved again", async t => {
  let db;
  t.after(() => db?.close());
  const directory = await workspace(t);
  const dbPath = join(directory, "inbox.sqlite");
  const readingPath = join(directory, "index.html");
  const html = Buffer.from("<!doctype html><title>课堂示例</title><p>测试摘要</p>");
  await writeFile(readingPath, html);
  let submissions = 0;
  let status = "ready";
  const workbench = {
    async submitVideo(url) {
      assert.equal(url, "https://v.douyin.com/example/");
      submissions++;
      return { task_id: "task-1", status: "transcribing" };
    },
    async getVideoTask() {
      return { task_id: "task-1", status, reading_path: readingPath, source: { platform: "douyin", title: "课堂示例" } };
    },
    async summarizeTask() { status = "complete"; },
  };
  const transport = logger();
  db = new DatabaseSync(dbPath);
  const readResult = async task => {
    return { bytes: await readFile(task.reading_path), filename: "课堂示例.html" };
  };
  const create = () => createReceiver({ db, account, workbench, transport, dataDirectory: directory, readResult });
  let receiver = create();
  const share = inbound("9876543210098765432", [textItem("请看 https://v.douyin.com/example/")]);
  const batch = { get_updates_buf: "cursor-1", msgs: [
    { ...share, from_user_id: "stranger" }, { ...share, group_id: "group" },
    { ...share, to_user_id: "otherbot" }, { ...share, message_type: 2 }, share,
  ] };
  receiver.accept(batch);
  db.close();
  db = new DatabaseSync(dbPath);
  receiver = create();
  assert.equal(receiver.cursor(), "cursor-1");
  receiver.accept(batch);
  await drain(receiver.deliverOne);
  assert.equal(transport.messages.length, 1);
  assert.match(transport.messages[0].text, /已收到投递 #1/);
  await receiver.processOne();
  await receiver.processOne();
  assert.equal(status, "complete");
  db.prepare("UPDATE inbox SET next_check=0").run();
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.equal(submissions, 1);
  assert.equal(transport.messages.length, 1);
  assert.deepEqual(transport.files[0].bytes, html);
  assert.equal(transport.files[0].filename, "课堂示例.html");
  // An already delivered result from the older text-based receiver can be requested as a file.
  db.prepare("UPDATE inbox SET result='旧版摘要' WHERE ticket=1").run();
  receiver.accept({ msgs: [inbound("2", [textItem("查结果 1")])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.equal(transport.messages.length, 1);
  assert.equal(transport.files.length, 2);
  assert.deepEqual(transport.files[1].bytes, html);
  assert.equal(transport.files[1].context, "context-2");
  assert.notEqual(transport.files[0].clientId, transport.files[1].clientId);
  receiver.accept({ msgs: [inbound("3", [textItem("查结果 42")])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /没有找到/);
});

test("a completed Douyin result sends a compact title and stable short link, and falls back on lookup", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const transport = logger();
  const title = "孙哥最新采访来了！林克Clean对话孙宇晨：AI低垂的果实已摘完 #AI";
  const share = "https://v.douyin.com/example/";
  const task = { task_id: "shared-note", status: "complete", reading_path: "example.html",
    source: { platform: "douyin", title, url: share } };
  const url = "https://reader.example/s/ABCDEFGHIJKLMNOPQRSTUA";
  const suolUrl = number => "https://suol.cc/Example" + number;
  const result = (ticket, address) => "孙宇晨采访解析#" + ticket + " " + address;
  const workbench = {
    async submitVideo(input) { assert.equal(input, share); return task; },
    async getVideoTask(id) { assert.equal(id, task.task_id); return task; },
    readArchivedNote() { return { title: "林克Clean对话孙宇晨：AI进入平台期，下一阶段的硬仗是什么" }; },
  };
  let attachmentReads = 0;
  let shortenerCalls = 0;
  const directory = await workspace(t);
  const openReceiver = () => createReceiver({ db, account, workbench, transport, dataDirectory: directory,
    urlFor: id => { assert.equal(id, task.task_id); return url; },
    async shortenVideoUrl(target) {
      assert.equal(target, url);
      shortenerCalls++;
      return shortenerCalls === 3 ? undefined : suolUrl(shortenerCalls);
    },
    async readResult() { attachmentReads++; return { bytes: Buffer.from("<title>课堂示例</title>"), filename: "课堂示例.html" }; },
  });
  let receiver = openReceiver();

  const send = transport.send;
  const firstAttempts = [];
  transport.send = async function (text, context, clientId) {
    if (text === result(1, suolUrl(1)) && context === "context-share-one") {
      firstAttempts.push(clientId);
      if (firstAttempts.length === 1) throw new Error("delivery interrupted");
    }
    await send.call(this, text, context, clientId);
  };

  async function submit(id, ticket) {
    receiver.accept({ msgs: [inbound(id, [textItem(share)])] });
    await drain(receiver.deliverOne);
    assert.match(transport.messages.at(-1).text, new RegExp("已收到投递 #" + ticket));
    await drain(receiver.processOne);
    return transport.messages.length;
  }
  const firstStart = await submit("share-one", 1);
  await receiver.deliverOne();
  assert.equal(firstAttempts.length, 1);
  assert.equal(transport.messages.length, firstStart);
  db.exec("UPDATE outbox SET next_try=0 WHERE state='pending'");
  receiver = openReceiver();
  await drain(receiver.deliverOne);
  assert.equal(firstAttempts.length, 2);
  assert.ok(firstAttempts[0]);
  assert.equal(firstAttempts[1], firstAttempts[0]);
  assert.deepEqual(transport.messages.slice(firstStart).map(message => message.text), [result(1, suolUrl(1))]);
  assert.equal(shortenerCalls, 1);

  // Both WeChat submissions refer to the same internal video note.
  const secondStart = await submit("share-two", 2);
  await drain(receiver.deliverOne);
  assert.deepEqual(transport.messages.slice(secondStart).map(message => message.text), [result(2, suolUrl(2))]);

  async function query(id, text, originalTicket, address) {
    const before = transport.messages.length;
    receiver.accept({ msgs: [inbound(id, [textItem(text)])] });
    await drain(() => receiver.processOne(undefined, "control"));
    await drain(receiver.deliverOne);
    const replies = transport.messages.slice(before);
    assert.deepEqual(replies.map(message => message.text), [result(originalTicket, address)]);
    assert.equal(replies[0].context, "context-" + id);
    assert.notEqual(replies[0].clientId, firstAttempts[0]);
  }
  await query("older-query", "查结果 1", 1, url);
  await query("latest-query", "查结果", 2, suolUrl(4));
  assert.equal(shortenerCalls, 4);
  assert.equal(attachmentReads, 0);
  assert.deepEqual(transport.files, []);
});

test("file delivery retries with one client ID and configured upload links replace attachments", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const transport = logger();
  transport.download = async item => ({ platform: "upload", id: item.file_item.file_name });
  const workbench = {
    async submitUpload(source) { assert.equal(source.id, "课堂.MOV"); return { task_id: "n" }; },
    async getVideoTask() { return { task_id: "n", status: "complete", reading_path: "example.html", source: { platform: "upload", id: "fixture" } }; },
  };
  let publicReading = false;
  const receiver = createReceiver({ db, account, transport, workbench, dataDirectory: await workspace(t),
    shortenVideoUrl: async target => {
      assert.equal(target, "https://reader.example/results/n");
      return "https://suol.cc/Video01";
    },
    urlFor: id => publicReading ? "https://reader.example/results/" + id : undefined, readResult: async task => {
      assert.equal(task.reading_path, "example.html");
      return { bytes: Buffer.from("<title>样例笔记</title>"), filename: "样例笔记.html" };
    } });
  receiver.accept({ msgs: [inbound("media", [{ type: 4, file_item: { file_name: "课堂.MOV" } }])] });
  await receiver.deliverOne();
  await drain(receiver.processOne);
  const sendFile = transport.sendFile;
  const failedClientIds = [];
  transport.sendFile = async ({ clientId }) => {
    failedClientIds.push(clientId);
    if (failedClientIds.length === 1) throw new Error("upload interrupted");
    throw Object.assign(new Error("expired context"), { apiCode: -2 });
  };
  await receiver.deliverOne();
  assert.equal(db.prepare("SELECT state FROM outbox WHERE id='reply:1'").get().state, "pending");
  db.exec("UPDATE outbox SET next_try=0");
  await receiver.deliverOne();
  assert.equal(failedClientIds[0], failedClientIds[1]);
  assert.equal(db.prepare("SELECT state FROM outbox WHERE id='reply:1'").get().state, "undelivered");
  assert.equal(transport.files.length, 0);
  assert.equal(transport.messages.length, 1);
  transport.sendFile = sendFile;
  receiver.accept({ msgs: [inbound("refresh", [textItem("查结果")])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.equal(transport.files.at(-1).filename, "样例笔记.html");
  assert.equal(transport.files.at(-1).context, "context-refresh");
  assert.notEqual(transport.files.at(-1).clientId, failedClientIds[0]);
  assert.equal(transport.messages.length, 1);
  publicReading = true;
  receiver.accept({ msgs: [inbound("public", [textItem("查结果")])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.equal(transport.files.length, 1);
  assert.equal(transport.messages.length, 2);
  assert.equal(transport.messages.at(-1).text, "录播解析#1 https://suol.cc/Video01");
  assert.equal(transport.messages.at(-1).context, "context-public");
  assert.equal(db.prepare("SELECT payload FROM inbox WHERE ticket=1").get().payload, null);
});

test("iLink sends official DTOs, preserves large uint64 IDs, and refuses untrusted redirect origins", async () => {
  const requests = [];
  const transport = createIlink(account, { fetcher: async (url, options) => {
    requests.push({ url: String(url), ...options });
    if (String(url).endsWith("getupdates")) return new Response('{"ret":0,"msgs":[{"message_id":9876543210987654320},{"message_id":9876543210987654321}]}');
    return Response.json({ ret: 0 });
  } });
  const updates = await transport.updates("cursor");
  assert.deepEqual(updates.msgs.map(m => m.message_id), ["9876543210987654320", "9876543210987654321"]);
  await transport.send("结果", "ctx", "stable-id");
  assert.equal(requests[0].headers.Authorization, "Bearer test-only");
  assert.equal(requests[0].redirect, "error");
  assert.deepEqual(JSON.parse(requests[1].body).msg, { from_user_id: "", to_user_id: account.owner,
    client_id: "stable-id", context_token: "ctx", message_type: 2, message_state: 2, item_list: [textItem("结果")] });
  let count = 0;
  await assert.rejects(loginOwner({ displayQr() {}, readPin() {}, fetcher: async () => {
    count++;
    return Response.json(count === 1 ? { qrcode: "q", qrcode_img_content: "https://liteapp.weixin.qq.com/qr" }
      : { status: "scaned_but_redirect", redirect_host: "127.0.0.1" });
  } }), /不受信任/);
  assert.equal(count, 2);
});

test("natural requests select real owner receipts, summaries and timestamped facts or resend the current HTML", async t => {
  const directory = await workspace(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const notePath = join(directory, "note.json");
  await writeFile(notePath, JSON.stringify({ title: "采访剪辑", summary: "让下一镜的声音先出现。",
    highlights: [{ start: 32, end: 47, title: "提前入声", summary: "对白先于画面。" }],
    cleaned_transcript: [{ text: "只有逐字稿含此句。" }] }));
  const workbench = { async submitVideo() { return { task_id: "local-task" }; },
    async getVideoTask(id) { assert.equal(id, "local-task"); return { task_id: id, status: "complete", note_path: notePath,
      source: { title: "采访剪辑", url: "https://private.example/?token=secret" } }; } };
  const inputs = [];
  const responses = [
    { action: "answer", ticket: 0, facts: ["1.status"] },
    { action: "answer", ticket: 0, facts: ["1.summary", "1.clip1"] },
    { action: "answer", ticket: 0, facts: ["usage.upload"] },
    { action: "result", ticket: 0, facts: [] },
    { action: "result", ticket: 999, facts: [] },
    { action: "answer", ticket: 0, facts: ["999.summary"] },
  ];
  const generate = async (prompt, schema, signal, options) => {
    assert.equal(options.disableExtraTools, true);
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(schema.properties.ticket.enum, [0, 1]);
    assert.doesNotMatch(prompt, /local-task|private\.example|只有逐字稿含此句/);
    const input = JSON.parse(prompt.split("\n").at(-1));
    inputs.push(input.message);
    return responses.shift();
  };
  const transport = logger();
  const receiver = createReceiver({ db, account, transport, workbench, dataDirectory: directory, generate,
    readResult: async () => ({ bytes: Buffer.from("<html></html>"), filename: "note.html" }) });
  receiver.accept({ msgs: [inbound("source", [textItem("https://v.douyin.com/example/"), textItem("这是附言")])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);
  assert.equal(inputs.length, 0);
  async function ask(text) {
    receiver.accept({ msgs: [inbound(text, [textItem(text)])] });
    await drain(() => receiver.processOne(undefined, "conversation"));
    await drain(receiver.deliverOne);
    return transport.messages.at(-1).text;
  }
  assert.match(await ask("上一条做好了吗"), /#1.*已完成/);
  assert.match(await ask("上一条主要说啥"), /声音先出现。\n#1 0:32–0:47/);
  assert.match(await ask("用微信怎么传"), /500 MiB/);
  assert.equal(transport.files.length, 1);
  await ask("把刚才的 HTML 再给我一份");
  assert.equal(transport.files.length, 2);
  assert.match(await ask("发我其他人的 999 号"), /我可以查询/);
  assert.match(await ask("编一个 999 的摘要"), /我可以查询/);
  assert.equal(transport.files.length, 2);
  assert.equal(inputs.length, 6);
  receiver.accept({ msgs: [inbound("foreign", [textItem("其他人的问题")], { from_user_id: "stranger" })] });
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
});

test("a waiting or failed language model leaves the direct query lane usable", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const transport = logger();
  let fail;
  const waiting = new Promise((_, reject) => { fail = reject; });
  const receiver = createReceiver({ db, account, transport, workbench: {}, dataDirectory: ".",
    generate: async () => waiting });
  receiver.accept({ msgs: [inbound("ask", [textItem("这里能做什么")]), inbound("direct", [textItem("查结果 2")])] });
  const processing = receiver.processOne(undefined, "conversation");
  await receiver.processOne(undefined, "control");
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /没有找到这条投递/);
  fail(new Error("offline"));
  await processing;
  await drain(receiver.deliverOne);
  assert.match(transport.messages.at(-1).text, /本机 Codex.*\n.*500 MiB/s);
});

test("owner QR, PIN and binding use only confirmed identity, with no bearer token during login", async () => {
  const requests = [];
  const replies = [{ qrcode: "q", qrcode_img_content: "qr-content" }, { status: "need_verifycode" },
    { status: "confirmed", bot_token: account.token, ilink_user_id: account.owner, ilink_bot_id: account.bot, baseurl: account.origin }];
  const confirmed = await loginOwner({ displayQr: s => assert.equal(s, "qr-content"), readPin: async () => "012345",
    fetcher: async (url, options) => { requests.push({ url: new URL(url), ...options }); return Response.json(replies.shift()); } });
  assert.deepEqual(confirmed, account);
  assert.deepEqual(JSON.parse(requests[0].body), { local_token_list: [] });
  assert.equal(requests[1].url.searchParams.has("verify_code"), false);
  assert.equal(requests[2].url.searchParams.get("verify_code"), "012345");
  assert.ok(requests.every(r => !r.headers.Authorization));
});

test("a failed WeChat attachment records safe download diagnostics for its ticket", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const dataDirectory = await workspace(t);
  const transport = logger();
  const signedValue = "synthetic-private-download-value";
  const key = Buffer.alloc(16, 9).toString("base64");
  transport.download = createIlink(account, { fetcher: async url => {
    if (url.searchParams.get("encrypted_query_param") === signedValue) {
      return new Response("private response " + signedValue, { status: 403 });
    }
    throw new TypeError("fetch failed for " + url, { cause: { code: "UND_ERR_SOCKET" } });
  } }).download;
  const receiver = createReceiver({ db, account, workbench: {}, transport, dataDirectory });
  const video = param => ({ type: 5, video_item: { media: { aes_key: key, encrypt_query_param: param } } });
  receiver.accept({ msgs: [inbound("cdn-refusal", [video(signedValue)]), inbound("cdn-network", [video("network-" + signedValue)])] });
  await drain(receiver.processOne);
  await drain(receiver.deliverOne);

  const diagnostics = db.prepare("SELECT ticket,detail FROM conversation_activity WHERE label='微信附件下载失败' ORDER BY ticket").all();
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].ticket, 1);
  assert.match(diagnostics[0].detail, /HTTP 403/);
  assert.equal(diagnostics[1].ticket, 2);
  assert.match(diagnostics[1].detail, /UND_ERR_SOCKET/);
  assert.ok(diagnostics.every(({ detail }) => !detail.includes(signedValue) && !detail.includes(key)));
  assert.ok(transport.messages.some(({ text }) => text.includes("投递 #1 处理失败") && !text.includes("HTTP 403")));
  assert.equal(db.prepare("SELECT count(*) AS count FROM inbox WHERE state='failed' AND task IS NULL").get().count, 2);
});

test("real encrypted iLink file streams into video uploads; rejects spoofed CDN/large or incomplete content", async t => {
  const directory = await workspace(t);
  const key = Buffer.alloc(16, 9);
  const bytes = Buffer.alloc(73); bytes.write("ftyp", 4);
  const enc = createCipheriv("aes-128-ecb", key, null);
  const ciphertext = Buffer.concat([enc.update(bytes), enc.final()]);
  const media = { encrypt_query_param: "example", aes_key: Buffer.from(key.toString("hex")).toString("base64") };
  const item = { type: 4, file_item: { media, len: String(bytes.length), file_name: "课堂.MOV" } };
  const fetcher = async (url, init) => {
    assert.equal(url.origin, "https://novac2c.cdn.weixin.qq.com"); assert.equal(init.redirect, "error");
    return new Response(ciphertext);
  };
  const source = await downloadMedia(item, directory, { fetcher });
  assert.equal(source.media_type, "video/quicktime");
  assert.deepEqual(await readFile(source.localPath), bytes);
  const video = { type: 5, video_item: { media: { ...media, aes_key: key.toString("base64") } } };
  assert.equal((await downloadMedia(video, directory, { fetcher })).id, source.id);
  await assert.rejects(downloadMedia(item, directory, { fetcher, maxBytes: 30 }), /大小/);
  await assert.rejects(downloadMedia(video, directory, { fetcher, maxBytes: 35 }), /上限/);
  await assert.rejects(downloadMedia({ ...item, file_item: { ...item.file_item, len: "80" } }, directory, { fetcher }), /完整性/);
  await assert.rejects(downloadMedia({ type: 5, video_item: { media: { ...media, full_url: "https://127.0.0.1/file" } } }, directory, { fetcher }), /不受信任/);
  assert.deepEqual(await readdir(directory), [source.id]);
});

test("an interrupted transcription resumes after restart, and a failed ticket sees a later web retry", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let status = "failed";
  let retries = 0;
  const workbench = {
    async submitVideo() { return { task_id: "shared" }; },
    async getVideoTask() { return { status, error: status === "failed" ? { stage: "transcription" } : undefined }; },
    async retryTask() { retries++; },
  };
  const transport = logger();
  const setup = () => createReceiver({ db, workbench, transport, account, dataDirectory: ".",
    readResult: async () => ({ bytes: Buffer.from("<title>恢复后的摘要</title>"), filename: "恢复后的笔记.html" }) });
  let receiver = setup();
  receiver.accept({ msgs: [inbound("1", [textItem("https://v.douyin.com/example/")])] });
  await receiver.processOne();
  receiver = setup();
  await receiver.processOne();
  assert.equal(retries, 1);
  db.exec("UPDATE inbox SET next_check=0");
  await receiver.processOne();
  assert.equal(db.prepare("SELECT state FROM inbox WHERE ticket=1").get().state, "failed");
  status = "complete";
  receiver.accept({ msgs: [inbound("2", [textItem("查结果 1")])] });
  await receiver.processOne(undefined, "control");
  await drain(receiver.deliverOne);
  assert.equal(transport.files.at(-1).filename, "恢复后的笔记.html");
});

test("private state directory can be secured repeatedly without invalidating the existing account", async t => {
  const root = await workspace(t);
  const directory = join(root, "wechat");
  await mkdir(directory);
  await writeFile(join(directory, "account.json"), "existing fixture");
  await protectWechatDirectory(directory);
  await protectWechatDirectory(directory);
  assert.equal(await readFile(join(directory, "account.json"), "utf8"), "existing fixture");
  await assert.rejects(protectWechatDirectory(root), /专用目录/);
});

test("已授权的金融任务固定两个版本，源码工具和本机副本采用同一范围", async t => {
  const dataDirectory = await workspace(t);
  const checkpointPath = join(dataDirectory,"finance","7.sqlite");
  const plan = { repository:"finance", finance:true };
  const error = await checkDevelopmentPlan(plan);
  if (!existsSync(new URL("../plugins/finance/.git", import.meta.url))) {
    assert.match(error,/独立仓库/);
    return;
  }
  assert.equal(error,undefined);
  assert.match(describeDevelopmentPlan(6,plan),/确认后.*两个仓库/);
  const path = "plugins/finance/package.json";
  const result = await runAssistantTask({ mode:"development",finance:true,text:"新增合成测试文件" },{
    dataDirectory, checkpointPath, signal:AbortSignal.timeout(15000),
    async generate(prompt,_schema,_signal,options) {
      assert.match(prompt,/已授权金融插件/);
      const { command,args } = options.mcpServers.workbench_source;
      const client = new Client({name:"test-scoped",version:"1.0.0"});
      try {
        await client.connect(new StdioClientTransport({command,args}));
        const read = async path => client.callTool({name:"read_source",arguments:{path}});
        assert.equal((await read(path)).isError,undefined);
        for (const name of ["plugins/finance/../README.md","plugins/finance/.git/config","plugins/finance/src/credentials.json"]) {
          assert.equal((await read(name)).isError,true);
        }
      } finally { await client.close(); }
      return { complete:true,summary:"增加合成文件",edits:["test/demo.mjs","plugins/finance/test/demo.mjs"]
        .map(path=>({path,before:"",after:"export const sample = 1;"})) };
    }
  });
  assert.match(result,/已通过语法检查/);
  const job = join(dataDirectory,"assistant-jobs","code-finance-7");
  for (const p of ["test/demo.mjs","plugins/finance/test/demo.mjs"]) assert.match(await readFile(join(job,p),"utf8"),/sample/);
  const check = openDevelopmentCheckpoint(checkpointPath);
  try {
    for (const key of ["revision","financeRevision"]) assert.match(check.read(key),/^[a-f0-9]{40,64}$/);
  } finally { check.close(); }
});
