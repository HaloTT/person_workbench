import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { createWikiService } from "../src/knowledge/wiki-service.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";

const claim = "字幕应先核对人名。";
const audit = { checks: [{ index: 0, verdict: "supported", reason: "逐字核验" }] };

function fixture(t, { worker = false } = {}) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "wiki-workflow-"));
  const file = join(dataDirectory, "test.sqlite");
  const store = openStore(file);
  const goal = store.goals.save({ title: "视频制作" });
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const calls = [];
  let override = {};
  const generate = async (prompt, schema) => {
    calls.push(prompt);
    if (schema.properties.checks) return audit;
    if (schema.properties.claims) return { claims: [{ text: claim, supports: [{ id: 1, quote: "字幕" }] }] };
    const data = JSON.parse(prompt.split("\n").at(-1));
    const quote = data.rows[0].text;
    const point = { name: "字幕校对", type: "方法", aliases: ["人名检查"], relations: [], text: quote, row: 1, quote,
      kind: "add", reason: "新方法", previous: "", goals: [goal.id, "unknown"], ...override };
    return { points: [point] };
  };
  const service = createWikiService({ store, wiki, generate, worker });
  const app = createWorkbench({ dataDirectory, store, wiki: service });
  t.after(async () => { await app.close(); rmSync(dataDirectory, { recursive: true, force: true }); });
  const action = (action, fields) => service.action({ action, ...fields });
  let counter = 0;
  async function archive(text = claim) {
    const id = (++counter).toString().padStart(64, "0");
    const title = "合成视频 " + counter;
    const task = store.registerSource("upload:" + id, { platform: "upload", id, title });
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: 1.5, end: 3, text }]);
    const result = await app.saveVideoNote(task.id, { title, summary: "示例", highlights: [{ title, summary: "摘要", start: 1, end: 3 }] });
    assert.equal(result.status, "complete");
    return task.id;
  }
  return { archive, service, wiki, store, action, calls, file, dataDirectory, goal, propose: item => { override = item; } };
}

test("undo does not bring back a citation to a removed video or change other pages", async t => {
  const { archive, wiki, store } = fixture(t);
  const id = await archive();
  const create = name => wiki.save({ name, points: [{ text: claim, refs: [{ task_id: id, start: 1.5, end: 3 }] }] });
  const a = create("校对实例");
  const b = create("字幕方法");
  const record = wiki.commit([a, b].map(page => ({ name: page.name, remove: true, base_revision: page.revision })));
  const find = store.findById;
  store.findById = key => key === id ? undefined : find(key);
  assert.throws(() => wiki.undo(record), /历史出处无法核对/);
  assert.deepEqual(wiki.names(), []);
  store.findById = find;
  wiki.undo(record);
  assert.equal(wiki.names().length, 2);
});

test("a finished note triggers automatic Wiki ingestion independently of the reading page", async t => {
  const { service, archive, wiki, action, dataDirectory, propose, calls, goal } = fixture(t, { worker: true });
  const a = await archive();
  await service.drain();
  assert.equal(service.snapshot().jobs[0].status, "done");
  const first = wiki.read("字幕校对");
  assert.equal(first.points[0].refs[0].task_id, a);
  assert.deepEqual(first.goals, [goal.id]);
  assert.deepEqual(first.aliases, ["人名检查"]);
  assert.equal(service.snapshot().insights.goals[0].topics[0].status, "collected");
  assert.deepEqual(service.scoreKnowledgeRelevance(["字幕校对", "其他内容"]), [1, 0]);
  assert.ok(readFileSync(join(dataDirectory, "wiki", "_catalog", "index.md"), "utf8").includes("字幕校对"));
  assert.deepEqual(await action("batch"), { queued: 0 });
  assert.equal(calls.length, 2);
  propose({ name: "人名检查", kind: "support", previous: claim });
  const b = await archive("请先检查字幕中的人名。");
  await service.drain();
  assert.deepEqual(wiki.read(first.name).points[0].refs.map(r => r.task_id), [a, b]);
  const revision = wiki.read(first.name).revision;
  await action("retry", { id: b });
  await service.drain();
  assert.equal(wiki.read(first.name).revision, revision);
  assert.equal(wiki.history().length, 2);
  propose({ kind: "conflict", previous: claim });
  await archive("字幕无需核对人名。");
  await service.drain();
  assert.equal(wiki.read(first.name).revision, revision);
  const [review] = service.snapshot().reviews;
  assert.equal(review.before, claim);
  await action("decide", { id: review.id, accept: true });
  assert.match(wiki.read(first.name).points[1].text, /不同观点/);
  assert.equal(service.snapshot().reviews.length, 0);
  assert.ok(existsSync(join(dataDirectory, "wiki", "_catalog", "log.md")));
});

