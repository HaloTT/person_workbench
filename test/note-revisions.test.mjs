import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { renderReadingRevisionEditor } from "../src/entries/reading-revision-editor.mjs";
import { renderReadingTitleEditor } from "../src/entries/reading-title-editor.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const original = [
  { start: 1.5, end: 4.25, text: "原始时间稿的第一句。" },
  { start: 4.25, end: 7, text: "原始时间稿的第二句。" },
];
function archive(store, key, overrides = {}) {
  const source = { platform: "upload", id: key.repeat(64), title: "合成录屏" };
  const { id } = store.registerSource("upload:" + source.id, source);
  store.markTranscriptReady(id, store.claimTranscription(id), original);
  store.saveNote(id, { source, title: "合成笔记", summary: "原始摘要", tags: ["金融"],
    highlights: [{ start: 1.5, end: 7, title: "曝光", summary: "演示曝光。" }],
    transcript: [{ heading: "第一节", text: "精炼文字" }],
    cleaned_transcript: [
      { ...original[0], text: "光全与景深", speaker: "讲者", translation: "合成译文", emphasis: ["光全", "景深"] },
      { ...original[1], text: "快门和速度" },
    ], ...overrides });
  return id;
}

async function fixture(t) {
  const temp = await mkdtempDisposable(tmpdir() + "/workbench-revision-");
  const path = temp.path + "/notes.sqlite";
  const connections = [];
  t.after(async () => {
    for (const workbench of connections) await workbench.close();
    await temp.remove();
  });
  function connect() {
    const store = openStore(path);
    const workbench = createWorkbench({ store, dataDirectory: temp.path });
    connections.push(workbench);
    return { store, workbench, api: workbench.noteRevisions, wiki: createKnowledgeWiki({ store, dataDirectory: temp.path }) };
  }
  return { ...connect(), connect, path, dataDirectory: temp.path };
}

test("tag correction keeps the first archive window and rollback only changes the edited fields", async t => {
  const { store, workbench, api, connect } = await fixture(t);
  const stamp = Date.parse("2026-09-01T08:00:00+08:00");
  const clock = t.mock.method(Date, "now", () => stamp);
  const id = archive(store, "a");
  clock.mock.restore();
  const saved = store.findById(id).note;
  const personal = store.readingFeedback.savePersonalText(id, { text: "手写记录", revision: 0 });
  const initial = await workbench.getVideoTask(id);
  const range = tag => store.listArchivedNotes({ tag, after: "2026-08-31T00:00:00Z", through: "2026-09-01T00:00:00Z" }).notes;
  assert.equal(range("金融").length, 1);
  const edit = { revision: 0, edits: { tags: [" 摄影 ", "摄影", "景深"] } };
  assert.equal(api.save(id, edit).revision, 1);
  assert.equal(range("金融").length, 0);
  assert.equal(range("摄影")[0].archivedAt, new Date(stamp).toISOString());
  assert.deepEqual(api.read(id).tags, ["摄影", "景深"]);
  assert.equal(api.save(id, { ...edit, revision: 1 }).revision, 1);
  assert.throws(() => api.save(id, edit), { statusCode: 409 });

  const revised = api.save(id, { revision: 1, edits: { summary: "修订摘要", cleaned_transcript: [{ index: 0, text: "光圈与景深" }],
    transcript: [{ index: 0, text: "精炼修订" }] } });
  assert.equal(revised.revision, 2);
  const note = store.findById(id).note;
  assert.deepEqual(note.cleaned_transcript[0], { ...saved.cleaned_transcript[0], text: "光圈与景深", emphasis: ["景深"] });
  assert.deepEqual(note.highlights, saved.highlights);
  assert.equal(note.transcript[0].heading, "第一节");
  assert.deepEqual(workbench.getTranscript(id).transcript, original);
  assert.ok(store.searchArchivedClips(["光圈"], 10).some(row => row.start === 1.5 && row.end === 4.25));
  await workbench.getVideoTask(id);
  assert.deepEqual(JSON.parse(await readFile(initial.note_path, "utf8")), note);
  workbench.renameVideoNote(id, "保留新标题");

  const other = connect();
  assert.equal(other.api.read(id, 0).history.at(-1).saved_at, stamp);
  assert.deepEqual(other.api.read(id, 1).tags, ["摄影", "景深"]);
  assert.equal(other.api.read(id, 1).summary, saved.summary);
  const restored = other.api.save(id, { revision: 2, restore: 0 });
  assert.equal(restored.revision, 3);
  assert.equal(restored.history[0].restored_from, 0);
  assert.deepEqual(store.findById(id).note, { ...saved, title: "保留新标题" });
  assert.equal(range("金融")[0].archivedAt, new Date(stamp).toISOString());
  assert.deepEqual(store.readingFeedback.getPersonalText(id), personal);
  assert.equal(api.read(id, 2).transcript[0].text, "精炼修订");
  assert.equal(api.save(id, { revision: 3, restore: 2 }).revision, 4);
  assert.deepEqual(store.findById(id).note, { ...note, title: "保留新标题" });
});

