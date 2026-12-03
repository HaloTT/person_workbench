import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";

function fixture(t) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "workbench-private-wiki-test-"));
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  t.after(() => { store.close(); rmSync(dataDirectory, { recursive: true, force: true }); });
  function archive(title, index) {
    const id = String(index).repeat(64);
    const key = "upload:" + id;
    const task = store.registerSource(key, { id, platform: "upload", title, mediaUrl: "https://example.test/v?signed=TEMP" });
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: index + 0.25, end: index + 3, text: `第 ${index} 段原话。` }]);
    store.saveNote(task.id, { source: task.source, title, summary: "合成记录", highlights: [{ start: index, end: index + 4, title, summary: "观点" }] });
    const folder = join(dataDirectory, "notes", task.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.html"), "<title>合成笔记</title>");
    return task.id;
  }
  return { dataDirectory, store, archive, wiki: createKnowledgeWiki({ dataDirectory, store }) };
}

test("two archived sources support one topic; exact evidence, retries, revisions and search", (t) => {
  const { wiki, archive, dataDirectory } = fixture(t);
  const a = archive("甲方演示", 1);
  const b = archive("乙方演示", 2);
  // One transcript row and one archived highlight; neither range can be borrowed from the other source.
  const refA = { task_id: a, start: 1.25, end: 4 };
  const refB = { task_id: b, start: 2, end: 6 };
  const topic = { name: "光线与演示", points: [{ text: "两段示例都提到自然光 [原文]。", refs: [refA, refA, refB] }] };
  assert.deepEqual(wiki.source(a).transcript, [{ start: 1.25, end: 4, text: "第 1 段原话。" }]);
  assert.doesNotMatch(JSON.stringify(wiki.source(a)), /signed=|mediaUrl/);
  const first = wiki.save(topic);
  assert.equal(first.points[0].refs.length, 2);
  assert.equal(wiki.save(topic).changed, false);
  assert.deepEqual(wiki.read(topic.name).points[0], first.points[0]);
  assert.match(readFileSync(join(dataDirectory, "wiki", topic.name + ".md"), "utf8"), /甲方演示 · 1.25–4 秒/);
  assert.deepEqual(wiki.list("自然光 原文").map((p) => p.name), [topic.name]);
  assert.deepEqual(wiki.list("未出现"), []);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "交换了任务", refs: [{ ...refA, task_id: b }] }] }), /可核对的区间/);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "伪造任务", refs: [{ ...refA, task_id: "9fa51643-b020-47ea-b8a9-0e55fc2e9f51" }] }] }), /找不到已归档/);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "无依据", refs: [] }] }), /至少需要一条/);
  assert.throws(() => wiki.save({ ...topic, name: "../越界" }), /文件名/);
  const questions = [{ question: "未确认的细节？", answer: "待核对\n下一段", refs: [] }];
  assert.throws(() => wiki.save({ ...topic, questions }), /base_revision/);
  const next = wiki.save({ ...topic, questions, base_revision: first.revision });
  assert.notEqual(next.revision, first.revision);
  assert.deepEqual(wiki.read(topic.name).questions, questions);
  assert.throws(() => wiki.save({ ...topic, base_revision: first.revision }), /base_revision/);
  assert.equal(wiki.check().ok, true);
  assert.equal(wiki.check().warnings.length, 1);
});

test("CLI finds Q&A, reports broken links and spots modified timestamps", (t) => {
  const { archive, dataDirectory } = fixture(t);
  const taskId = archive("样例", 1);
  const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  function run(args, input) {
    return spawnSync(process.execPath, [entry, ...args], {
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, encoding: "utf8", input: input && JSON.stringify(input)
    });
  }
  const ref = { task_id: taskId, start: 1.25, end: 4 };
  const topic = { name: "照明", kind: "topic", points: [{ text: "顶光", refs: [ref] }], related: ["采光(一)"] };
  const qa = { name: "采光(一)", kind: "qa", questions: [{ question: "怎么做？", answer: "当前材料不足。", refs: [] }] };
  assert.equal(JSON.parse(run(["source", taskId]).stdout).task_id, taskId);
  assert.deepEqual(JSON.parse(run(["sources", "样"]).stdout).map((source) => source.task_id), [taskId]);
  assert.deepEqual(JSON.parse(run(["sources", "没有匹配"]).stdout), []);
  assert.equal(run(["save"], topic).status, 0);
  let check = run(["check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /不存在的页面/);
  assert.equal(run(["save"], qa).status, 0);
  assert.deepEqual(JSON.parse(run(["check"]).stdout), { ok: true, errors: [], warnings: [] });
  assert.deepEqual(JSON.parse(run(["list", "材料不足"]).stdout).map((p) => p.name), [qa.name]);
  assert.equal(JSON.parse(run(["read", qa.name]).stdout).questions[0].question, "怎么做？");
  const path = join(dataDirectory, "wiki", topic.name + ".md");
  writeFileSync(path, readFileSync(path, "utf8").replace("1.25–4 秒", "1.25–3 秒"));
  check = run(["check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /没有可核对的区间/);
});

test("the knowledge CLI can retrieve answer evidence and its original timestamp without a Wiki page", (t) => {
  const { store, archive, dataDirectory } = fixture(t);
  const taskId = archive("示例原片", 1);
  const goal = store.goals.save({ title: "影像判断" });
  store.readingFeedback.saveQuestions(taskId, [{
    id: "q1", topic: "原话判断", prompt: "哪一项来自原片？", options: ["第 1 段原话。", "材料之外的猜测"],
    correct_choice: 0, explanation: "原片第一段给出这句。", goal_id: goal.id, goal_title: goal.title,
    evidence: { start: 1.25, end: 4, quote: "第 1 段原话。" }
  }]);
  store.readingFeedback.answer(taskId, "q1", 1);
  const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  function search(...args) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const [result] = search("evidence", "影像判断");
  assert.equal(result.goal_id, goal.id);
  assert.equal(result.task_id, taskId);
  assert.equal(result.topic, "原话判断");
  assert.equal(result.correct, false);
  assert.deepEqual(result.evidence, { start: 1.25, end: 4, quote: "第 1 段原话。" });
  assert.deepEqual(search("evidence", "没有匹配"), []);
  assert.deepEqual(search("list"), []);
});
