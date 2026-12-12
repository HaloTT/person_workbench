// Run with node scripts/check-wechat-wiki.mjs [checkout]. All state is temporary.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(process.argv[2] || fileURLToPath(new URL("../", import.meta.url)));
const load = file => import(pathToFileURL(join(root, "src", file)));
const { openLocalWorkbench } = await load("local-workbench.mjs");
const { openStore } = await load("submissions/store.mjs");
const { createKnowledgeWiki } = await load("knowledge/wiki.mjs");
const { evidenceDigest } = await load("knowledge/video-references.mjs");
const { createReceiver } = await load("entries/wechat/receiver.mjs");
const { saveWechatCapabilities } = await load("entries/wechat/capabilities.mjs");
const { wechatReceiverDatabasePath } = await load("entries/wechat/outbox.mjs");
const { createWechatConversationViewer } = await load("entries/wechat/activity.mjs");
const { startConfiguredPlugins } = await load("entries/local-plugins.mjs");
const { loadPluginWorkspaces } = await load("entries/plugin-workspaces.mjs");
const { publishPluginReadingPage } = await load("entries/plugin-reading.mjs");

const account = { bot: "synthetic-bot", owner: "synthetic-owner", token: "synthetic-token", origin: "https://ilinkai.weixin.qq.com" };
function message(message_id, text) {
  return { message_id, message_type: 1, from_user_id: account.owner, to_user_id: account.bot,
    context_token: "synthetic-context", item_list: [{ type: 1, text_item: { text } }] };
}

function fixture(t, beforeSynthesis) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "wechat-wiki-check-"));
  const previous = process.env.WORKBENCH_DATA_DIR;
  process.env.WORKBENCH_DATA_DIR = dataDirectory;
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Offline test"); });
  let db, store, workbench;
  t.after(async () => {
    await workbench?.close();
    store?.close();
    db?.close();
    if (previous === undefined) delete process.env.WORKBENCH_DATA_DIR;
    else process.env.WORKBENCH_DATA_DIR = previous;
    rmSync(dataDirectory, { recursive: true, force: true });
    assert.equal(fetch.mock.callCount(), 0);
  });

  const dir = join(dataDirectory, "wechat");
  mkdirSync(dir);
  writeFileSync(join(dir, "account.json"), JSON.stringify(account));
  db = new DatabaseSync(wechatReceiverDatabasePath(dir, account));
  store = openStore(join(dataDirectory, "workbench.sqlite"));
  const wiki = createKnowledgeWiki({ dataDirectory, store });
  const id = "b".repeat(64);
  const task = store.registerSource("upload:" + id, { id, platform: "upload", title: "合成录音" });
  const clips = [{ start: 2, end: 6, text: "采访收音要采集环境声。" }, { start: 15, end: 23, text: "采访收音须保留自然呼吸声。" }];
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), clips);
  store.saveNote(task.id, { source: task.source, title: "合成录音", highlights: [], summary: "示例" });
  const refs = clips.map(({ start, end, text }) => ({ task_id: task.id, start, end, digest: evidenceDigest(text) }));
  const goal = store.goals.save({ title: "合成采访练习" });
  wiki.save({ name: "采访收音", goals: [goal.id], points: clips.map(({ text }, i) => ({ text, refs: [refs[i]] })) });
  ({ workbench } = openLocalWorkbench({ wikiWorker: false, wikiGenerate: null }));
  const history = [], replies = [], links = [];
  let query;
  async function generate(prompt, schema) {
    const input = JSON.parse(prompt.split("\n").at(-1));
    if (schema.properties.claims) {
      await beforeSynthesis?.(settings);
      return { claims: input.evidence.map(({ text, id }) => ({ text, supports: [{ id, quote: text }] })) };
    }
    history.push(input.history);
    return { action: "knowledge_answer", text: query, ticket: 0, facts: [], continue: false };
  }
  const open = () => createReceiver({ db, account, dataDirectory, workbench, generate,
    transport: { send: async text => replies.push(text) },
    urlFor(id) { links.push(id); return "https://example.test/synthetic?key=demo"; } });
  let receiver = open();
  async function ask(id, text, term = "采访收音", extra = {}) {
    query = term;
    receiver.accept({ msgs: [{ ...message(id, text), ...extra }] });
    assert.equal(await receiver.processOne(undefined, "conversation"), true);
    assert.equal(await receiver.deliverOne(), true);
    assert.equal(replies.length, 1);
    return replies.pop();
  }
  const restart = () => { receiver = open(); return receiver; };
  const saved = () => wiki.list().filter(item => item.kind === "qa").map(item => wiki.read(item.name));
  const settings = patch => saveWechatCapabilities(dataDirectory, patch);
  return { db, dataDirectory, workbench, wiki, refs, ask, history, links, saved, settings, restart };
}

