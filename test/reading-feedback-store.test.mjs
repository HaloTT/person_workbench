import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../src/submissions/store.mjs";

const excerpt = { start: 1.25, end: 4.5, quote: "两次输出要使用相同的帧率。" };
const question = {
  id: "q1", topic: "固定帧率", prompt: "比较两次输出前该先确认什么？",
  options: ["帧率一致", "文件名一致", "目录一致"], correct_choice: 0,
  explanation: "帧率一致后，两次输出可以按同一时间基准比较。", evidence: excerpt,
};
const initialState = { read_at: null, prepared: false, questions: [] };

function archive(store, id, title) {
  const url = "https://example.test/video/" + id;
  const source = { platform: "douyin", id, url, title };
  const task = store.registerSource(url, source);
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), [
    { start: excerpt.start, end: excerpt.end, text: excerpt.quote },
  ]);
  return store.saveNote(task.id, {
    title, source, summary: excerpt.quote,
    highlights: [{ start: excerpt.start, end: excerpt.end, title: "检查帧率", summary: excerpt.quote }],
  });
}

test("reading, preparation, and first answers stay independent across workbench instances", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-reading-feedback-"));
  const path = join(directory, "workbench.sqlite");
  const first = openStore(path);
  const second = openStore(path);
  t.after(async () => {
    second.close();
    first.close();
    await rm(directory, { recursive: true, force: true });
  });
  const note = archive(first, "frame-rate", "输出测试");
  const { id: goal_id, title: goal_title } = first.goals.save({ title: "视频剪辑" });
  const firstFeedback = first.readingFeedback;
  const secondFeedback = second.readingFeedback;
  assert.deepEqual(firstFeedback.get(note.id), initialState);
  assert.deepEqual(firstFeedback.listEvidence(), []);
  const read = firstFeedback.setRead(note.id, true);
  assert.equal(typeof read.read_at, "number");
  assert.deepEqual(secondFeedback.setRead(note.id, true), read);
  assert.deepEqual(secondFeedback.listEvidence({ goalId: goal_id }), []);

  const savedState = firstFeedback.saveQuestions(note.id, [
    { ...question, goal_id, goal_title }, { ...question, id: "q2" },
  ]);
  assert.deepEqual(savedState, {
    read_at: read.read_at, prepared: true,
    questions: [
      { id: "q1", topic: question.topic, prompt: question.prompt, options: question.options, goal_id, goal_title },
      { id: "q2", topic: question.topic, prompt: question.prompt, options: question.options },
    ],
  });
  assert.deepEqual(secondFeedback.saveQuestions(note.id, []), savedState);
  assert.throws(() => secondFeedback.answer(note.id, "q1", 3), { statusCode: 400 });
  assert.throws(() => secondFeedback.answer(note.id, "unknown", 0), { statusCode: 404 });
  assert.deepEqual(secondFeedback.listEvidence(), []);

  const answer = secondFeedback.answer(note.id, "q1", 1).questions[0].answer;
  assert.deepEqual(answer, {
    choice: 1, correct: false, correct_choice: 0, explanation: question.explanation,
    answered_at: answer.answered_at, evidence: excerpt,
  });
  assert.equal(typeof answer.answered_at, "number");
  assert.deepEqual(firstFeedback.answer(note.id, "q1", 0).questions[0].answer, answer);
  assert.equal(firstFeedback.answer(note.id, "q2", 0).questions[1].answer.correct, true);
  const entries = secondFeedback.listEvidence({ query: "帧率" });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].goal_id, null);
  assert.deepEqual(secondFeedback.listEvidence({ goalId: goal_id, query: "视频剪辑" }), [{
    task_id: note.id, note_title: "输出测试", question_id: "q1", topic: question.topic, goal_id, goal_title,
    correct: false, answered_at: answer.answered_at, evidence: excerpt,
  }]);
  assert.deepEqual(secondFeedback.listEvidence({ query: "无关内容" }), []);
  assert.equal(secondFeedback.listEvidence({ limit: 1 }).length, 1);

  assert.equal(firstFeedback.setRead(note.id, false).read_at, null);
  assert.deepEqual(secondFeedback.listEvidence(), entries);
  assert.deepEqual(second.findById(note.id).note, note.note);
});

test("feedback rejects unfinished tasks and persists an explicitly empty prepared exercise", () => {
  const store = openStore(":memory:");
  try {
    const feedback = store.readingFeedback;
    const source = { platform: "douyin", id: "unfinished", url: "https://example.test/video/unfinished" };
    const queued = store.registerSource(source.url, source);
    assert.equal(feedback.get(queued.id), null);
    assert.throws(() => feedback.setRead(queued.id, true), { statusCode: 404 });
    const note = archive(store, "empty", "示例");
    assert.throws(() => feedback.setRead(note.id, "yes"), { statusCode: 400 });
    assert.throws(() => feedback.saveQuestions(note.id, [question, question]), { statusCode: 400 });
    assert.deepEqual(feedback.get(note.id), initialState);
    assert.deepEqual(feedback.saveQuestions(note.id, []), { ...initialState, prepared: true });
    assert.deepEqual(feedback.saveQuestions(note.id, [question]), { ...initialState, prepared: true });
  } finally {
    store.close();
  }
});

test("private text persists across reopening, detects concurrent edits and stays separate from the archive", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-personal-text-"));
  const path = join(directory, "workbench.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = openStore(path);
  const note = archive(first, "personal-text-first", "合成旧笔记");
  const other = archive(first, "personal-text-second", "另一份笔记");
  const value = "自己的体会 📝\n  保留空格和 <em>原文</em>\n";
  try {
    assert.deepEqual(first.readingFeedback.getPersonalText(note.id), { text: "", revision: 0 });
    assert.equal(first.readingFeedback.savePersonalText(note.id, { text: value, revision: 0 }).text, value);
  } finally { first.close(); }
  const second = openStore(path);
  try {
    const feedback = second.readingFeedback;
    const existing = feedback.getPersonalText(note.id);
    assert.equal(existing.text, value);
    assert.equal(existing.revision, 1);
    assert.equal(feedback.getPersonalText(other.id).text, "");
    assert.deepEqual(feedback.get(note.id), initialState);
    assert.deepEqual(feedback.listEvidence(), []);
    assert.deepEqual(second.findById(note.id).note, note.note);
    assert.deepEqual(feedback.savePersonalText(note.id, { text: value, revision: 0 }), existing);
    assert.throws(() => feedback.savePersonalText(note.id, { text: "旧窗口", revision: 0 }), { statusCode: 409 });
    const edit = feedback.savePersonalText(note.id, { text: "修改后的想法", revision: existing.revision });
    const clear = feedback.savePersonalText(note.id, { text: "", revision: edit.revision });
    assert.equal(clear.text, "");
    assert.equal(clear.revision, edit.revision + 1);
    assert.throws(() => feedback.savePersonalText(note.id, { text: "旧草稿", revision: 0 }), { statusCode: 409 });
    assert.throws(() => feedback.savePersonalText(note.id, { text: "过".repeat(65537), revision: clear.revision }), { statusCode: 400 });
    assert.throws(() => feedback.savePersonalText(note.id, null), { statusCode: 400 });
    assert.throws(() => feedback.savePersonalText(note.id, { text: "缺少版本" }), { statusCode: 400 });
    assert.throws(() => feedback.getPersonalText("不存在"), { statusCode: 404 });
  } finally { second.close(); }
});
