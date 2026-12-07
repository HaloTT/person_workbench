import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createWechatConversationViewer, wechatReceiverDatabaseName } from "../src/entries/wechat/activity.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

const account = { bot: "sample-bot", owner: "sample-owner", token: "not-a-real-token" };
const message = (id, text, extra = {}) => ({ message_id: id, message_type: 1, from_user_id: account.owner,
  to_user_id: account.bot, context_token: "synthetic-context", item_list: [{ type: 1, text_item: { text } }], ...extra });

async function fixture(t, generate) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-wechat-activity-"));
  const dir = join(dataDirectory, "wechat");
  await mkdir(dir);
  await writeFile(join(dir, "account.json"), JSON.stringify(account));
  const db = new DatabaseSync(join(dir, wechatReceiverDatabaseName(account)));
  t.after(async () => { db.close(); await rm(dataDirectory, { recursive: true, force: true }); });
  const receiver = createReceiver({ db, account, dataDirectory, workbench: {}, generate,
    proposeDevelopment: async () => ({ goal: "生成合成示例", approach: "新增示例", impact: "示例目录", verification: "读取示例" }),
    transport: { async send() {} }, runAssistant: async () => "在副本中生成了合成示例。" });
  return { db, receiver, viewer: createWechatConversationViewer(dataDirectory), dir, dataDirectory };
}

test("browser messages use the bound WeChat delivery queue and deduplicate submission retries", async t => {
  const { db, receiver, viewer, dataDirectory } = await fixture(t);
  const payload = { id: "a".repeat(32), text: "  合成发送内容  " };
  await assert.rejects(viewer.send(payload), { statusCode: 409 });
  receiver.accept({ msgs: [message("one", "联系人合成消息")] });

  db.exec("ALTER TABLE outbox DROP COLUMN composed_at");
  assert.equal((await viewer.read()).outgoing, undefined);
  const results = await Promise.all([viewer.send(payload), viewer.send(payload)]);
  assert.deepEqual(results[0], results[1]);
  await assert.rejects(viewer.send({ ...payload, text: "其他内容" }), { statusCode: 409 });
  const waiting = (await viewer.read()).outgoing;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].state, "pending");
  assert.equal(waiting[0].text, "合成发送内容");
  assert.equal((await viewer.read({ summary: true })).outgoing, undefined);

  const sent = [];
  const delivery = createReceiver({ db, account, dataDirectory, workbench: {},
    transport: { async send(text, context) { sent.push({ text, context }); } } });
  while (await delivery.deliverOne()) { /* Drain the test queue. */ }
  assert.deepEqual(sent.filter(item => item.text === "合成发送内容"),
    [{ text: "合成发送内容", context: "synthetic-context" }]);
  assert.equal((await viewer.read()).outgoing[0].state, "sent");
  assert.equal((await viewer.read()).unread, 1);
});

