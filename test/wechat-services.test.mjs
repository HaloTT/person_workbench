import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { publishPluginReadingPage } from "../src/entries/plugin-reading.mjs";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createWechatConversationViewer } from "../src/entries/wechat/activity.mjs";
import { createReceiverHealth } from "../src/entries/wechat/health.mjs";
import { pluginNoticeKey, wechatReceiverDatabasePath } from "../src/entries/wechat/outbox.mjs";
import { createReceiver, runReceiver } from "../src/entries/wechat/receiver.mjs";

const account = { bot: "synthetic-bot", owner: "synthetic-owner", token: "synthetic-secret", origin: "https://ilinkai.weixin.qq.com" };
const message = (message_id, text) => ({ message_id, from_user_id: account.owner, to_user_id: account.bot, message_type: 1,
  context_token: "synthetic-context", item_list: [{ type: 1, text_item: { text } }] });

async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-wechat-services-"));
  const directory = join(dataDirectory, "wechat");
  await mkdir(directory);
  await writeFile(join(directory, "account.json"), JSON.stringify(account));
  const path = wechatReceiverDatabasePath(directory, account);
  const db = new DatabaseSync(path);
  const file = join(dataDirectory, "plugins.json");
  const viewer = createWechatConversationViewer(dataDirectory);
  t.after(async () => { db.close(); await rm(dataDirectory, { recursive: true, force: true }); });
  return { dataDirectory, directory, db, file, viewer };
}

test("plugin failure, invalid entries and timeout isolate registrations and keep chat, videos and notices working", async t => {
  const { db, dataDirectory, file, viewer } = await fixture(t);
  const submissions = [];
  const receiver = createReceiver({ db, dataDirectory, account,
    workbench: { submitVideo(url) { submissions.push(url); return { task_id: "demo", status: "queued" }; } },
    transport: { async send() {} }, generate: async () => ({ action: "reply", text: "正常对话", ticket: 0, facts: [] }) });
  const worker = join(dataDirectory, "worker.mjs");
  await writeFile(worker, `
    export async function start({ config, registerWechatCommand, notify }) {
      registerWechatCommand({ match: new RegExp(config.pattern), handle: () => config.text });
      if (config.fail) throw new Error("synthetic-secret");
      if (config.stalled) await new Promise(() => {});
      await notify({ id:"single", text:"合成提醒" });
    }
  `);
  const health = createReceiverHealth(db);
  async function start(fail) {
    await writeFile(file, JSON.stringify({ plugins: [
      { id: "good", module: worker, config: { pattern: "^示例$", text: "示例正常" } },
      { id: "repair", module: worker, config: { pattern: "^修复$", text: "已修复", fail } },
      ...(fail ? [{ id: "missing", module: "missing.mjs" }, { id: "bad", module: 1 },
        { id: "stalled", module: worker, config: { pattern: "^示例$", stalled: true } }] : []),
    ] }));
    return startConfiguredPlugins({ file, startupTimeout: 150, notify: receiver.notify,
      registerWechatCommand: receiver.registerWechatCommand, onStatus: health.plugin });
  }
  const stop = await start(true);
  health.update("connected");
  const current = (await viewer.health()).health;
  assert.equal(current.plugins.filter(item => item.status === "failed").length, 4);
  assert.ok(current.plugins.find(item => item.id === "good").success);
  assert.match(current.plugins.find(item => item.id === "stalled").reason, /超时/);
  assert.doesNotMatch(JSON.stringify(current), /synthetic-secret/);
  receiver.accept({ msgs: [message("1", "示例"), message("2", "修复"), message("3", "https://www.douyin.com/video/1234567890")] });
  for (const lane of ["conversation", "conversation", "video"]) assert.equal(await receiver.processOne(undefined, lane), true);
  assert.deepEqual(db.prepare("SELECT result FROM inbox ORDER BY ticket").all().map(row => row.result), ["示例正常", "正常对话", null]);
  assert.equal(submissions.length, 1);
  await stop();
  const repaired = await start(false);
  receiver.accept({ msgs: [message("4", "修复")] });
  assert.equal(await receiver.processOne(undefined, "conversation"), true);
  assert.equal(db.prepare("SELECT result FROM inbox WHERE ticket=4").get().result, "已修复");
  assert.equal((await viewer.notifications()).items.filter(item => item.id === pluginNoticeKey("good", "single")).length, 1);
  await repaired();
  health.stop();
});

