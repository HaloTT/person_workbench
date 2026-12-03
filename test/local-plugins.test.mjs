import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { pluginNoticeKey, wechatReceiverDatabasePath } from "../src/entries/wechat/outbox.mjs";
import { createReceiver, runReceiver } from "../src/entries/wechat/receiver.mjs";
import { configureReadingLinks } from "../src/entries/reading-links.mjs";
import { publishPluginReadingPage } from "../src/entries/plugin-reading.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

test("no plugin configuration requires no plugin lifecycle", async () => {
  assert.equal(await startConfiguredPlugins({}), undefined);
});

test("a local plugin stops cleanly and its notices survive restart, deduplicate, and retry", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-plugin-test-"));
  const account = { bot: "synthetic-bot", owner: "synthetic-owner" };
  const databasePath = wechatReceiverDatabasePath(directory, account);
  const file = join(directory, "plugins.json");
  const attempts = [];
  const transport = {
    async send(text, context, clientId) {
      attempts.push({ text, context, clientId });
      if (attempts.length === 1) throw new Error("synthetic network error");
    },
  };
  let db;
  let stop;
  t.after(async () => {
    await stop?.();
    db?.close();
    await rm(directory, { recursive: true, force: true });
  });
  function openReceiver() {
    db = new DatabaseSync(databasePath);
    return createReceiver({ db, account, workbench: {}, transport, dataDirectory: directory });
  }

  await writeFile(join(directory, "fixture.mjs"), [
    'import { writeFile } from "node:fs/promises";',
    'export async function start({ config, notify, readArchivedNote, signal }) {',
    '  const note = await readArchivedNote(config.taskId);',
    '  const first = await notify({ id: "edition-001", text: note.summary });',
    '  if (first.status !== "queued") throw new Error("expected a new notice");',
    '  const duplicate = await notify({ id: "edition-001", text: "另一份正文" });',
    '  if (duplicate.status !== "duplicate") throw new Error("expected a duplicate");',
    '  return async () => {',
    '    if (!signal.aborted) throw new Error("expected stop signal before cleanup");',
    '    await writeFile(new URL("./stopped.txt", import.meta.url), "stopped", { flag: "wx" });',
    '  };',
    '}',
  ].join("\n"), "utf8");
  await writeFile(file, JSON.stringify({
    plugins: [{ id: "fixture", module: "./fixture.mjs", config: { taskId: "synthetic-note" } }],
  }), "utf8");

  let receiver = openReceiver();
  stop = await startConfiguredPlugins({
    file,
    notify: receiver.notify,
    async readArchivedNote(id) {
      assert.equal(id, "synthetic-note");
      return { title: "示例笔记", summary: "合成早报摘要。" };
    },
  });
  assert.equal(await receiver.deliverOne(), false);
  await stop();
  assert.equal(await readFile(join(directory, "stopped.txt"), "utf8"), "stopped");
  db.close();
  receiver = openReceiver();
  assert.deepEqual(receiver.notify("fixture", { id: "edition-001", text: "不改写首次内容" }),
    { id: "edition-001", status: "duplicate" });
  assert.equal(db.prepare("SELECT count(*) AS total FROM outbox").get().total, 1);
  receiver.accept({ msgs: [{
    message_id: "intro", from_user_id: account.owner, to_user_id: account.bot,
    message_type: 1, context_token: "synthetic-context",
    item_list: [{ type: 1, text_item: { text: "你好" } }],
  }] });
  const key = pluginNoticeKey("fixture", "edition-001");
  const state = db.prepare("SELECT state, attempts FROM outbox WHERE id=?");
  assert.equal(await receiver.deliverOne(), true);
  assert.equal(state.get(key).state, "pending");
  assert.equal(state.get(key).attempts, 1);
  db.prepare("UPDATE outbox SET next_try=0 WHERE id=?").run(key);
  assert.equal(await receiver.deliverOne(), true);
  assert.equal(state.get(key).state, "sent");
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[1].text, "合成早报摘要。");
  assert.equal(attempts[1].context, "synthetic-context");
  assert.equal(await receiver.deliverOne(), false);
});