test("browser photos, recordings and files use the bound recipient and preserve delivery state", async t => {
  const { db, receiver, viewer, dataDirectory } = await fixture(t);
  receiver.accept({ msgs: [message("one", "准备测试附件")] });
  // Before upgrading the receiver, the old outbox has no attachment columns.
  for (const column of ["attachment", "attachment_kind", "attachment_digest"]) db.exec(`ALTER TABLE outbox DROP COLUMN ${column}`);
  assert.equal((await viewer.read()).outgoing, undefined);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/mUAAAAASUVORK5CYII=", "base64");
  const photo = { id: "1".repeat(32), filename: "照片.png", source: "album", bytes: png };
  const voice = { id: "2".repeat(32), filename: "录音.webm", source: "voice", bytes: Buffer.from("synthetic audio") };
  const file = { id: "3".repeat(32), filename: "演示.txt", source: "file", bytes: Buffer.from("synthetic document") };
  assert.throws(() => viewer.sendAttachment({ ...file, filename: "../local-file" }), { statusCode: 400 });
  assert.throws(() => viewer.sendAttachment({ ...file, bytes: Buffer.alloc(0) }), { statusCode: 400 });
  const first = await viewer.sendAttachment(photo);
  assert.deepEqual(await viewer.sendAttachment(photo), first);
  await assert.rejects(viewer.sendAttachment({ ...photo, bytes: Buffer.concat([png, Buffer.of(1)]) }), { statusCode: 409 });
  await viewer.sendAttachment(voice);
  await viewer.sendAttachment(file);
  const pending = (await viewer.read()).outgoing;
  assert.deepEqual(pending.map(({ attachment, state }) => [attachment, state]),
    [["file", "pending"], ["voice", "pending"], ["image", "pending"]]);
  assert.equal(Object.hasOwn(pending[0], "bytes"), false);

  const sent = [];
  const delivery = createReceiver({ db, account, dataDirectory, workbench: {}, transport: {
    async send() {},
    async sendImage(media) { sent.push(["image", media]); },
    async sendFile(media) {
      sent.push(["file", media]);
      if (media.filename === file.filename) throw Object.assign(new Error("synthetic rejection"), { apiCode: -1 });
    },
  } });
  while (await delivery.deliverOne()) { /* Drain the test queue. */ }
  assert.deepEqual(sent.map(([kind, { filename, context, bytes }]) => [kind, filename, context, Buffer.from(bytes)]),
    [["image", photo.filename, "synthetic-context", png],
      ["file", voice.filename, "synthetic-context", voice.bytes], ["file", file.filename, "synthetic-context", file.bytes]]);
  assert.deepEqual((await viewer.read()).outgoing.map(item => item.state), ["undelivered", "sent", "sent"]);
  assert.equal(db.prepare("SELECT count(*) AS count FROM outbox WHERE attachment IS NOT NULL").get().count, 0);
  assert.deepEqual(await viewer.sendAttachment(photo), first);
  assert.equal(await delivery.deliverOne(), false);
});