test("failed extraction cannot erase notes, personal text is opt-in, batching, retry, skip and independent evidence", async t => {
  const { service, archive, wiki, action, store, propose, calls } = fixture(t);
  await action("settings", { auto: false, weekly: false });
  const a = await archive();
  const b = await archive("第二条");
  store.readingFeedback.savePersonalText(a, { text: "私有想法", revision: 0 });
  assert.equal(service.snapshot().jobs.length, 0);
  await action("skip", { id: b });
  assert.deepEqual(await action("batch", { limit: 1 }), { queued: 1 });
  propose({ quote: "不存在的原话" });
  await service.drain();
  assert.equal(store.findById(a).status, "complete");
  assert.equal(service.snapshot().jobs.find(j => j.id === a).status, "failed");
  assert.equal(wiki.names().length, 0);
  propose({});
  await action("retry", { id: a });
  await service.drain();
  assert.ok(calls.every(prompt => !prompt.includes("私有想法")));
  const { id } = await action("personal", { id: a });
  assert.equal(service.external(id).text, "私有想法");
  await service.drain();
  assert.match(wiki.read("字幕校对").points[1].refs[0].task_id, /^ext-/);
  assert.equal(wiki.verify(wiki.read("字幕校对").points[1].refs).length, 1);
  assert.ok(calls.some(prompt => prompt.includes("私有想法")));
  const qa = await action("ask", { query: "字幕", save: true });
  assert.equal(wiki.read(qa.saved).kind, "qa");
  assert.ok(qa.refs.length);
  const filing = { name: qa.saved, index: 0, to: "字幕校对" };
  await action("file-answer", filing);
  await action("file-answer", filing);
  assert.equal(wiki.read(filing.to).questions.length, 1);
  assert.equal(wiki.read(filing.to).points.length, 2);
});

test("split, rename, merge, reverse links, guarded undo and stale review", async t => {
  const { archive, service, wiki, action, propose } = fixture(t);
  await archive();
  await archive("第二种字幕方法。");
  await service.drain();
  const original = wiki.read("字幕校对");
  const split = await action("split", { ...original, index: 1, to: "案例" });
  const changed = wiki.read(original.name);
  assert.deepEqual(changed.related, ["案例"]);
  const renamed = await action("rename", { ...wiki.read("案例"), to: "新案例" });
  assert.deepEqual(wiki.read(original.name).related, ["新案例"]);
  await assert.rejects(action("undo", { id: split }), /版本/);
  await action("undo", { id: renamed });
  assert.deepEqual(wiki.read(original.name).related, ["案例"]);
  const merged = await action("merge", { ...wiki.read("案例"), to: original.name });
  assert.equal(wiki.read(original.name).points.length, 2);
  propose({ kind: "rewrite", previous: claim });
  await archive("改写字幕。");
  await service.drain();
  const [review] = service.snapshot().reviews;
  const page = wiki.read(original.name);
  page.points[0].text = "人工更新";
  await action("edit", { page });
  await assert.rejects(action("decide", { id: review.id, accept: true }), /已.*变化/);
  await action("decide", { id: review.id, accept: false });
  await assert.rejects(action("undo", { id: merged }), /版本/);
  assert.equal(wiki.read(original.name).points[0].text, "人工更新");
});

test("changing words without changing timestamps invalidates the source and prevents it appearing in search", async t => {
  const { archive, service, wiki, store, file, action } = fixture(t);
  const id = await archive();
  await service.drain();
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE submissions SET transcript=? WHERE id=?").run(JSON.stringify([{ start: 1.5, end: 3, text: "修订后的原话" }]), id);
  } finally { db.close(); }
  assert.equal(createKnowledgeSearch({ wiki, store })("字幕").points.length, 0);
  const report = await action("check");
  assert.match(report.errors.join(" "), /原文已变化/);
  assert.equal((await action("batch")).queued, 1);
  await service.drain();
  const { jobs, reviews } = service.snapshot();
  assert.equal(jobs[0].status, "done");
  assert.equal(wiki.read("字幕校对").points[0].text, claim);
  for (const kind of ["stale", "review"]) {
    await action("decide", { id: reviews.find(row => row.kind === kind).id, accept: true });
  }
  const repaired = wiki.read("字幕校对");
  assert.equal(repaired.points[0].text, "修订后的原话");
  assert.equal(repaired.questions[0].answer, claim);
  assert.deepEqual(repaired.questions[0].refs, []);
  assert.equal(wiki.check().ok, true);
});

test("knowledge deduplication preserves decimal values and unit case", async t => {
  const { archive, service, wiki } = fixture(t);
  for (const speed of ["1.5 MB", "15 MB", "15 Mb"]) await archive("速率 " + speed);
  await service.drain();
  assert.deepEqual(wiki.read("字幕校对").points.map(p => p.text), ["速率 1.5 MB", "速率 15 MB", "速率 15 Mb"]);
});

test("a source can be restored with its Markdown and history, without restoring private reading records", async t => {
  const { service, wiki, action } = fixture(t);
  const input = { title: "文章", text: "字幕应先核对人名。" };
  await action("import", input);
  await service.drain();
  const saved = wiki.read("字幕校对");
  const backup = await action("backup");
  await action("star", saved);
  const preview = await action("preview", backup);
  await action("restore", { id: backup.id, token: preview.token });
  assert.equal(wiki.read(saved.name).revision, saved.revision);
  assert.ok(wiki.check().ok);
  assert.ok(wiki.history().length);
});
