import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { comparePoint } from "../src/entries/web/topic-tools.js";
import { createTopicOrganizer } from "../src/knowledge/topics.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";
import { openStore } from "../src/submissions/store.mjs";

function fixture(t) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "workbench-topic-test-"));
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const topics = createTopicOrganizer({ wiki, store });
  function archive(id, title) {
    const source = { platform: "upload", id: id.repeat(64), title };
    const task = store.registerSource("upload:" + source.id, source);
    const transcript = [{ start: 12.5, end: 18.5, text: "采访时保留环境声。" }];
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
    store.saveNote(task.id, { title, source, summary: "合成摘要", cleaned_transcript: transcript,
      highlights: [{ start: 10.5, end: 20.75, title: "现场录音", summary: "留一段环境声。" }] });
    const dir = join(dataDirectory, "notes", task.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), "<title>合成笔记</title>");
    return { task_id: task.id, start: 12.5, end: 18.5 };
  }
  const a = archive("a", "采访一");
  const b = archive("b", "采访二");
  t.after(() => { store.close(); rmSync(dataDirectory, { recursive: true, force: true }); });
  return { wiki, topics, a, b, dataDirectory };
}

const name = "采访录音";
const text = "保留采访环境声。";

function savedRef(wiki, ref) {
  return wiki.verify ? { ...ref, digest: createHash("sha256").update("采访时保留环境声。").digest("hex") } : ref;
}

test("merging appends only evidence, revising one clip preserves the other clip and page metadata", t => {
  const { wiki, topics, a, b } = fixture(t);
  const questions = [{ question: "用什么麦克风？", answer: "待核实", refs: [] }];
  const related = ["拾音"];
  const first = wiki.save({ name, points: [{ text, refs: [a] }], questions, related });
  const merge = { action: "merge", base_revision: first.revision, name, point: 0, ref: b, text: "不能覆盖" };
  const merged = topics.save(merge);
  assert.deepEqual(wiki.read(name).points, [{ text, refs: [a, savedRef(wiki, b)] }]);
  assert.deepEqual(topics.read(name).points[0].refs.map(ref => ref.title), ["采访一", "采访二"]);
  assert.equal(topics.save({ ...merge, base_revision: merged.revision }).changed, false);
  assert.throws(() => topics.save({ ...merge, action: "revise" }), { statusCode: 409 });
  assert.throws(() => topics.save({ ...merge, base_revision: merged.revision, point: 1 }), /已有知识点/);
  const opposite = "不要保留采访环境声。";
  const revised = topics.save({ ...merge, action: "revise", base_revision: merged.revision, text: opposite });
  const page = wiki.read(name);
  assert.deepEqual(page.points, [{ text, refs: [a] }, { text: opposite, refs: [savedRef(wiki, b)] }]);
  assert.deepEqual(page.related, related);
  assert.deepEqual(page.questions, questions);
  assert.throws(() => topics.save({ ...merge, action: "revise", base_revision: revised.revision }), /不属于/);
  assert.equal(wiki.read(name).revision, revised.revision);
});

test("new points require a real clip, preserve conflicting views and never overwrite a stale topic or a QA page", t => {
  const { wiki, topics, a, b } = fixture(t);
  const add = { action: "add", base_revision: null, name, text, ref: a };
  const first = topics.save(add);
  assert.equal(topics.save(add).changed, false);
  assert.throws(() => topics.save({ ...add, ref: b }), { statusCode: 409 });
  const next = { ...add, ref: b, text: "不要保留采访环境声。", base_revision: first.revision };
  assert.throws(() => topics.save({ ...next, ref: { ...b, end: 19 } }), /可核对的区间/);
  assert.throws(() => topics.save({ ...next, text: "https://example.test/?token=short" }), /临时播放地址/);
  assert.throws(() => topics.save({ ...add, name: "../越界" }), /文件名/);
  const saved = topics.save(next);
  assert.equal(topics.save({ ...next, base_revision: saved.revision }).changed, false);
  assert.deepEqual(wiki.read(name).points, [{ text, refs: [savedRef(wiki, a)] }, { text: next.text, refs: [savedRef(wiki, b)] }]);
  const qa = wiki.save({ name: "设备问答", kind: "qa", questions: [{ question: "怎么录？", answer: "分轨。" }] });
  assert.throws(() => topics.save({ ...add, name: qa.name, base_revision: qa.revision }), /问答页/);
  assert.deepEqual(topics.list(), { topics: [{ name, revision: saved.revision, count: 2 }], skipped: [] });
});