test("references are checked on edits and rollback, with precise overlap and preserved evidence", async t => {
  const { store, wiki, api, dataDirectory } = await fixture(t);
  const goal = store.goals.save({ title: "曝光控制" });
  const point = { title: "光圈", reason: "合成重点", goal_id: goal.id, goal_title: goal.title,
    start: 1.5, end: 4.25, coverage: "unknown" };
  const id = archive(store, "a", { personal_points: [point] });
  const refs = [{ task_id: id, start: 1.5, end: 4.25 }];
  archive(store, "b", { personal_points: [{ ...point, coverage: "covered",
    comparison: { ...refs[0], title: "合成参照", type: "note" } }] });
  wiki.save({ name: "合成主题", points: [{ text: "景深", refs }], questions: [{ question: "如何控制？", answer: "光圈", refs }] });
  store.mastery.record({ goal_id: goal.id, topic: "光圈", kind: "application", text: "试过调整光圈。", refs });
  store.readingFeedback.saveQuestions(id, [{ id: "q", topic: "光圈", prompt: "选择", options: ["甲", "乙"],
    correct_choice: 0, explanation: "依据", evidence: { ...refs[0], quote: original[0].text } }]);
  const answer = store.readingFeedback.answer(id, "q", 1);
  assert.equal(api.save(id, { revision: 0, edits: { tags: [] } }).revision, 1);
  assert.equal(api.save(id, { revision: 1, edits: { cleaned_transcript: [{ index: 1, text: "相邻段落" }] } }).revision, 2);
  const change = { revision: 2, edits: { cleaned_transcript: [{ index: 0, text: "光圈" }] } };
  const warning = api.save(id, change);
  assert.deepEqual(warning.review.map(item => item.kind).sort(), ["主题", "问答", "掌握证据", "自测", "个人重点", "对照笔记"].sort());
  assert.ok(warning.review.every(item => item.start === 1.5 && item.end === 4.25));
  assert.equal(api.read(id).revision, 2);
  const changed = api.save(id, { revision: 2, edits: { summary: "摘要更正" }, confirmation: warning.confirmation });
  assert.notEqual(changed.confirmation, warning.confirmation);
  assert.equal(api.read(id).revision, 2);
  const updated = api.save(id, { ...change, confirmation: warning.confirmation });
  assert.equal(updated.revision, 3);
  assert.deepEqual(updated.review, warning.review);
  assert.equal(updated.history[0].review_count, 6);
  const back = api.save(id, { revision: 3, restore: 2 });
  assert.ok(back.confirmation);
  assert.equal(api.save(id, { revision: 3, restore: 2, confirmation: back.confirmation }).revision, 4);
  assert.deepEqual(api.read(id, 3).review, warning.review);
  assert.deepEqual(store.readingFeedback.get(id), answer);
  assert.deepEqual(wiki.read("合成主题").questions[0].refs, refs);
  await writeFile(dataDirectory + "/wiki/损坏.md", "无法识别的合成数据");
  assert.ok(api.save(id, { revision: 4, edits: { summary: "另一次更正" } }).review.some(item => item.kind === "检查未完成"));
});

