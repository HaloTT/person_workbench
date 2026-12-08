import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { publicVideo } from "../src/submissions/public-video-source.mjs";
import { createVideoDiscovery, openVideoDiscoveryStore } from "../src/submissions/video-discoveries.mjs";
import { discoveryIntent, matchesVideoVersion, searchVideoEvents } from "../src/submissions/video-discovery-search.mjs";
import { renderVideoNote } from "../src/video-notes/render.mjs";

const query = "帮我搜索演讲者近期的公开发言，找到视频链接，整理成阅读笔记给我";
const original = "https://www.youtube.com/watch?v=synthetic01";
const clip = "https://www.douyin.com/video/123";
const domestic = "https://www.bilibili.com/video/BV1234567890";
const evidence = "https://conference.example.org/session/1";
const event = { title: "合成演讲", original, evidence, published: "2026-11-14",
  versions: [{ ...publicVideo(original), full: true }, { ...publicVideo(clip), full: false }] };

async function finished(service, id) {
  for (let i = 0; i < 80; i++) {
    const row = service.get(id);
    if (row?.status !== "running") return row;
    await delay(20);
  }
  assert.fail("发现任务没有结束。");
}

test("search verifies URLs and dates, ranks events before selecting a domestic version", async () => {
  assert.equal(discoveryIntent(query), "note");
  assert.equal(discoveryIntent("帮我找演讲者最新的公开视频"), "search");
  assert.equal(discoveryIntent("查一下美联储主席最新讲话的报道，给我文字摘要，不要视频。"), null);
  const alternate = "https://www.youtube.com/watch?v=synthetic02";
  const unknown = "https://www.youtube.com/watch?v=synthetic03";
  const fabricate = "https://www.youtube.com/watch?v=synthetic04";
  const result = await searchVideoEvents(query, { now: new Date("2026-12-04T00:00:00Z"), generate: async (_prompt, _schema, _signal, opts) => {
    opts.onWebSearch({ results: [original, clip, domestic, evidence, alternate, unknown].map(url => ({ url })) });
    return { subject: "测试说话人", days: 30, count: 1, events: [
      { ...event, relevance: 90, attention: 100, versions: [...event.versions, { url: domestic, full: true }] },
      { ...event, original: alternate, relevance: 90, attention: 60, published: "2026-12-03" },
      { ...event, original: unknown, relevance: 100, attention: 100, published: "" },
      { ...event, original: fabricate, relevance: 100, attention: 100 },
    ] };
  } });
  assert.deepEqual(result.candidates, [unknown]);
  assert.equal(result.events[0].original, original);
  assert.deepEqual(result.events[0].versions.map(item => item.url), [domestic, original, clip]);
});

test("an earlier verified livestream date takes precedence over a newer standalone upload", async () => {
  const premiere = "https://conference.example.org/premiere/1";
  const result = await searchVideoEvents(query, { now: new Date("2026-12-04T00:00:00Z"), generate: async (_prompt, _schema, _signal, opts) => {
    opts.onWebSearch({ results: [original, evidence, premiere, clip].map(url => ({ url })) });
    return { days: 30, events: [{ ...event, first_live: "2026-11-02", first_live_evidence: premiere }] };
  } });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.candidates, []);
});

test("a different recording of the same speaker is excluded from versions and archived links", () => {
  const primary = { url: original, duration_seconds: 1051 };
  assert.equal(matchesVideoVersion(event, primary, publicVideo(clip), { title: "测试说话人访谈", duration_seconds: 3596 }, "测试说话人"), false);
  assert.equal(matchesVideoVersion(event, primary, publicVideo(clip), { title: "测试说话人大会演讲", duration_seconds: 1051.3 }, "测试说话人"), true);
  assert.equal(matchesVideoVersion(event, primary, publicVideo(clip), {
    title: "测试说话人大会演讲，原片 https://www.youtube.com/watch?v=synthetic02", duration_seconds: 1051.3,
  }, "测试说话人"), false);
});