test("source review isolates broken Markdown and flags missing or invalid evidence on both kinds of page", t => {
  const { topics, wiki, a, dataDirectory } = fixture(t);
  const item = { question: "需要保留吗？", answer: "需要。", refs: [a] };
  wiki.save({ name, points: [{ text, refs: [a] }], questions: [item] });
  wiki.save({ name: "问答", kind: "qa", questions: [{ ...item, refs: [] }] });
  assert.deepEqual(topics.pending().questions.map(row => row.name), ["问答"]);
  assert.equal(topics.check().ok, true);
  const path = join(dataDirectory, "wiki", name + ".md");
  writeFileSync(path, readFileSync(path, "utf8").replaceAll("12.5–18.5", "12.5–18.6"));
  writeFileSync(join(dataDirectory, "wiki", "损坏.md"), "不完整");
  assert.deepEqual(topics.list().skipped, ["损坏"]);
  assert.equal(topics.read(name).points[0].refs[0].valid, false);
  const pending = topics.pending();
  assert.equal(pending.questions.length, 2);
  assert.equal(pending.questions.find(row => row.name === name).refs[0].valid, false);
  assert.match(topics.check().errors.join("\n"), /原片没有可核对的区间/);
});

test("hints compare wording, polarity, quantities and timestamp overlap without deciding a merge", () => {
  const clip = { task_id: "a", start: 1, end: 2 };
  const hint = (draft, original = text, refs = []) => comparePoint(draft, { text: original, refs }, clip);
  assert.equal(hint("保留采访环境声！"), "可能重复");
  assert.equal(hint("不要保留采访环境声"), "可能冲突");
  assert.equal(hint("降低人声增益", "提高人声增益"), "可能冲突");
  assert.equal(hint("采集环境声 20 秒", "采集环境声 5 秒"), "可能冲突");
  assert.equal(hint("采集环境声 1.5 秒", "采集环境声 15 秒"), "可能冲突");
  assert.equal(hint("双机位剪辑"), "");
  assert.equal(hint("双机位剪辑", text, [clip]), "相同片段");
});

test("only the owner can organize clips online, public and downloaded notes contain no topic UI", async t => {
  const { a, dataDirectory, wiki } = fixture(t);
  const previous = process.env.WORKBENCH_DATA_DIR;
  let workbench;
  try {
    process.env.WORKBENCH_DATA_DIR = dataDirectory;
    ({ workbench } = openLocalWorkbench({ wikiWorker: false }));
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_DATA_DIR;
    else process.env.WORKBENCH_DATA_DIR = previous;
  }
  const origin = "https://notes.example";
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64), permanent: true });
  const owner = { Origin: origin, Cookie: "session=owner" };
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === owner.Cookie };
  const server = createWebServer({ workbench, dataDirectory, readingOnly: true, remoteWorkspace, readingLinks });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = "http://127.0.0.1:" + server.address().port;
    const signed = readingLinks.urlFor(a.task_id).replace(origin, base);
    const endpoint = base + "/api/knowledge/topics";
    const get = (url, headers = owner) => fetch(url, { headers });
    const post = (headers, data, type = "application/json") => fetch(endpoint, {
      method: "POST", headers: { ...headers, "Content-Type": type }, body: JSON.stringify(data),
    });
    const add = { action: "add", base_revision: null, name, text, ref: a };
    for (const path of ["/api/knowledge/topics", "/topics.js", "/reading-topics.js", "/topic-tools.js", "/topics.css"]) {
      assert.equal((await get(base + path, {})).status, 401);
      assert.equal((await get(base + path)).status, 200);
    }
    assert.equal((await post({ Origin: origin }, add)).status, 401);
    assert.equal((await post({ ...owner, Origin: "https://other.example" }, add)).status, 403);
    assert.equal((await post(owner, add, "text/plain")).status, 415);
    assert.equal((await post(owner, add)).status, 200);
    assert.deepEqual(wiki.read(name).points, [{ text, refs: [savedRef(wiki, a)] }]);
    assert.equal((await post(owner, { ...add, text: "旧版本" })).status, 409);
    assert.equal((await (await get(endpoint + "?name=" + encodeURIComponent(name))).json()).points[0].refs[0].title, "采访一");
    assert.deepEqual((await (await get(endpoint + "?view=pending")).json()).questions, []);
    assert.equal((await (await get(endpoint + "?view=check")).json()).ok, true);
    const note = base + "/notes/" + a.task_id + "/";
    for (const url of [signed, note]) {
      const html = await (await get(url)).text();
      assert.match(html, /src="\/reading-topics.js"/);
      assert.match(html, /class="native-segment" data-start="10.5" data-end="20.75"/);
      assert.doesNotMatch(html, /采访录音/);
    }
    for (const response of [await get(signed, {}), await get(signed + "&download=html", {}), await get(note + "?download=html")]) {
      assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /reading-topics|topics\.css|整理到主题|采访录音/);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
  }
});
