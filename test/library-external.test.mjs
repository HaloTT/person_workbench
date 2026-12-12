import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createLibrary } from "../src/knowledge/library.mjs";
import { libraryFixture } from "./library-fixture.mjs";

const digest = text => createHash("sha256").update(text).digest("hex");
const first = "ext-" + "a".repeat(64);
const second = "ext-" + "b".repeat(64);
const title = "声音手册";
const intro = "样例🎤\n";
const excerpt = "采访时留三秒环境声。";
const version = { task_id: first, start: intro.length, end: intro.length + excerpt.length, digest: digest(excerpt) };

function importedWiki(goalId) {
  const records = [
    { id: second, title, created_at: "2026-11-02T16:00:00Z", text: "采访时留五秒环境声。" },
    { id: first, title, created_at: "2026-11-02T15:59:59Z", text: intro + excerpt + "\n本段不应进入预览" },
    { id: "ext-" + "c".repeat(64), title: "讲义", created_at: "2026-10-10T01:00:00Z",
      text: Array.from({ length: 18 }, (_, i) => "分页段落 " + i).join("\n") }
  ];
  const transfer = {
    list: () => [{ id: "ext-broken", title: "损坏记录", error: "损坏" },
      { id: "ext-removed", title: "已移走", created_at: "2026-09-01T00:00:00Z" },
      ...records.map(({ text, ...info }) => ({ ...info, filename: "不可见文件", url: "https://private.example" }))]
  };
  function source(id) {
    const { text } = records.find(item => item.id === id);
    const transcript = [...text.matchAll(/[^\n]+/gu)].map(match =>
      ({ start: match.index, end: match.index + match[0].length, text: match[0] }));
    return { text, transcript, source: { title } };
  }
  function verify(refs, { sources = new Map() } = {}) {
    return refs.map(ref => {
      sources.set(ref.task_id, { title });
      const actual = digest(source(ref.task_id).text.slice(ref.start, ref.end));
      if (ref.digest && ref.digest !== actual) throw new Error("引用的资料已变化。");
      return { ...ref, digest: actual };
    });
  }
  return { transfer, source, verify, names: () => ["采访准备"], read: () => ({
    name: "采访准备", goals: [goalId], questions: [], points: [{ text: "旧做法", refs: [version] }]
  }) };
}

test("imported text is identified by document and excerpt versions, with character ranges and no raw document", async t => {
  const { store, goal } = await libraryFixture(t);
  const library = createLibrary({ store, wiki: importedWiki(goal.id) });
  const { groups, facets } = library.search({ query: "声音手册 环境声" });
  assert.ok(facets.sources.includes("external"));
  assert.deepEqual(groups.external.map(row => row.task_id), [second, first]);
  assert.deepEqual(groups.external[1], { title, ...version, archived_at: Date.parse("2026-11-02T15:59:59Z") });
  assert.notEqual(groups.external[0].digest, groups.external[1].digest);
  assert.doesNotMatch(JSON.stringify(groups), /不可见文件|private\.example|本段不应进入预览|三秒环境声/);
  assert.deepEqual(library.search({ kind: "external", from: "2026-11-03" }).groups.external.map(row => row.task_id), [second]);
  assert.deepEqual(library.search({ goal: goal.id, source: "external" }).groups.external.map(row => row.task_id), [first]);
  for (const options of [{ source: "upload" }, { tag: "音频" }, { read: "unread" }, { goal: "other" }]) {
    assert.deepEqual(library.search({ ...options, kind: "external" }).groups, {});
  }
  assert.equal(library.search({ source: "external" }).groups.external.length, 3);
});

test("only matching character ranges are paged, missing sources and older Wiki stores do not break results", async t => {
  const { store, goal, library: legacy } = await libraryFixture(t);
  const library = createLibrary({ store, wiki: importedWiki(goal.id) });
  const query = { kind: "external", query: "分页段落" };
  const page = library.search(query);
  assert.equal(page.more, true);
  assert.equal(page.groups.external.length, 15);
  const next = library.search({ ...query, page: 2 });
  assert.equal(next.more, false);
  assert.deepEqual(next.groups.external.map(row => row.digest), [15, 16, 17].map(i => digest("分页段落 " + i)));
  assert.deepEqual(legacy.search(query).groups, {});
  assert.equal(legacy.search({ query: "环境声" }).groups.clips.length, 1);
  assert.ok(!legacy.search({}).facets.sources.includes("external"));
});

test("mixed references retain supplied titles and version digests without converting text into video", async t => {
  const { store, ref, goal } = await libraryFixture(t);
  const refs = [{ ...version, title: "已验证的文字标题" }, { ...ref, digest: digest("视频引文") }];
  const mixed = { ...store, mastery: { list: () => [{ topic: "环境声", text: "对照", refs }] } };
  const library = createLibrary({ store: mixed, wiki: importedWiki(goal.id) });
  const results = input => library.search({ kind: "observations", ...input }).groups.observations[0].refs;
  assert.deepEqual(results({}), [refs[0], { ...refs[1], title: "录音课" }]);
  assert.deepEqual(results({ source: "external" }), [refs[0]]);
  assert.deepEqual(results({ source: "upload" }), [{ ...refs[1], title: "录音课" }]);
});

test("a text citation uses the Wiki character route while a video keeps both timestamps", async t => {
  const original = globalThis.document;
  globalThis.document = { querySelector: () => null, createElement: tag => ({ tag }) };
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  const { clipLink } = await import("../src/entries/web/library-comparisons.js");
  const text = clipLink(version, title);
  assert.equal(text.href, `/#wiki/source/${first}/${version.start}/${version.end}`);
  assert.match(text.textContent, /字符/);
  assert.doesNotMatch(text.textContent, /秒/);
  const video = clipLink({ task_id: "video", start: 12.5, end: 18.5 }, "原片");
  assert.equal(video.href, "/notes/video/#t=12.5,18.5");
  assert.match(video.textContent, /秒/);
});

test("the installed Wiki supports video-only archives and verifies mixed citations after transfer is available", async t => {
  const { library, wiki, ref } = await libraryFixture(t);
  const refs = [ref];
  if (wiki.transfer) {
    const source = await wiki.transfer.importSource({ title, text: intro + excerpt + "\n不可见尾段" });
    refs.push({ ...version, task_id: source.id });
  }
  wiki.save({ name: "混合依据", points: [{ text: "混合检索", refs }],
    questions: [{ question: "混合检索？", answer: "分别核对", refs }] });
  const { groups } = library.search({ query: "混合检索" });
  for (const row of [groups.points[0], groups.questions[0]]) {
    assert.equal(row.refs[0].title, "录音课");
    assert.equal(row.refs.length, refs.length);
    if (wiki.transfer) assert.deepEqual(row.refs[1], { ...refs[1], title });
  }
});