test("two workbench instances share a running request and can explicitly upgrade the same event", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-discovery-test-"));
  const databases = Array.from({ length: 2 }, () => new DatabaseSync(join(directory, "test.sqlite")));
  const notes = new Map();
  const submitted = [];
  let fullIsAvailable = false;
  let searches = 0;
  const options = {
    async search() { searches++; await delay(18); return { events: [event], subject: "测试说话人", candidates: [] }; },
    async submitVideo(url) {
      submitted.push(url);
      if (url === original && !fullIsAvailable) throw new Error("原片暂不可用。");
      const note = { task_id: url === original ? "full" : "clip", status: "complete" };
      notes.set(note.task_id, note);
      return note;
    },
    async getVideoTask(id) { return notes.get(id); }
  };
  const services = databases.map(db => createVideoDiscovery({ store: openVideoDiscoveryStore(db), ...options }));
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    for (const db of databases) db.close();
    await rm(directory, { recursive: true, force: true });
  });
  const [web, wechat] = services;
  const first = web.submit(query);
  assert.equal(wechat.submit(query).id, first.id);
  const result = await finished(web, first.id);
  assert.equal(searches, 1);
  assert.equal(result.notes[0].note_id, "clip");
  assert.deepEqual(submitted, [original, clip]);
  fullIsAvailable = true;
  const repeated = wechat.submit(query);
  assert.notEqual(repeated.id, first.id);
  const reused = (await finished(wechat, repeated.id)).notes[0];
  assert.equal(reused.upgrade_available, true);
  assert.equal(reused.reused, true);
  assert.deepEqual(submitted, [original, clip]);
  assert.equal(searches, 2);
  const upgrade = (await finished(web, web.redo(repeated.id, true).id));
  assert.equal(upgrade.notes[0].note_id, "full");
  assert.equal((await finished(web, web.submit(query).id)).notes[0].note_id, "full");
  assert.equal(web.get(first.id).notes[0].note_id, "clip");
});

test("the bound owner gets one discovery receipt and one private result message", async t => {
  const database = new DatabaseSync(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "workbench-wechat-discovery-test-"));
  t.after(async () => { database.close(); await rm(directory, { recursive: true, force: true }); });
  const output = [];
  let task = { id: 7, status: "running", query };
  const workbench = { videoDiscovery: { submit: () => task, get: () => task, list: () => [task] } };
  const receiver = createReceiver({ db: database, dataDirectory: directory, workbench, account: { owner: "owner", bot: "bot" },
    urlFor: async id => `https://reading.example.org/${id}`, transport: { async send(text) { output.push(text); } } });
  const incoming = { message_type: 1, message_id: 21, from_user_id: "owner", to_user_id: "bot", context_token: "context",
    item_list: [{ type: 1, text_item: { text: query } }] };
  receiver.accept({ msgs: [incoming, incoming] });
  await receiver.processOne(undefined, "conversation");
  await receiver.deliverOne();
  assert.match(output[0], /已受理视频解析 #搜7/u);
  receiver.accept({ msgs: [{ ...incoming, message_id: 22 }] });
  await receiver.processOne(undefined, "conversation");
  await receiver.deliverOne();
  assert.match(output[1], /#搜7 已在本会话受理/u);
  task = { ...task, status: "complete", notes: [{ note_id: "full", title: "合成演讲", original, reused: true }] };
  await receiver.processOne(undefined, "discovery");
  await receiver.deliverOne();
  assert.equal(output.length, 3);
  assert.match(output[2], /已复用已有笔记/u);
  assert.match(output[2], /https:\/\/reading\.example\.org\/full/u);
});

test("the reading page puts original and translation at one timestamp and links to overseas playback on demand", async () => {
  const html = await renderVideoNote({ title: "测试笔记", summary: "摘要", source: { ...publicVideo(original) },
    discovery: { original, domestic: clip, domesticFull: false },
    highlights: [{ start: 4, end: 8, title: "精华", summary: "依据" }],
    cleaned_transcript: [{ start: 4, end: 8, text: "A synthetic example.", translation: "一个合成示例。" }]
  }, { output: join(tmpdir(), "discovery-render.html") });
  assert.match(html, /00:04–00:08<\/span> A synthetic example\.<br><span lang="zh-CN">一个合成示例。/u);
  assert.ok(html.indexOf(clip) < html.indexOf(original));
  assert.match(html, /synthetic01&amp;t=4/u);
  assert.doesNotMatch(html, /(?:src|poster)="https:\/\/www\.youtube\.com/u);
});
