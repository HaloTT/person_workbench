import assert from "node:assert/strict";
import https from "node:https";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { parseFeed, publicLink } from "../plugins/topic-brief/feed.mjs";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

const at = day => Date.parse(`2026-09-${day}T08:00:00+08:00`);
const source = { name: "示例周刊", url: "https://feed.example.org/rss" };
const rss = items => `<rss version="2.0"><channel>${items.join("")}</channel></rss>`;
function article(slug, title, time, summary = "") {
  return `<item><title>${title}</title><link>https://news.example.org/${slug}</link>
    <pubDate>${new Date(time).toUTCString()}</pubDate><description><![CDATA[${summary}]]></description></item>`;
}
const config = { topic: "制作技巧", keywords: ["剪辑"], sources: [source], limit: 1, time: "08:00", stateFile: ":memory:" };
const signal = new AbortController().signal;

test("RSS and Atom retain article provenance and resolve relative alternate links", () => {
  const item = parseFeed(rss([article("one?utm_source=test#section", "采访 &amp; 剪辑", at(10), "<b>剪辑</b>")]), source)[0];
  assert.equal(item.key, "https://news.example.org/one");
  assert.equal(item.url, "https://news.example.org/one?utm_source=test#section");
  assert.equal(item.title, "采访 & 剪辑");
  assert.equal(item.summary, "剪辑");
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://news.example.org/archive/">
    <entry><title>剪辑演示</title><link rel="self" href="api"/><link rel="alternate" href="article"/>
    <published>2026-09-10T08:00:00+08:00</published><updated>2026-09-11T00:00:00Z</updated></entry></feed>`, source);
  assert.equal(atom[0].url, "https://news.example.org/archive/article");
  assert.equal(atom[0].source, source.name);
  assert.equal(atom[0].time, at(10));
  assert.throws(() => parseFeed("<html/>", source), /订阅源/u);
  assert.throws(() => parseFeed("<!DOCTYPE rss><rss/>", source), /DTD/u);
  for (const url of ["http://feed.example.org", "https://127.0.0.1/feed", "https://[::1]/", "https://x:y@host.test/"]) {
    assert.equal(publicLink(url), null);
  }
});

test("an edition waits for its time, filters fresh matches and changes future ranking from replay-safe owner feedback", async t => {
  const texts = [];
  let calls = 0;
  const fetchFeed = async () => {
    calls++;
    return parseFeed(rss([article("a", "重复镜头剪辑", at(10)), article("a?utm_medium=other", "重复镜头剪辑", at(10)),
      article("b", "采访收音", at(10) - 100, "降噪剪辑"), article("c", "片头剪辑", at(10) - 50),
      article("past", "剪辑旧闻", at(10) - 8 * 86_400_000), article("future", "剪辑预告", at(30)),
      article("offtopic", "机器学习", at(10))]), source);
  };
  const brief = openTopicBrief(config, { fetchFeed, notify: async item => { texts.push(item.text); return { ...item, status: "queued" }; } });
  t.after(brief.close);
  await brief.run(at(10) - 1, signal);
  assert.equal(calls, 0);
  await brief.run(at(10), signal);
  await brief.run(at(10) + 100, signal);
  assert.equal(calls, 1);
  assert.match(texts[0], /1\. 重复镜头剪辑\n示例周刊 · 2026-09-10 08:00 北京时间\n命中「剪辑」/u);
  const { handle } = brief.command;
  assert.match(handle({ id: "more", text: "主题晨报 多看 降噪" }), /从下一期/u);
  handle({ id: "block", text: "主题晨报 屏蔽 降噪" });
  handle({ id: "more", text: "主题晨报 多看 降噪" });
  assert.match(handle({ id: "check", text: "主题晨报 偏好" }), /屏蔽 降噪/u);
  await brief.run(at(11), signal);
  assert.match(texts[1], /片头剪辑/u);
  handle({ id: "reset", text: "主题晨报 恢复 降噪" });
  handle({ id: "boost", text: "主题晨报 多看 降噪" });
  await brief.run(at(12), signal);
  assert.match(texts[2], /采访收音[\s\S]*偏好「降噪」/u);
  for (const day of [13, 14, 15, 16]) await brief.run(at(day), signal);
  assert.equal(texts.length, 3);
});

test("opt-in Wiki ranking promotes review items without bypassing user blocks", async t => {
  const notices = [];
  const brief = openTopicBrief({ ...config, useWiki: true }, {
    fetchFeed: async () => parseFeed(rss([article("a", "剪辑基础", at(10)), article("b", "剪辑字幕", at(10) - 100),
      article("c", "剪辑收音", at(10) - 200)]), source),
    scoreKnowledgeRelevance: async texts => texts.map(text => text.includes("字幕") ? 2 : text.includes("收音") ? 1 : 0),
    notify: async notice => { notices.push(notice.text); return { id: notice.id, status: "queued" }; }
  });
  t.after(brief.close);
  brief.command.handle({ id: "block", text: "主题晨报 屏蔽 字幕" });
  await brief.run(at(10), signal);
  assert.match(notices[0], /剪辑收音[\s\S]*适合补充现有知识/u);
  assert.doesNotMatch(notices[0], /剪辑字幕/u);
});

test("failed sources retry and an unacknowledged edition reuses its original body after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-brief-retry-"));
  const settings = { ...config, stateFile: join(dir, "brief.sqlite") };
  const notices = [];
  let offline = true;
  const fetchFeed = async () => {
    if (offline) throw new Error("synthetic");
    return parseFeed(rss([article("one", "剪辑演示", at(10))]), source);
  };
  let brief = openTopicBrief(settings, { fetchFeed, notify: async item => { notices.push(item); throw new Error("lost acknowledgement"); } });
  t.after(async () => { brief.close(); await rm(dir, { recursive: true, force: true }); });
  await assert.rejects(brief.run(at(10), signal), /稍后重试/u);
  offline = false;
  await assert.rejects(brief.run(at(10), signal), /acknowledgement/u);
  brief.close();
  brief = openTopicBrief(settings, { fetchFeed: () => assert.fail("edition already saved"),
    notify: async item => { notices.push(item); return { id: item.id, status: "duplicate" }; } });
  await brief.run(at(10), signal);
  await brief.run(at(10), signal);
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[1], notices[0]);
});

test("two overlapping runs keep one edition and report a partially unavailable source", async t => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-brief-overlap-"));
  const offline = { name: "其他周刊", url: "https://offline.example.org/rss" };
  const settings = { ...config, stateFile: join(dir, "brief.sqlite"), sources: [source, offline] };
  const sources = new Map();
  const dependencies = {
    async fetchFeed(input) {
      if (input === offline) throw new Error("offline");
      return parseFeed(rss([article("available", "剪辑演示", at(10))]), source);
    },
    async notify(notice) {
      const status = sources.has(notice.id) ? "duplicate" : "queued";
      sources.set(notice.id, notice.text);
      return { id: notice.id, status };
    },
  };
  const first = openTopicBrief(settings, dependencies);
  const second = openTopicBrief(settings, dependencies);
  t.after(async () => { first.close(); second.close(); await rm(dir, { recursive: true, force: true }); });
  await Promise.all([first.run(at(10), signal), second.run(at(10), signal)]);
  assert.equal(sources.size, 1);
  assert.match(sources.values().next().value, /本期未取得：其他周刊/u);
});

test("configured plugin queues into the receiver, accepts bound-owner feedback and cancels a pending feed on shutdown", { timeout: 12_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-brief-plugin-"));
  const file = join(dir, "plugins.json");
  const settings = { ...config, time: "00:00", stateFile: join(dir, "brief.sqlite") };
  const module = fileURLToPath(new URL("../plugins/topic-brief/index.mjs", import.meta.url));
  const configure = () => writeFile(file, JSON.stringify({ plugins: [{ id: "topic", module, config: settings }] }));
  await configure();
  const db = new DatabaseSync(":memory:");
  const sent = [];
  const account = { owner: "synthetic-owner", bot: "synthetic-bot" };
  const receiver = createReceiver({ db, account, workbench: {}, dataDirectory: dir, transport: { send: async body => sent.push(body) } });
  const { promise: queued, resolve: received } = Promise.withResolvers();
  const { promise: requested, resolve: started } = Promise.withResolvers();
  let cancelled = false;
  const mockGet = t.mock.method(https, "get", (_url, _options, resolve) => {
    const xml = rss([article("test", "剪辑试验", Date.now() - 2000)]);
    resolve(Object.assign(Readable.from([Buffer.from(xml)]), { statusCode: 200 }));
    return new EventEmitter();
  });
  const options = { file, registerWechatCommand: receiver.registerWechatCommand,
    notify(...args) { const result = receiver.notify(...args); received(); return result; } };
  let stop;
  t.after(async () => { await stop?.(); db.close(); await rm(dir, { recursive: true, force: true }); });
  stop = await startConfiguredPlugins(options);
  await queued;
  const message = (id, sender, text) => ({ message_id: id, from_user_id: sender, to_user_id: account.bot,
    message_type: 1, context_token: "test-context", item_list: [{ type: 1, text_item: { text } }] });
  receiver.accept({ msgs: [message("other", "someone-else", "主题晨报 屏蔽 剪辑"), message("owner", account.owner, "主题晨报 多看 剪辑")] });
  while (await receiver.processOne(undefined, "conversation")) {}
  while (await receiver.deliverOne()) {}
  assert.equal(sent.length, 2);
  assert.ok(sent.some(text => text.includes("剪辑试验")));
  assert.ok(sent.some(text => text.includes("已多看「剪辑」")));
  await stop();
  settings.stateFile = join(dir, "next.sqlite");
  await configure();
  mockGet.mock.mockImplementation((_url, { signal }) => {
    started();
    const request = new EventEmitter();
    signal.addEventListener("abort", () => { cancelled = true; request.emit("error", signal.reason); }, { once: true });
    return request;
  });
  stop = await startConfiguredPlugins(options);
  await requested;
  await stop();
  assert.equal(cancelled, true);
});

test("an offline preview diagnoses malformed and oversized feeds and refuses redirects", async t => {
  const sources = ["格式", "过大", "跳转"].map((name, index) => ({ name, url: source.url + index }));
  const calls = [];
  t.mock.method(https, "get", (url, options, resolve) => {
    calls.push(url);
    assert.equal(typeof options.lookup, "function");
    const index = sources.findIndex(entry => entry.url === url);
    const body = index === 1 ? Buffer.alloc(1024 * 1024 + 1) : Buffer.from("<html/>");
    resolve(Object.assign(Readable.from([body]), { statusCode: index === 2 ? 302 : 200, headers: {} }));
    return new EventEmitter();
  });
  const brief = openTopicBrief(config);
  t.after(brief.close);
  const preview = await brief.preview({ ...config, sources }, at(10), signal);
  assert.deepEqual(calls, sources.map(entry => entry.url));
  assert.deepEqual(preview.sources.map(item => item.reason), ["格式无效", "超过 1 MiB", "读取失败"]);
  assert.deepEqual(brief.days(), []);
});
