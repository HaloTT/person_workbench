import assert from "node:assert/strict";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { recommendWithCodex } from "../src/video-notes/codex-personalization.mjs";
import { validatePersonalPoints } from "../src/video-notes/render.mjs";
import { libraryFixture } from "./library-fixture.mjs";

test("owner library filters the entire archive before paging and keeps handwriting separate", async t => {
  const { store, library, workbench, archive, wiki, goal, old, ref } = await libraryFixture(t);
  for (let i = 0; i < 52; i++) archive("新片 " + i, "另一次录环境声");
  store.mastery.record({ goal_id: goal.id, kind: "application", topic: "混音", text: "室内实践记录", refs: [ref] });
  store.mastery.record({ goal_id: goal.id, kind: "self_report", topic: "混音", text: "独立观察" });
  store.readingFeedback.saveQuestions(old, [{ id: "q", topic: "自测关键词", prompt: "环境声的用途？", options: ["甲", "乙"],
    correct_choice: 0, explanation: "用作声底。", evidence: { ...ref, quote: "先录环境声" }, goal_id: goal.id, goal_title: goal.title }]);
  store.readingFeedback.answer(old, "q", 1);
  store.readingFeedback.answer(old, "q", 0);
  wiki.save({ name: "后期", points: [{ text: "录音技巧", refs: [ref] }],
    questions: [{ question: "怎样降噪？", answer: "先取样", refs: [ref] }, { question: "设备型号？", answer: "待查", refs: [] }] });
  const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const filters = { tag: "音频", source: "upload", goal: goal.id, from: day, to: day, read: "read" };
  const search = (query, options = {}) => library.search({ ...filters, query, ...options }).groups;
  const [clip] = search("环境声").clips;
  assert.deepEqual([clip.task_id, clip.start, clip.end], [old, 12.5, 18.5]);
  assert.equal(search("用作声底").clips[0].task_id, old);
  assert.match(search("手写暗号").personal[0].text, /手写暗号/);
  assert.equal(search("录音技巧").points[0].refs[0].task_id, old);
  assert.equal(search("取样").questions[0].refs[0].task_id, old);
  assert.equal(search("自测关键词").feedback[0].correct, false);
  assert.equal(search("实践记录").observations[0].refs[0].task_id, old);
  assert.deepEqual(search("独立观察"), {});
  assert.equal(library.search({ goal: goal.id, query: "独立观察" }).groups.observations.length, 1);
  assert.equal(library.search({ query: "设备型号" }).groups.questions[0].refs.length, 0);
  assert.deepEqual(search("设备型号"), {});
  for (const mismatch of [{ source: "douyin" }, { goal: "other" }, { tag: "其他" }, { read: "unread" },
    { from: "2050-01-01", to: "" }, { from: "", to: "1999-01-01" }]) {
    assert.deepEqual(search("手写暗号", mismatch), {});
  }
  for (const invalid of [{ from: "2026-02-29" }, { from: "2026-02-01", to: "2026-01-01" },
    { kind: "__proto__" }, { read: "yes" }, { page: 0 }, { query: "a".repeat(301) }]) {
    assert.throws(() => library.search(invalid), { statusCode: 400 });
  }
  assert.equal(library.search({}).more, true);
  assert.equal(library.search({ page: 4 }).groups.notes.at(-1).task_id, old);
  assert.equal(library.search({ query: "环境声", kind: "clips", page: 4 }).groups.clips.at(-1).task_id, old);
  assert.deepEqual(Object.values(workbench.searchKnowledge("手写暗号")).flat(), []);
  assert.doesNotMatch(JSON.stringify(workbench.readArchivedNote(old)), /手写暗号/);
  assert.doesNotMatch(JSON.stringify(workbench.listArchivedNotes({ tag: "音频",
    after: "1999-01-01T00:00:00Z", through: "2050-01-01T00:00:00Z" })), /手写暗号/);
  store.readingFeedback.savePersonalText(old, { text: "", revision: 1 });
  assert.deepEqual(search("手写暗号"), {});
});