test("viewer shows actual incoming messages, outcomes, tool activity and delivery without transport credentials", async (t) => {
  let now = Date.UTC(2026, 5, 1, 2);
  const earlier = now - 20 * 60_000;
  t.mock.method(Date, "now", () => ++now);
  const { receiver, viewer } = await fixture(t, async (prompt) => {
    const { message } = JSON.parse(prompt.split("\n").at(-1));
    return { action: message.includes("新建") ? "development" : "reply", ticket: 0, facts: [], text: "在，上午好。" };
  });
  const request = "在吗？ https://example.test/?token=sample-secret https://notes.example/s/SampleShortTokenABC12g " +
    "https://notes.example/session/open#login=SampleLoginTokenABC12Q https://suol.cc/ExampleSuol";
  receiver.accept({ msgs: [message("outside", "无权的消息", { from_user_id: "outside" }),
    message("one", request, { create_time_ms: earlier }), message("one", request), message("two", "请新建一份合成开发方案。", { create_time_ms: -3 }) ] });
  const unread = await viewer.read({ summary: true });
  assert.equal(unread.available, true);
  assert.equal(unread.unread, 2);
  assert.equal(unread.latestTicket, 2);
  assert.deepEqual(unread.entries, []);
  assert.equal(unread.appearance, undefined);
  assert.equal((await viewer.markSeen(unread.latestNotification)).unread, 0);
  await receiver.processOne(undefined, "conversation");
  await receiver.processOne(undefined, "conversation");
  for (const entry of (await viewer.read()).entries) { assert.equal(entry.receiptAt, null); assert.equal(entry.replyAt, null); }
  while (await receiver.deliverOne()) { /* Send all queued replies to the test transport. */ }
  receiver.accept({ msgs: [message("confirm", "确认方案 #2")] });
  await receiver.processOne(undefined, "conversation");
  await receiver.processOne(undefined, "assistant");
  while (await receiver.deliverOne()) { /* Send the approved job receipt and reply. */ }
  const conversation = await viewer.read();
  assert.equal(conversation.unread, 4);
  const [first, second, third] = conversation.entries;
  assert.deepEqual(conversation.entries.map(entry => entry.ticket), [1, 2, 3]);
  assert.match(first.text, /在吗/);
  assert.equal(first.reply, "在，上午好。");
  assert.equal(first.receivedAt, earlier);
  assert.ok(second.receivedAt > earlier);
  assert.equal(first.receiptAt, null);
  assert.equal(first.replyAt, first.events.find(event => event.label === "微信已确认发送回复").time);
  assert.equal(second.receiptAt, null);
  assert.match(second.reply, /开发方案 #2/);
  assert.equal(third.receiptAt, third.events.find(event => event.label === "微信已确认发送受理回执").time);
  assert.equal(third.replyAt, third.events.find(event => event.label === "微信已确认发送回复").time);
  assert.ok(third.replyAt > third.receiptAt);
  assert.ok(first.events.some(event => event.type === "agent"));
  assert.ok(first.events.some(event => event.type === "decision"));
  assert.ok(first.events.some(event => event.type === "delivery"));
  assert.ok(third.events.some(event => event.type === "handoff"));
  assert.match(third.receipt, /助手任务/);
  assert.match(third.reply, /合成示例/);
  assert.doesNotMatch(JSON.stringify(conversation), /sample-secret|SampleShortTokenABC12g|SampleLoginTokenABC12Q|ExampleSuol|synthetic-context|not-a-real-token|无权的消息/);
});

test("a seen cursor is shared, monotonic, and does not consume arrivals after the displayed snapshot", async (t) => {
  const { viewer, receiver } = await fixture(t);
  receiver.accept({ msgs: [message("one", "先收到这一条。")] });
  const opened = await viewer.read();
  receiver.accept({ msgs: [message("two", "现有附件", { item_list: [{ type: 4 }, { type: 4 }] })] });
  assert.equal((await viewer.read({ summary: true })).unread, 2);
  const after = await viewer.markSeen(opened.latestNotification);
  assert.equal(after.unread, 1);
  assert.equal((await viewer.markSeen(after.latestNotification)).unread, 0);
  await viewer.markSeen(opened.latestNotification);
  assert.equal((await viewer.read()).unread, 0);
  receiver.accept({ msgs: [message("three", "下一条消息。" )] });
  assert.equal((await viewer.markSeen(9000)).unread, 1);
});

test("older saved conversation turns remain visible and do not light the bell", async (t) => {
  const { db, viewer, receiver, dir } = await fixture(t);
  receiver.accept({ msgs: [message("one", "已有聊天。" )] });
  db.prepare("UPDATE inbox SET state='done', payload=NULL, result=? WHERE ticket=1").run("旧版答复。");
  db.prepare("INSERT INTO conversation_turns(ticket,user_text,reply) VALUES(1,?,?)").run("已有聊天。", "旧版答复。");
  db.exec("DROP TABLE conversation_activity");
  const saved = await viewer.read();
  assert.equal(saved.unread, 0);
  assert.deepEqual(saved.appearance, { ownerName: "", avatarCredit: "", hasAvatar: false });
  assert.equal(saved.entries[0].text, "已有聊天。");
  assert.equal(saved.entries[0].receivedAt, null);
  assert.equal(saved.entries[0].receiptAt, null);
  assert.equal(saved.entries[0].replyAt, null);
  assert.deepEqual(saved.entries[0].events, []);

  const avatar = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/mUAAAAASUVORK5CYII=", "base64");
  await writeFile(join(dir, "avatar.png"), avatar);
  await writeFile(join(dir, "appearance.json"), JSON.stringify({ ownerName: " 示例用户 ", avatarCredit: "合成头像" }));
  assert.deepEqual((await viewer.read()).appearance, { ownerName: "示例用户", avatarCredit: "合成头像", hasAvatar: true });
  assert.deepEqual(await viewer.avatar(), avatar);

  await writeFile(join(dir, "account.json"), JSON.stringify({ ...account, owner: "another-owner" }));
  assert.deepEqual(await viewer.read(), { available: false, unread: 0, latestTicket: 0, latestNotification: 0, entries: [] });
});