test("receiver polls during plugin startup and records a login expiry without exposing the account", async t => {
  const { dataDirectory, directory, viewer, file } = await fixture(t);
  const module = join(dataDirectory, "blocked.mjs");
  await writeFile(module, "export async function start() { await new Promise(() => {}); }");
  await writeFile(file, JSON.stringify({ plugins: [{ id: "stalled", module }] }));
  const env = { WORKBENCH_DATA_DIR: dataDirectory, WORKBENCH_PLUGINS_FILE: file, WORKBENCH_WECHAT_PUBLIC_BASE_URL: "",
    WORKBENCH_WECHAT_PUBLIC_PORT: "" };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let polls = 0;
  t.mock.method(globalThis, "fetch", async address => {
    assert.equal(new URL(address).pathname, "/ilink/bot/getupdates");
    return Response.json(++polls === 1 ? { msgs: [] } : { ret: -14 });
  });
  await assert.rejects(runReceiver({ dataDirectory, directory, account, signal: AbortSignal.timeout(5000) }), /重新绑定/);
  const snapshot = await viewer.health();
  assert.ok(snapshot.health.success);
  assert.equal(snapshot.health.status, "rebind");
  assert.match(snapshot.health.reason, /重新绑定/);
  assert.doesNotMatch(JSON.stringify(snapshot), /synthetic/);
});

test("documented status example renders while a different workspace stalls, and distinguishes a missing page", async t => {
  const { dataDirectory, file, db } = await fixture(t);
  const receiver = createReceiver({ db, dataDirectory, account, workbench: {}, transport: { async send() {} } });
  const example = fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url));
  const module = join(dataDirectory, "stalled-page.mjs");
  await writeFile(module, "export async function createWebWorkspace() { await new Promise(() => {}); } export function start() {}");
  await writeFile(file, JSON.stringify({ plugins: [
    { id: "sample", module: example, config: { readingPage: true } }, { id: "stalled", module },
  ] }));
  const stop = await startConfiguredPlugins({ file, notify: receiver.notify,
    publishReadingPage: () => "https://example.test/synthetic" });
  t.after(stop);
  const [sample, stalled] = await loadPluginWorkspaces({ dataDirectory, file, startupTimeout: 200 });
  assert.equal(stalled.unavailable, true);
  assert.match(await sample.pages[0].render(), /已入队.*未找到原稿/);
  receiver.accept({ msgs: [message("1", "你好")] });
  await receiver.deliverOne();
  assert.match(await sample.pages[0].render(), /微信已确认发送.*未找到原稿/);
});