test("the documented plugin publishes a signed page and the WeChat receiver sends its link", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-plugin-receiver-test-"));
  const account = {
    bot: "synthetic-bot", owner: "synthetic-owner",
    origin: "https://ilinkai.weixin.qq.com", token: "synthetic",
  };
  const file = join(directory, "plugins.json");
  const dbPath = wechatReceiverDatabasePath(directory, account);
  const controller = new AbortController();
  const env = {
    WORKBENCH_PLUGINS_FILE: file, WORKBENCH_DATA_DIR: directory,
    WORKBENCH_WECHAT_PUBLIC_BASE_URL: "https://reading.example", WORKBENCH_WECHAT_PUBLIC_PORT: "8788",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let readingLinks;
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    readingLinks?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES('context','synthetic-context');`);
  } finally {
    seed.close();
  }
  await writeFile(file, JSON.stringify({ plugins: [{
    id: "example-notice", module: fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url)),
    config: { readingPage: true },
  }] }), "utf8");

  const messages = [];
  const fetchHttp = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (address, request) => {
    const url = new URL(address);
    assert.equal(url.origin, account.origin);
    if (url.pathname === "/ilink/bot/getupdates") return Response.json({ msgs: [] });
    assert.equal(url.pathname, "/ilink/bot/sendmessage");
    messages.push(JSON.parse(request.body).msg);
    setImmediate(() => controller.abort());
    return Response.json({ ret: 0 });
  });
  const watchdog = setTimeout(() => controller.abort(), 4000);
  try {
    await runReceiver({ account, directory, dataDirectory: directory, signal: controller.signal })
      .catch(error => { if (error.name !== "AbortError") throw error; });
  } finally {
    clearTimeout(watchdog);
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to_user_id, account.owner);
  assert.equal(messages[0].context_token, "synthetic-context");
  const [title, link] = messages[0].item_list[0].text_item.text.split("\n");
  assert.equal(title, "【插件合成示例】");
  const url = new URL(link);
  assert.equal(url.origin, "https://reading.example");
  assert.match(url.pathname, /^\/s\/[A-Za-z0-9_-]{22}$/u);
  assert.equal(url.search, "");
  const sent = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(sent.prepare("SELECT state FROM outbox WHERE id=?")
      .get(pluginNoticeKey("example-notice", "synthetic-reading-page")).state, "sent");
  } finally {
    sent.close();
  }
  readingLinks = await configureReadingLinks(directory);
  const duplicate = new URL(await publishPluginReadingPage({ dataDirectory: directory, readingLinks,
    pluginId: "example-notice", id: "synthetic-reading-page", html: "<p>attempted overwrite</p>" }));
  const longUrl = new URL(readingLinks.resolveShort(url.pathname.slice(3)), url);
  const duplicateLongUrl = new URL(readingLinks.resolveShort(duplicate.pathname.slice(3)), url);
  assert.equal(duplicateLongUrl.pathname, longUrl.pathname);
  server = createWebServer({ workbench: {}, dataDirectory: directory, readingOnly: true, readingLinks });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  assert.equal((await fetchHttp(base + longUrl.pathname)).status, 403);
  assert.equal((await fetchHttp(base + "/plugin-reading/" + "0".repeat(64) + "/" + longUrl.search)).status, 403);
  assert.equal((await fetchHttp(base + longUrl.pathname + longUrl.search)).status, 200);
  const page = await fetchHttp(base + url.pathname + url.search);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*sandbox/u);
  assert.match(await page.text(), /<h1>插件合成阅读页<\/h1>/u);
});

test("the image example resumes after text confirmation and retries only the original image", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-plugin-image-"));
  const account = { bot: "test-bot", owner: "test-owner" };
  const file = join(directory, "plugins.json");
  const sqlite = wechatReceiverDatabasePath(directory, account);
  const png = await readFile(new URL("../examples/notice-chart.png", import.meta.url));
  const url = "https://reading.example/synthetic-chart";
  const id = "synthetic-reading-page-image";
  const key = pluginNoticeKey("example-notice", id);
  const texts = [];
  const images = [];
  const transport = {
    async send(text, context, clientId) { texts.push({ text, context, clientId }); },
    async sendImage({ bytes, context, clientId }) {
      images.push({ bytes: Buffer.from(bytes), context, clientId });
      if (images.length === 1) throw new Error("synthetic upload error");
    },
  };
  let db = new DatabaseSync(sqlite);
  t.after(async () => { db.close(); await rm(directory, { recursive: true, force: true }); });
  // Upgrade an existing text-only queue. The sent event still occupies its original ID.
  db.exec(`CREATE TABLE outbox(id TEXT PRIMARY KEY, body TEXT NOT NULL, note_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES('context','image-test-context');`);
  db.prepare("INSERT INTO outbox(id,body,state) VALUES(?,?,'sent')").run(pluginNoticeKey("example-notice", "legacy"), "旧提醒");
  const openReceiver = () => createReceiver({ db, account, transport, workbench: {}, dataDirectory: directory });
  let receiver = openReceiver();
  const image = { bytes: png, mimeType: "image/png" };
  assert.equal(receiver.notify("example-notice", { id: "legacy", text: "新正文", image }).status, "duplicate");
  for (const invalid of [null, { ...image, bytes: "chart.png" }, { ...image, bytes: Buffer.from("other") },
    { ...image, mimeType: "image/jpeg" }]) {
    assert.throws(() => receiver.notify("example-notice", { id, text: "invalid", image: invalid }), /PNG/);
  }
  await writeFile(file, JSON.stringify({ plugins: [{
    id: "example-notice", module: fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url)),
    config: { readingPage: true, image: true },
  }] }));
  const stop = await startConfiguredPlugins({ file, notify: receiver.notify, publishReadingPage: () => url });
  await stop();
  assert.equal(await receiver.deliverOne(), true);
  assert.deepEqual(texts.map(x => x.text), ["【插件合成示例】\n" + url]);
  assert.equal(images.length, 0);

  db.close();
  db = new DatabaseSync(sqlite);
  receiver = openReceiver();
  assert.equal(receiver.notify("example-notice", { id, text: "变更主体" }).status, "duplicate");
  assert.equal(await receiver.deliverOne(), true);
  assert.equal(await receiver.deliverOne(), false);
  db.prepare("UPDATE outbox SET next_try=0 WHERE id=?").run(key);
  assert.equal(await receiver.deliverOne(), true);
  assert.equal(await receiver.deliverOne(), false);
  assert.equal(texts.length, 1);
  assert.equal(images.length, 2);
  assert.deepEqual(images[1], images[0]);
  assert.deepEqual(images[0].bytes, png);
  assert.equal(images[0].context, texts[0].context);
  assert.notEqual(images[0].clientId, texts[0].clientId);
  const sent = db.prepare("SELECT state, image FROM outbox WHERE id=?").get(key);
  assert.equal(sent.state, "sent");
  assert.equal(sent.image, null);
});