test("recent context, two ranges of one video, replay, explicit save and undo across receiver restarts", async t => {
  const { workbench, wiki, refs, ask, history, links, saved, restart } = fixture(t);
  const original = wiki.source(refs[0].task_id);
  const question = "室内采访收音有哪些经验？";
  const answer = await ask(1, question);
  assert.match(answer, /根据本地资料归纳/u);
  assert.match(answer, /保存问答 #1/u);
  assert.match(answer, /0:02–0:06/u);
  assert.match(answer, /0:15–0:23/u);
  assert.deepEqual(answer.match(/\?key=demo#t=[\d,]+/gu)?.sort(), ["?key=demo#t=15,23", "?key=demo#t=2,6"]);
  assert.deepEqual(links, refs.map(ref => ref.task_id));
  const receiver = restart();
  receiver.accept({ msgs: [message(1, question)] });
  assert.equal(await receiver.processOne(undefined, "conversation"), false);
  assert.equal(await receiver.deliverOne(), false);
  await ask(2, "那室外呢？");
  assert.ok(history.at(-1).some(row => row.text.includes(question)));
  assert.deepEqual(saved(), []);
  assert.match(await ask(3, "保存问答 #1"), /已保存到 Wiki.*撤销保存 #1/u);
  assert.match(await ask(4, "保存问答 #1"), /未重复写入/u);
  assert.equal(saved().length, 1);
  const [page] = saved();
  assert.equal(page.questions[0].question, question);
  assert.deepEqual(page.questions[0].refs, refs);
  assert.deepEqual(page.related, ["采访收音"]);
  assert.equal(workbench.searchKnowledge("室内采访收音").questions.length, 1);
  restart();
  assert.match(await ask(5, "撤销保存 #1"), /已撤销/u);
  assert.match(await ask(6, "撤销保存 #1"), /暂无可撤销/u);
  assert.deepEqual(saved(), []);
  assert.equal(workbench.searchKnowledge("室内采访收音").questions.length, 0);
  assert.deepEqual(wiki.source(refs[0].task_id), original);
  const events = workbench.wiki.snapshot().history.filter(event => event.pages.includes(page.name));
  assert.deepEqual(events.map(event => event.action).sort(), ["微信问答保存", "微信问答撤销"].sort());
});

test("auto-save with recent history off, direct messages only, missing evidence and an edited file", async t => {
  const { dataDirectory, ask, history, saved, settings } = fixture(t);
  await ask(1, "上次采访怎样收音？");
  await settings({ conversationHistory: false, wikiAutoSave: true });
  assert.match(await ask(2, "下次采访收音有什么技巧？"), /已保存到 Wiki/u);
  assert.equal(history.at(-1)?.length ?? 0, 0);
  const [page] = saved();
  const path = join(dataDirectory, "wiki", page.name + ".md");
  const original = readFileSync(path, "utf8");
  const changed = original.replace("下次采访", "手工修订的采访");
  assert.notEqual(changed, original);
  writeFileSync(path, changed);
  assert.match(await ask(3, "撤销保存 #2"), /未能撤销/u);
  assert.equal(readFileSync(path, "utf8"), changed);
  assert.doesNotMatch(await ask(4, "引用的采访收音问题", "采访收音", { ref_msg: {} }), /已保存到 Wiki|保存问答 #/u);
  assert.doesNotMatch(await ask(5, "河谷地质？", "河谷地质"), /已保存到 Wiki|保存问答 #/u);
  assert.equal(saved().length, 1);
});

test("imported text keeps character offsets, source identity and digest through WeChat and Wiki undo", async t => {
  const { workbench, ask, links, saved, settings } = fixture(t);
  const { id } = await workbench.wiki.action({ action: "import", title: "原文示例", text: "合成示例\n曝光补偿先测光。" });
  const ref = { task_id: id, start: 5, end: 13, digest: evidenceDigest("曝光补偿先测光。") };
  await settings({ conversationHistory: false, wikiAutoSave: true });
  const body = await ask(1, "曝光补偿怎么做？", "曝光补偿");
  assert.match(body, /字符 5–13/u);
  assert.match(body, /本地资料 《原文示例》/u);
  assert.doesNotMatch(body, /https?:|#t=|0:05/u);
  assert.deepEqual(links, []);
  assert.match(body, /已保存到 Wiki/u);
  const [page] = saved();
  assert.deepEqual(page.questions[0].refs, [ref]);
  assert.deepEqual(workbench.wiki.excerpt(ref), { title: "原文示例", text: "曝光补偿先测光。" });
  assert.deepEqual(workbench.searchKnowledge("曝光补偿").questions[0].refs, [ref]);
  assert.deepEqual(workbench.topics.pending().questions, []);
  const { groups } = workbench.library.search({ query: "曝光补偿", kind: "questions" });
  assert.deepEqual(groups.questions[0].refs, [{ ...ref, title: "原文示例" }]);
  const event = workbench.wiki.snapshot().history.find(item => item.pages.includes(page.name));
  await workbench.wiki.action({ action: "undo", id: event.id });
  assert.deepEqual(saved(), []);
  assert.match(await ask(2, "撤销保存 #1"), /已撤销/u);
  assert.match(await ask(3, "撤销保存 #1"), /暂无可撤销/u);
  assert.equal(workbench.wiki.external(id).text, "合成示例\n曝光补偿先测光。");
});

test("turning off automatic archiving during synthesis prevents that answer from being saved", async t => {
  const { ask, saved, settings } = fixture(t, update => update({ wikiAutoSave: false }));
  await settings({ wikiAutoSave: true });
  assert.match(await ask(1, "采访收音怎么做？"), /未自动存入 Wiki.*保存问答 #1/u);
  assert.deepEqual(saved(), []);
  await settings({ videoLookup: false });
  assert.doesNotMatch(await ask(2, "保存问答 #1"), /已保存到 Wiki/u);
  assert.deepEqual(saved(), []);
  await settings({ videoLookup: true });
  assert.match(await ask(3, "保存问答 #1"), /已保存到 Wiki/u);
  await settings({ videoLookup: false });
  assert.match(await ask(4, "撤销保存 #1"), /已撤销/u);
  assert.deepEqual(saved(), []);
});

test("saving a draft rechecks imported evidence, then retries safely after restoring the original", async t => {
  const { workbench, ask, dataDirectory, saved } = fixture(t);
  const { id } = await workbench.wiki.action({ action: "import", title: "测光", text: "曝光补偿先测光。" });
  const path = join(dataDirectory, "wiki-sources", id + ".json");
  const original = readFileSync(path, "utf8");
  assert.match(await ask(1, "曝光补偿怎样做？", "曝光补偿"), /保存问答 #1/u);
  writeFileSync(path, original.replace("先测光", "先构图"));
  assert.match(await ask(2, "保存问答 #1"), /未能保存/u);
  assert.deepEqual(saved(), []);
  writeFileSync(path, original);
  assert.match(await ask(3, "保存问答 #1"), /已保存到 Wiki/u);
  assert.equal(saved()[0].questions[0].answer, "曝光补偿先测光。");
});

test("explicit Wiki permissions, scoped publications, notification retries and plugin shutdown", async t => {
  const { db, workbench, dataDirectory } = fixture(t);
  const attempts = [];
  const receiver = createReceiver({ db, account, dataDirectory, workbench, transport: {
    async send(text, context, id) {
      attempts.push({ text, id });
      if (attempts.length === 1) throw Object.assign(new Error("synthetic-secret"), { apiCode: -2 });
    }
  } });
  const file = join(dataDirectory, "plugins.json");
  const module = join(dataDirectory, "test-plugin.mjs");
  writeFileSync(module, [
    "export const workers = new Map();",
    "export function start(api) { workers.set(api.config.id, api); }",
    "export function createWebWorkspace({ notificationStatus, readPublishedPage, scoreKnowledgeRelevance }) {",
    "  return { title: '示例', pages: [{ id: 'show', title: '原稿', render: async () => JSON.stringify({",
    "    status: notificationStatus('one').status, html: await readPublishedPage('one'),",
    "    score: await scoreKnowledgeRelevance?.(['采访收音', '河谷地质'])",
    "  }) }] };",
    "}"
  ].join("\n"));
  const plugins = [true, false, "true", undefined].map((useWiki, i) => ({
    id: "sample-" + i, module, config: { id: "sample-" + i, useWiki }
  }));
  writeFileSync(file, JSON.stringify({ plugins }));
  const options = { file, dataDirectory, scoreKnowledgeRelevance: workbench.wiki.scoreKnowledgeRelevance };
  const stop = await startConfiguredPlugins({ ...options, notify: receiver.notify,
    publishReadingPage: (pluginId, page) => publishPluginReadingPage({ dataDirectory, pluginId, ...page,
      readingLinks: { pluginPageUrl: () => "https://example.test/edition" } }) });
  t.after(stop);
  const { workers } = await import(pathToFileURL(module));
  assert.equal(workers.size, plugins.length);
  const first = workers.get(plugins[0].id);
  assert.deepEqual(await first.scoreKnowledgeRelevance(["采访收音", "河谷地质"]), [1, 0]);
  for (const { id } of plugins.slice(1)) assert.equal(workers.get(id).scoreKnowledgeRelevance, undefined);
  await first.publishReadingPage({ id: "one", html: "<p>合成原稿</p>" });
  const notice = { id: "one", text: "合成提醒" };
  await first.notify(notice);
  await first.notify(notice);
  const pages = await loadPluginWorkspaces(options);
  const read = async i => JSON.parse(await pages[i].pages[0].render());
  const page = await read(0);
  assert.deepEqual(page.score, [1, 0]);
  assert.match(page.html, /合成原稿/u);
  assert.equal(page.status, "queued");
  for (let i = 1; i < plugins.length; i++) assert.deepEqual(await read(i), { status: "unknown", html: null });
  const viewer = createWechatConversationViewer(dataDirectory);
  receiver.accept({ msgs: [message("context", "合成会话")] });
  await receiver.deliverOne();
  assert.equal((await read(0)).status, "paused");
  const { items } = await viewer.notifications();
  assert.equal(items.length, 1);
  assert.doesNotMatch(JSON.stringify(items), /synthetic-secret|synthetic-context/u);
  await viewer.retry(items[0]);
  await receiver.deliverOne();
  assert.equal((await read(0)).status, "sent");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual((await viewer.notifications()).items[0].events.map(row => row.stage), ["paused", "resumed", "confirmed"]);
  await stop();
  await assert.rejects(first.scoreKnowledgeRelevance(["采访收音"]), { name: "AbortError" });
  await assert.rejects(first.notify(notice), { name: "AbortError" });
});

test("the daily brief uses the same authorized scores for web preview and WeChat, never overriding a block", async t => {
  const { openTopicBrief } = await load("../plugins/topic-brief/brief.mjs");
  const { createWebWorkspace } = await load("../plugins/topic-brief/workspace.mjs");
  const { pluginNotificationStatus } = await load("entries/wechat/notifications.mjs");
  const { workbench, dataDirectory, wiki, restart } = fixture(t);
  const initial = wiki.list();
  const receiver = restart();
  const now = Date.now();
  const signal = new AbortController().signal;
  const source = { name: "合成周刊", url: "https://feed.example.org/rss" };
  const config = { stateFile: join(dataDirectory, "brief.sqlite"), topic: "制作练习", keywords: ["制作"],
    time: "00:00", limit: 1, sources: [source], useWiki: true };
  const titles = ["制作字幕", "制作采访收音"];
  const fetchFeed = async () => titles.map((title, i) => ({
    title, summary: "", url: "https://example.org/" + i, key: "https://example.org/" + i,
    source: source.name, time: now - 1000 * i
  }));
  const { scoreKnowledgeRelevance } = workbench.wiki;
  const preview = async (useWiki, index) => {
    const web = createWebWorkspace({ config: { ...config, useWiki }, scoreKnowledgeRelevance },
      { fetchFeed, clock: () => now });
    const page = web.pages.find(item => item.id === "subscription");
    const form = new URLSearchParams({ action: "preview", topic: config.topic, keywords: "制作", time: config.time,
      limit: "1", sourceName: source.name, sourceUrl: source.url, useWiki: "true" });
    const searchParams = await page.submit({ form });
    const html = await page.render({ searchParams,
      formAction: { path: "/plugins/brief/subscription", token: "synthetic" } });
    const selected = html.split("未入选")[0];
    assert.ok(selected.includes(titles[index]), "preview should select " + titles[index]);
    assert.ok(!selected.includes(titles[1 - index]));
  };
  await preview(false, 0);
  await preview(true, 1);
  const brief = openTopicBrief(config, { fetchFeed, scoreKnowledgeRelevance,
    notify: notice => receiver.notify("brief", notice) });
  try {
    assert.deepEqual(brief.days(), []);
    brief.command.handle({ id: "block", text: "主题晨报 屏蔽 采访" });
    await preview(true, 0);
    brief.command.handle({ id: "restore", text: "主题晨报 恢复 采访" });
    await brief.run(now, signal);
    await brief.run(now, signal);
    assert.equal(brief.days().length, 1);
    const edition = brief.edition(brief.days()[0]);
    assert.equal(edition.selected[0].title, titles[1]);
    assert.match(edition.body, /制作采访收音[\s\S]*适合补充现有知识/u);
    assert.equal(pluginNotificationStatus(dataDirectory, "brief", edition.id).status, "queued");
    receiver.accept({ msgs: [message(1, "合成会话")] });
    await receiver.deliverOne();
    assert.equal(pluginNotificationStatus(dataDirectory, "brief", edition.id).status, "sent");
    assert.deepEqual(wiki.list(), initial);
  } finally { brief.close(); }
});