test("plugin workspace reads only its own publication and status, including retry and expiry", async t => {
  const { db, dataDirectory, file, viewer } = await fixture(t);
  const attempts = [];
  const receiver = createReceiver({ db, dataDirectory, account, workbench: {}, transport: {
    async send(text, context, id) {
      attempts.push({ text, id });
      if (attempts.length === 1) throw Object.assign(new Error("secret"), { apiCode: -2 });
    }
  } });
  const module = join(dataDirectory, "view.mjs");
  await writeFile(module, `
    export function createWebWorkspace({ notificationStatus, readPublishedPage }) {
      return { title: "测试", pages: [{ id: "status", title: "通知", render: async () =>
        JSON.stringify({ result: notificationStatus("a"), html: await readPublishedPage("a") }) }] };
    }
  `);
  await writeFile(file, JSON.stringify({ plugins: [{ id: "sample", module }, { id: "other", module }] }));
  const pages = await loadPluginWorkspaces({ file, dataDirectory });
  const read = async index => JSON.parse(await pages[index].pages[0].render());
  await publishPluginReadingPage({ dataDirectory, pluginId: "sample", id: "a", html: "<p>合成原稿</p>",
    readingLinks: { pluginPageUrl: () => "https://example.test/" } });
  const triggeredAt = Date.now() - 1000;
  receiver.notify("sample", { id: "a", text: "synthetic-secret", triggeredAt });
  assert.equal((await read(0)).result.status, "queued");
  assert.match((await read(0)).html, /合成原稿/);
  assert.deepEqual(await read(1), { result: { status: "unknown", queuedAt: null, sentAt: null }, html: null });
  let [item] = (await viewer.notifications()).items;
  assert.match(item.reason, /建立会话/);
  assert.equal(item.triggeredAt, triggeredAt);
  assert.ok(item.queuedAt >= triggeredAt);
  receiver.accept({ msgs: [message("context", "测试")] });
  await receiver.deliverOne();
  assert.equal((await read(0)).result.status, "paused");
  [item] = (await viewer.notifications()).items;
  assert.doesNotMatch(JSON.stringify(item), /secret|context_token/);
  assert.equal(item.events[0].code, -2);
  assert.equal(item.retry, true);
  assert.equal((await viewer.tasks()).items[0].version, item.version);
  const duplicate = await Promise.allSettled([viewer.retry(item), viewer.retry(item)]);
  assert.equal(duplicate.filter(result => result.status === "fulfilled").length, 1);
  await receiver.deliverOne();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  const sent = (await read(0)).result;
  assert.equal(sent.status, "sent");
  assert.ok(sent.sentAt >= item.queuedAt);
  assert.deepEqual((await viewer.notifications()).items[0].events.map(row => row.stage), ["paused", "resumed", "confirmed"]);
  await assert.rejects(viewer.retry(item), { statusCode: 409 });
  receiver.notify("sample", { id: "past", text: "旧提醒", expiresAt: Date.now() - 1 });
  await receiver.deliverOne();
  const expired = (await viewer.notifications({ query: "past" })).items[0];
  assert.equal(expired.status, "expired");
  assert.equal(expired.retry, false);
  assert.equal(expired.events.at(-1).stage, "expired");
  assert.equal(attempts.length, 2);
  for (let i = 0; i < 32; i++) receiver.notify("example", { id: String(i), text: "示例" });
  const first = await viewer.notifications();
  assert.equal(first.items.length, 30);
  const second = await viewer.notifications({ before: first.next });
  assert.equal(second.items.length, 4);
  assert.equal(second.next, null);
});

test("card delivery traces the paused group, and a confirmed text is never retried with its image", async t => {
  const { db, dataDirectory, viewer } = await fixture(t);
  let failed = true;
  const image = { bytes: await readFile(new URL("../examples/notice-chart.png", import.meta.url)), mimeType: "image/png" };
  const sent = [];
  const receiver = createReceiver({ db, dataDirectory, account, workbench: {}, renderImageCards: () => image.bytes,
    transport: { async send(text) { sent.push(text); }, async sendImage() {
      if (failed) throw Object.assign(new Error("rejected"), { apiCode: -9 });
      sent.push("image");
    } } });
  receiver.accept({ msgs: [message("1", "你好")] });
  receiver.notify("example", { id: "pair", text: "正文", image });
  receiver.notify("example", { id: "card", text: "合图", image, expiresAt: Date.now() + 60_000,
    imageCard: { group: "morning", title: "晨报", detail: "测试", triggeredAt: Date.now() } });
  while (await receiver.deliverOne()) {}
  const failedItems = (await viewer.notifications()).items;
  assert.ok(failedItems.every(item => item.status === "paused" && !item.retry));
  assert.equal((await viewer.tasks()).items.length, 2);
  failed = false;
  receiver.accept({ msgs: [message("2", "恢复")] });
  while (await receiver.deliverOne()) {}
  const [card, pair] = (await viewer.notifications()).items;
  assert.deepEqual(pair.events.map(e => e.step), ["text", "image", null, "image"]);
  assert.deepEqual(card.events.map(e => e.stage), ["paused", "resumed", "confirmed"]);
  assert.deepEqual(sent, ["正文", "image", "image"]);
  assert.equal((await viewer.tasks()).items.length, 0);
});