test("a new clip finds an early transcript beyond 30 unrelated videos and the default 50-row archive page", async t => {
  const { store, wiki, archive, goal, old, ref } = await libraryFixture(t);
  for (let i = 0; i < 55; i++) archive("园艺 " + i, "给花盆浇水。");
  const note = { title: "采访降噪", summary: "室内采访", highlights: [
    { title: "采访", start: 0.5, end: 8.25, summary: "室内录音建议直接降噪，不录环境声。" }
  ] };
  const contextFor = createPersonalizationContext({ store, wiki, goals: store.goals });
  const context = contextFor({ taskId: "new", note });
  assert.equal(context.evidence[0].task_id, old);
  assert.match(context.evidence[0].text, /环境声/);
  assert.ok(context.evidence.length <= 8);
  const [point] = await recommendWithCodex({ context, note }, { generate: async (prompt, schema) => {
    assert.doesNotMatch(prompt, /手写暗号/);
    const { evidence } = JSON.parse(prompt.split("\n").at(-1));
    assert.match(evidence[0].text, /环境声/);
    assert.ok(schema.properties.items.items.properties.coverage.enum.includes("different"));
    return { items: [{ goal_id: goal.id, candidate_id: "h1", coverage: "different", evidence_id: evidence[0].id,
      reason: "旧例先录环境声，新片在室内直接降噪。" }] };
  } });
  validatePersonalPoints([point], note);
  assert.deepEqual([point.coverage, point.start, point.end], ["different", 0.5, 8.25]);
  assert.deepEqual(point.comparison, { type: "note", title: "录音课", ...ref });
  const noMatch = contextFor({ taskId: old, note });
  assert.deepEqual(noMatch.evidence, []);
  const [pending] = await recommendWithCodex({ context: noMatch, note }, { generate: async () => ({
    items: [{ goal_id: goal.id, candidate_id: "h1", coverage: "different", evidence_id: "invented", reason: "虚构" },
      { goal_id: goal.id, candidate_id: "h1", coverage: "unknown", evidence_id: null, reason: "可以试用。" }]
  }) });
  assert.equal(pending.coverage, "unknown");
  assert.equal(pending.comparison, undefined);
});

test("relevance includes an old Wiki entry even when its page name ranks below 64 unrelated names", async t => {
  const { store, ref } = await libraryFixture(t);
  const wiki = {
    names: () => [...Array.from({ length: 65 }, (_, i) => "花卉" + i), "录音"],
    read: name => ({ questions: [], points: name === "录音" ? [{ text: "采访时先录声底", refs: [ref] }] : [] })
  };
  const { evidence } = createPersonalizationContext({ store, wiki, goals: store.goals })({
    taskId: "new", note: { title: "采访时先录声底" }
  });
  assert.ok(evidence.some(item => item.type === "wiki" && item.task_id === ref.task_id));
});

