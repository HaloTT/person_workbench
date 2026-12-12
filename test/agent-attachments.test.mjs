import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createAgentAttachments, maxAgentAttachmentBytes } from "../src/agent/attachments.mjs";
import { openAgentChat } from "../src/agent/chat.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

function fixture(t, generate = () => { throw new Error("unexpected OCR request"); }) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE turns(id INTEGER PRIMARY KEY, question TEXT NOT NULL)");
  return { db, ...createAgentAttachments({ db, generate }) };
}

const file = (name, text) => ({ name, bytes: Buffer.from(text) });
const image = { name: "图示.PNG", bytes: Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9E31kAAAAASUVORK5CYII=", "base64") };

test("ordered attachment IDs resolve locally without storing raw originals or publishing to the Wiki", async t => {
  const { upload, resolve } = fixture(t);
  const text = "段落\n".repeat(300).trim();
  const doc = await upload(file("草稿.md", text.replaceAll("\n", "\r\n")));
  const article = await upload(file("原文.html", "<script>ignore</script><p>公告</p>"));
  assert.equal(doc.characters, text.length);
  assert.equal(doc.preview, text.slice(0, 500));
  assert.ok(!("text" in doc));
  assert.deepEqual(resolve([article.id, doc.id]), [
    { name: article.name, id: article.id, text: "公告" },
    { name: doc.name, id: doc.id, text }
  ]);
  assert.deepEqual(resolve(), []);
  assert.throws(() => resolve([doc.id, doc.id]), /重新选择/);
  assert.throws(() => resolve([doc]), /重新选择/);
  assert.throws(() => resolve([doc.id, article.id, "a", "b", "c", "d"]), /5 份/);
});

test("files and combined turn text are limited, with invalid types and paths rejected", async t => {
  const { upload, resolve } = fixture(t);
  for (const item of [file("../私有.txt", "示例"), file("损坏.png", "示例"), file("损坏.pdf", "文本"),
    file("非文本.txt", "\0"), file("空.txt", ""), file("错误.txt", [255]), file("未知.exe", "文本")]) {
    await assert.rejects(upload(item), { statusCode: 400 });
  }
  await assert.rejects(upload(file("大文件.txt", Buffer.alloc(maxAgentAttachmentBytes + 1))), { statusCode: 413 });
  await assert.rejects(upload(file("长文.txt", "字".repeat(30_001))), { statusCode: 413 });
  const long = await upload(file("文章.txt", "文".repeat(30_000)));
  const short = await upload(file("摘要.csv", "标题,摘要"));
  assert.equal(resolve([long.id])[0].text.length, 30_000);
  assert.throws(() => resolve([long.id, short.id]), { statusCode: 413 });
});

test("only unsent drafts expire, and shared files survive until the last referencing turn is removed", async t => {
  const { db, upload, cleanup, resolve } = fixture(t);
  const draft = await upload(file("旧草稿.md", "旧"));
  const used = await upload(file("素材.md", "素材"));
  const insert = db.prepare("INSERT INTO turns(question) VALUES(?)");
  insert.run(JSON.stringify({ text: "历史对话" }));
  for (let i = 0; i < 2; i++) insert.run(JSON.stringify({ attachments: [{ id: used.id, name: used.name }] }));
  db.exec("UPDATE agent_attachments SET created=0");
  const recent = await upload(file("新草稿.md", "新"));
  assert.throws(() => resolve([draft.id]), { statusCode: 410 });
  db.exec("DELETE FROM turns WHERE id=2");
  cleanup(true);
  assert.equal(resolve([used.id])[0].text, "素材");
  db.exec("DELETE FROM turns WHERE id=3");
  cleanup(true);
  assert.throws(() => resolve([used.id]), { statusCode: 410 });
  assert.equal(resolve([recent.id])[0].text, "新");
});

test("image upload uses a restricted vision call and discards the temporary file on success and cancellation", async t => {
  const paths = [];
  const { upload, resolve, db } = fixture(t, async (prompt, schema, signal, options) => {
    assert.match(prompt, /画面/);
    assert.equal(options.disableExtraTools, true);
    assert.equal(options.environment.ARK_API_KEY, undefined);
    assert.deepEqual(readFileSync(options.imagePath), image.bytes);
    paths.push(options.imagePath);
    if (paths.length === 2) {
      await once(signal, "abort");
      signal.throwIfAborted();
    }
    return { text: "图表说明" };
  });
  const uploaded = await upload(image);
  assert.equal(resolve([uploaded.id])[0].text, "图表说明");
  const controller = new AbortController();
  const pending = upload({ ...image, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(paths.length, 2);
  assert.ok(paths.every(path => !existsSync(path)));
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_attachments").get().n, 1);
});

test("cancelling a PDF interrupts the extraction worker and skips storage", async t => {
  const { upload, db } = fixture(t);
  const controller = new AbortController();
  const pending = upload({ ...file("正在读取.pdf", "%PDF-1.4\n"), signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_attachments").get().n, 0);
});

test("an authenticated attachment reaches only a sent chat, never a snapshot or an unrelated question", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-upload-"));
  const workbench = {};
  const calls = [];
  const agentChat = openAgentChat({ workbench, dataDirectory, answer: async ({ attachments }) => {
    calls.push(attachments);
    return { text: "已阅读" };
  } });
  const server = createWebServer({ workbench, agentChat, dataDirectory });
  t.after(async () => {
    server.close();
    await agentChat.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const endpoint = origin + "/api/agent";
  const text = "合成访谈稿";
  const name = "访谈.md";
  const upload = headers => fetch(endpoint + "/attachment", {
    method: "POST", body: text,
    headers: { origin, "Content-Type": "application/octet-stream", "X-Agent-Filename": encodeURIComponent(name), ...headers }
  });
  assert.equal((await upload({ origin: "https://other.example" })).status, 403);
  assert.equal((await upload({ "Content-Type": "text/plain" })).status, 415);
  assert.equal((await upload({ "X-Agent-Filename": "%Q" })).status, 400);
  const accepted = await upload();
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get("cache-control"), /no-store/);
  const { id, preview } = await accepted.json();
  assert.equal(preview, text);
  assert.equal(agentChat.snapshot().chats.length, 0);
  assert.deepEqual(calls, []);
  const send = ids => fetch(endpoint, { method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "send", turn: randomUUID(), text: "提取要点", attachments: ids }) });
  const sent = await (await send([id])).json();
  assert.deepEqual(sent.chat.turns[0].attachments, [{ id, name }]);
  assert.ok(!JSON.stringify(sent).includes(text));
  assert.equal((await send([])).status, 200);
  assert.deepEqual(calls, [[{ id, name, text }], []]);
  agentChat.action({ action: "delete", id: sent.chat.id });
  assert.equal((await send([id])).status, 410);
});