test("read-only task list retains unconfirmed plans and paused tasks across devices and reloads", async t => {
  const { db, dataDirectory, viewer } = await fixture(t);
  const receiver = createReceiver({ db, dataDirectory, account, workbench: {}, transport: { async send() {} },
    proposeDevelopment: async () => ({ goal: "合成目标", approach: "调整示例", impact: "示例目录", verification: "运行测试" }),
    generate: async () => ({ action: "development", text: "合成开发", ticket: 0, facts: [] }) });
  receiver.accept({ msgs: [message("1", "请新增示例")] });
  await receiver.processOne(undefined, "conversation");
  assert.deepEqual((await viewer.tasks()).items[0].commands, ["取消方案 #1"]);
  await receiver.deliverOne();
  const otherDevice = createWechatConversationViewer(dataDirectory);
  assert.deepEqual((await otherDevice.tasks()).items[0].commands, ["确认方案 #1", "取消方案 #1"]);
  receiver.accept({ msgs: [message("2", "确认方案 #1"), message("3", "确认方案 #1")] });
  await receiver.processOne(undefined, "conversation");
  await receiver.processOne(undefined, "conversation");
  assert.deepEqual((await viewer.tasks()).items, []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox WHERE kind='assistant'").get().n, 1);
  db.exec("UPDATE inbox SET state='assistant_paused' WHERE ticket=2");
  assert.deepEqual((await otherDevice.tasks()).items[0].commands, ["继续开发任务 #2"]);
  receiver.accept({ msgs: [message("4", "继续开发任务 #2")] });
  await receiver.processOne(undefined, "control");
  assert.deepEqual((await viewer.tasks()).items, []);
  assert.equal(db.prepare("SELECT state FROM inbox WHERE ticket=2").get().state, "new");
});

test("unbound and legacy databases are not initialized by reading the new routes, and forwarded access is refused", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-wechat-view-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const server = createWebServer({ workbench: {}, dataDirectory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/api/wechat/";
  for (const route of ["tasks", "notifications", "health"]) {
    assert.equal((await (await fetch(base + route)).json()).available, false);
    assert.equal((await fetch(base + route, { headers: { via: "proxy" } })).status, 403);
    assert.equal((await fetch(base + route + "?owner=someone")).status, 400);
  }
  assert.deepEqual(await readdir(dataDirectory), []);
  const dir = join(dataDirectory, "wechat");
  await mkdir(dir);
  await writeFile(join(dir, "account.json"), JSON.stringify(account));
  const path = wechatReceiverDatabasePath(dir, account);
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,body TEXT)");
  legacy.close();
  const before = await readFile(path);
  assert.deepEqual(await (await fetch(base + "tasks")).json(), { available: false, items: [] });
  assert.deepEqual(await readFile(path), before);
  assert.equal((await fetch(base + "tasks", { method: "POST" })).status, 404);
  const headers = { "Content-Type": "application/json" };
  assert.equal((await fetch(base + "notifications/retry", { method: "POST", headers, body: "{}" })).status, 400);
  assert.equal((await fetch(base + "notifications/retry", { method: "POST",
    headers: { ...headers, origin: "https://outside.example" }, body: "{}" })).status, 403);
});

test("remote WeChat views require a workspace session and do not grant access to reading-only visitors", async t => {
  const { dataDirectory, db } = await fixture(t);
  createReceiver({ db, account, dataDirectory, workbench: {}, transport: {} });
  for (const remoteWorkspace of [undefined, {
    origin: "https://example.test", hasSession: request => request.headers.cookie === "session=synthetic"
  }]) {
    const server = createWebServer({ workbench: {}, dataDirectory, readingOnly: true, remoteWorkspace });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = "http://127.0.0.1:" + server.address().port + "/api/wechat/";
    for (const route of ["tasks", "health", "notifications"]) {
      assert.equal((await fetch(base + route)).status, remoteWorkspace ? 401 : 404);
      const response = await fetch(base + route, { headers: { cookie: "session=synthetic" } });
      assert.equal(response.status, remoteWorkspace ? 200 : 404);
    }
  }
});