test("only the owner web session can search and correct, with stale-write protection, undo and no sharing", async t => {
  const { serve, store, workbench, library, archive, path, point, old } = await libraryFixture(t, { persistent: true });
  const id = archive("采访课", "采访时的录音", { personal_points: [point] });
  const origin = "https://notes.example";
  const cookie = "test=owner";
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64) });
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const base = await serve({ readingOnly: true, remoteWorkspace, readingLinks });
  const publicBase = await serve({ readingOnly: true, readingLinks });
  const request = (route, body, options = {}) => fetch((options.base ?? base) + "/api/library/" + route, {
    method: options.method ?? "POST", headers: { "content-type": "application/json",
      origin: options.origin ?? origin, cookie: options.guest ? "" : cookie }, body: JSON.stringify(body)
  });
  const query = { query: "手写暗号" };
  assert.equal((await request("search", query, { guest: true })).status, 401);
  assert.equal((await request("search", query, { base: publicBase })).status, 404);
  assert.equal((await request("search", query, { origin: "https://other.example" })).status, 403);
  assert.equal((await request("comparisons", { task_id: id }, { guest: true })).status, 401);
  const response = await request("search", query);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await response.json()).groups.personal[0].task_id, old);
  const { points: [first] } = await (await request("comparisons", { task_id: id })).json();
  const correct = data => request("comparisons", data, { method: "PUT" });
  const edit = { task_id: id, key: first.key, revision: 0, coverage: "different", reason: "纠正暗号" };
  assert.equal((await request("comparisons", edit, { method: "PUT", guest: true })).status, 401);
  assert.equal((await correct({ ...edit, coverage: "invalid" })).status, 400);
  assert.equal((await correct({ ...edit, task_id: old })).status, 409);
  assert.equal((await correct(edit)).status, 200);
  assert.equal((await correct(edit)).status, 409);
  const second = openStore(path);
  try { assert.equal(second.library.comparisons(id)[0].correction.coverage, "different"); }
  finally { second.close(); }
  assert.equal(library.search({ kind: "comparisons" }).groups.comparisons[0].comparisons[0].correction.reason, "纠正暗号");
  const page = await (await fetch(base + "/notes/" + id + "/", { headers: { cookie } })).text();
  assert.match(page, /data-library-task=/);
  for (const taskId of [old, id]) {
    const signed = new URL(readingLinks.urlFor(taskId));
    for (const suffix of ["", "&download=html"]) {
      const publicPage = await fetch(base + signed.pathname + signed.search + suffix);
      assert.equal(publicPage.status, 200);
      assert.doesNotMatch(await publicPage.text(), /手写暗号|纠正暗号|library-comparisons\.js|data-library-task/);
    }
    assert.doesNotMatch(JSON.stringify(workbench.readArchivedNote(taskId)), /手写暗号|纠正暗号/);
  }
  assert.equal(store.findById(id).note.personal_points[0].coverage, "additional");
  assert.equal((await correct({ ...edit, revision: 1, coverage: null })).status, 200);
  assert.equal(library.comparisons(id).points[0].correction, null);
});

test("late matches in long rows and long recordings survive the model input budget", async t => {
  const { store, wiki, archive, goal } = await libraryFixture(t);
  const topic = "压缩器侧链监听校准";
  const long = "花卉种植。".repeat(160) + topic;
  const id = archive("录音补充", long);
  const note = { title: "采访剪辑", highlights: [], cleaned_transcript: [] };
  for (let i = 1; i <= 99; i++) {
    const row = { start: i, end: i + .5 };
    note.highlights.push({ ...row, title: "讲解", summary: i === 76 ? topic : "流程" });
    note.cleaned_transcript.push({ ...row, text: i === 83 ? "前文".repeat(180) + topic : "课程介绍" });
  }
  const context = createPersonalizationContext({ store, wiki, goals: store.goals })({ taskId: "new", note });
  assert.equal(context.evidence[0].task_id, id);
  assert.ok(context.evidence[0].text.includes(topic));
  const [point] = await recommendWithCodex({ context, note }, { generate: async prompt => {
    const { evidence, candidates } = JSON.parse(prompt.split("\n").at(-1));
    assert.ok(candidates.length <= 52);
    assert.ok(candidates.some(row => row.id === "h76" && row.text.includes(topic)));
    assert.ok(candidates.some(row => row.id === "r83" && row.text.includes(topic)));
    return { items: [{ goal_id: goal.id, candidate_id: "r83", evidence_id: evidence[0].id,
      coverage: "covered", reason: "两边都有校准步骤。" }] };
  } });
  assert.deepEqual([point.start, point.end, point.comparison.start, point.comparison.end], [83, 83.5, 12.5, 18.5]);
});

test("a legacy note with a stale timecode stays pending and cannot be asserted as a match", async t => {
  const { library, archive, goal, old, point } = await libraryFixture(t);
  const id = archive("新采访", "录音", { personal_points: [
    { ...point, comparison: { ...point.comparison, start: 11 } }
  ] });
  const { points: [pending], comparisonLabels } = library.comparisons(id);
  assert.equal(pending.comparison, undefined);
  assert.match(comparisonLabels[pending.coverage], /待对照/);
  assert.throws(() => library.correct({ task_id: id, key: pending.key, revision: 0, coverage: "covered" }), { statusCode: 400 });
  const previous = archive("访谈更新", "录音", { personal_points: [point] });
  const ids = library.search({ goal: goal.id }).groups.notes.map(note => note.task_id);
  assert.ok(ids.includes(previous) && ids.includes(old));
});