test("legacy notes without timestamps, tags or timed rows remain editable without inventing archive data", async t => {
  const { path, store, connect } = await fixture(t);
  const id = archive(store, "a", { tags: undefined, cleaned_transcript: undefined });
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP TABLE note_revisions; DROP INDEX submissions_archive_time; ALTER TABLE submissions DROP COLUMN archived_at");
  legacy.close();
  const other = connect();
  assert.equal(other.api.read(id).history[0].saved_at, null);
  const before = other.store.findById(id).note;
  const saved = other.api.save(id, { revision: 0, edits: { tags: ["摄影"], transcript: [{ index: 0, text: "新段落" }] } });
  assert.deepEqual(saved.cleaned_transcript, []);
  assert.equal(saved.transcript[0].text, "新段落");
  assert.equal(other.store.listArchivedNotes({ tag: "摄影", after: "2000-01-01T00:00:00Z", through: "2100-01-01T00:00:00Z" }).notes.length, 0);
  other.api.save(id, { revision: 1, restore: 0 });
  assert.deepEqual(other.store.findById(id).note, before);
});

test("only owner sessions can view history, confirm cited changes and submit validated edits", async t => {
  const { workbench, store, wiki, dataDirectory } = await fixture(t);
  const id = archive(store, "a");
  const pending = store.registerSource("upload:" + "b".repeat(64), { platform: "upload", id: "b".repeat(64), title: "待处理" });
  wiki.save({ name: "私有主题", points: [{ text: "观点", refs: [{ task_id: id, start: 1.5, end: 7 }] }] });
  const origin = "https://notes.example";
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64), permanent: true });
  const owner = { Cookie: "session=owner", Origin: origin };
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === owner.Cookie };
  const server = createWebServer({ workbench, dataDirectory, readingLinks, readingOnly: true, remoteWorkspace });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const url = base + "/api/notes/" + id + "/revisions";
  const signed = readingLinks.urlFor(id).replace(origin, base);
  const patch = (body, headers = owner) => fetch(url, { method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const request = { revision: 0, edits: { summary: "新版 <标签> & 示例" } };
  assert.match(await (await fetch(signed, { headers: owner })).text(), /id="revision-open"/);
  const editable = await (await fetch(url, { headers: owner })).json();
  assert.equal(editable.cleaned_transcript[0].originalText, original[0].text);
  assert.equal((await fetch(url + new URL(signed).search)).status, 401);
  assert.equal((await patch(request, { Origin: origin })).status, 401);
  assert.equal((await patch(request, { ...owner, Origin: "https://other.example" })).status, 403);
  assert.equal((await patch(request, { ...owner, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(url.replace(id, pending.id), { headers: owner })).status, 404);
  assert.equal((await fetch(url + "?version=abc", { headers: owner })).status, 400);
  for (const edits of [{ title: "改名" }, { tags: [null] }, { tags: ["长".repeat(81)] }, { tags: Array(21).fill("甲") },
    { summary: "   " }, { cleaned_transcript: [{ index: 0, text: "更正", start: 7 }] },
    { transcript: [{ index: -1, text: "越界" }] }, { transcript: [{ index: 0, text: "甲" }, { index: 0, text: "乙" }] }]) {
    assert.equal((await patch({ revision: 0, edits })).status, 400);
  }
  assert.equal((await patch({ revision: 0, restore: 10 })).status, 404);
  const response = await patch(request);
  assert.equal(response.status, 409);
  const { confirmation, review } = await response.json();
  assert.equal(review[0].title, "私有主题");
  assert.equal(workbench.readArchivedNote(id).summary, "原始摘要");
  assert.equal((await patch({ ...request, confirmation })).status, 200);
  assert.equal((await patch(request)).status, 409);
  const previous = await (await fetch(url + "?version=0", { headers: owner })).json();
  assert.equal(previous.summary, "原始摘要");
  for (const link of [signed, signed + "&download=html"]) {
    const html = await (await fetch(link)).text();
    assert.match(html, /新版 &lt;标签&gt; &amp; 示例/);
    assert.doesNotMatch(html, /revision-open|reading-revision|原始摘要|私有主题|原始时间稿的第一句|原始时间稿的第二句/);
  }
});

test("only differing, exactly matched original text is returned, and only in the owner revision view", async t => {
  const { api, store, workbench, path } = await fixture(t);
  const id = archive(store, "a", { cleaned_transcript: [{ ...original[1], text: " " + original[1].text + " " }] });
  assert.equal(api.read(id).cleaned_transcript[0].originalText, undefined);
  const changed = api.save(id, { revision: 0, edits: { cleaned_transcript: [{ index: 0, text: "修订第二句" }] } });
  assert.equal(changed.cleaned_transcript[0].originalText, original[1].text);
  assert.ok(!JSON.stringify(changed).includes(original[0].text));
  const { note_path } = await workbench.getVideoTask(id);
  assert.doesNotMatch(await readFile(note_path, "utf8"), /originalText|原始时间稿的第一句/);
  assert.doesNotMatch(JSON.stringify(store.findById(id).note), /originalText|原始时间稿/);
  const restored = api.save(id, { revision: 1, restore: 0 });
  assert.equal(restored.cleaned_transcript[0].originalText, undefined);
  assert.equal(api.read(id, 1).cleaned_transcript[0].originalText, original[1].text);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.doesNotMatch(JSON.stringify(db.prepare("SELECT undo,review FROM note_revisions").all()), /originalText|原始时间稿的第一句/);
  } finally { db.close(); }
});

test("the toolbar keeps both editors regardless of which one consumes the title marker first", () => {
  const template = '<head></head><main><div class="note-tools"><!-- READING_TITLE_EDITOR --><!-- READING_SHARE --></div></main>';
  for (const [first, second] of [[renderReadingTitleEditor, renderReadingRevisionEditor], [renderReadingRevisionEditor, renderReadingTitleEditor]]) {
    const html = second(first(template, "test"), "test");
    assert.match(html, /class="note-tools"><div class="reading-title-editor"/);
    assert.equal(html.match(/id="revision-open"/g).length, 1);
    assert.match(html, /<!-- READING_SHARE -->/);
    assert.doesNotMatch(html, /READING_TITLE_EDITOR/);
  }
});

test("merged receipts and a removed completed task retain one revision log and all earlier references", async t => {
  const { store, wiki, api, dataDirectory } = await fixture(t);
  const url = "https://example.invalid/1";
  const earlierUrl = "https://example.invalid/alias";
  const source = { platform: "douyin", id: "1", url };
  const { id } = store.registerSource(url, source);
  const alias = store.recordResolutionFailure(earlierUrl, { stage: "resolution", message: "示例" }).id;
  store.registerSource(earlierUrl, source);
  store.markTranscriptReady(id, store.claimTranscription(id), original);
  store.saveNote(id, { title: "合成笔记", source, summary: "摘要", cleaned_transcript: original,
    highlights: [{ start: 1.5, end: 4.25, title: "片段", summary: "合成片段" }] });
  const ref = { task_id: alias, start: 1.5, end: 4.25 };
  const file = dataDirectory + "/wiki/旧出处.md";
  wiki.save({ name: "旧出处", points: [{ text: "知识点", refs: [ref] }] });
  await writeFile(file, (await readFile(file, "utf8")).replaceAll(id, alias));
  archive(store, "a", { personal_points: [{ title: "重点", comparison: { ...ref, title: "参照", type: "note" } }] });
  store.deleteTask(id);
  const input = { revision: 0, edits: { cleaned_transcript: [{ index: 0, text: "修订原话" }] } };
  const check = api.save(alias, input);
  assert.deepEqual(check.review.map(row => row.kind).sort(), ["主题", "对照笔记"].sort());
  assert.equal(api.save(id, { ...input, confirmation: check.confirmation }).revision, 1);
  assert.deepEqual(api.read(alias), api.read(id));
  assert.equal(api.read(id, 0).cleaned_transcript[0].text, original[0].text);
  assert.ok(!store.listRecent().some(row => row.id === id));
});

test("a plain LAN request cannot read private review titles or revise a note", async t => {
  const { workbench, store, dataDirectory } = await fixture(t);
  const id = archive(store, "a");
  const server = createWebServer({ workbench, dataDirectory, lanInterfaces: [{ address: "192.168.7.1", prefix: 24 }] });
  const [handle] = server.listeners("request");
  for (const method of ["GET", "PATCH"]) {
    const req = { method, url: "/api/notes/" + id + "/revisions", complete: true, headers: { host: "192.168.7.1:8787" },
      socket: { localAddress: "192.168.7.1", localPort: 8787, remoteAddress: "192.168.7.2" } };
    const res = { setHeader() {}, writeHead(code) { this.code = code; }, end() {} };
    await handle(req, res);
    assert.equal(res.code, 403);
  }
});

test("digest review follows Wiki source precedence and never changes the automatic ingestion queue", async t => {
  const { store, wiki, api, path } = await fixture(t);
  const id = archive(store, "a");
  const edits = { cleaned_transcript: [{ index: 0, text: "校正后的景深说明" }] };
  if (!store.wikiState) {
    // Legacy builds only have timestamp references.
    wiki.save({ name: "原话", points: [{ text: "观点", refs: [{ task_id: id, start: 1.5, end: 4.25 }] }] });
    assert.equal(api.save(id, { revision: 0, edits }).review[0].evidence, undefined);
    return;
  }
  const { createWikiService } = await import("../src/knowledge/wiki-service.mjs");
  let calls = 0;
  const service = createWikiService({ store, wiki, worker: false, generate: async (prompt, schema) => {
    calls++;
    if (schema.properties.checks) return { checks: [{ index: 0, verdict: "supported" }] };
    const { rows } = JSON.parse(prompt.split("\n").at(-1));
    return { points: [{ name: "原话", type: "方法", kind: "add", text: rows[0].text, quote: rows[0].text, row: 1,
      goals: [], aliases: [], relations: [], previous: "", reason: "合成示例" }] };
  } });
  t.after(() => service.close());
  service.archived(store.findById(id));
  await service.drain();
  const [ref] = wiki.read("原话").points[0].refs;
  assert.ok(ref.digest);
  store.wikiState.propose({ id: "test", name: "待审核观点", kind: "review", refs: [ref] });
  const before = store.wikiState.jobs();
  assert.equal(api.read(id).wiki_source, "original");
  const checked = api.save(id, { revision: 0, edits });
  assert.deepEqual(checked.review.map(item => item.evidence), ["retained", "retained"]);
  api.save(id, { revision: 0, edits, confirmation: checked.confirmation });
  assert.equal(service.excerpt(ref).text, original[0].text);
  assert.deepEqual(store.wikiState.jobs(), before);
  assert.equal(calls, 2);

  // A pre-migration note with no original time rows uses the cleaned text as evidence.
  const old = archive(store, "b");
  const legacy = new DatabaseSync(path);
  legacy.prepare("UPDATE submissions SET transcript = NULL WHERE id = ?").run(old);
  legacy.close();
  service.archived(store.findById(old));
  await service.drain();
  assert.equal(api.read(old).wiki_source, "cleaned");
  const check = api.save(old, { revision: 0, edits });
  assert.equal(check.review[0].evidence, "changed");
  api.save(old, { revision: 0, edits, confirmation: check.confirmation });
  assert.equal(api.save(old, { revision: 1, edits: { summary: "另一个摘要" } }).review[0].evidence, "stale");
  const restore = api.save(old, { revision: 1, restore: 0 });
  assert.equal(restore.review[0].evidence, "restored");
  api.save(old, { revision: 1, restore: 0, confirmation: restore.confirmation });
  assert.equal(wiki.check().ok, true);
  assert.equal(calls, 4);
});
