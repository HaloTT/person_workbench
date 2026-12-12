import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTopicOrganizer } from "../src/knowledge/topics.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";

const digest = text => createHash("sha256").update(text).digest("hex");
const name = "录音整理";
const id = "dba79c31-f178-49bc-855f-200272a11520";
const ref = start => ({ task_id: id, start, end: start + 1.25 });

async function fixture(t) {
  const dir = await mkdtempDisposable(join(tmpdir(), "topic-evidence-"));
  t.after(() => dir.remove());
  const source = { id: "demo", title: "原始采访" };
  const task = {
    id, source, status: "complete",
    transcript: [{ ...ref(1.5), text: "记录现场的声音。" }],
    note: { source, title: source.title, highlights: [1.5, 3, 5].map(start => ({ ...ref(start), summary: "摘要 " + start })),
      cleaned_transcript: [{ ...ref(1.5), text: "采访时保留环境声。", translation: "Keep the ambience." },
        { ...ref(3), text: "清理稿里的第二句。" }] },
  };
  const store = { findById: key => key === id ? task : null };
  const wiki = createKnowledgeWiki({ store, dataDirectory: dir.path });
  return { wiki, task, topics: createTopicOrganizer({ wiki, store }) };
}

test("topic citations prefer the raw words at that exact range, then cleaned words, then summary", async t => {
  const { wiki, task, topics } = await fixture(t);
  const text = "本人草稿与原文不同。";
  const first = topics.save({ action: "add", name, text, ref: ref(1.5), base_revision: null });
  const append = (start, revision) => topics.save({ action: "merge", name, point: 0, ref: ref(start), base_revision: revision });
  const next = append(3, first.revision);
  const last = append(5, next.revision);
  const expected = [ref(1.5), ref(3), ref(5)];
  if (wiki.verify) {
    expected[0].digest = digest("记录现场的声音。");
    expected[1].digest = digest("清理稿里的第二句。");
    expected[2].digest = digest("摘要 5");
  }
  assert.deepEqual(wiki.read(name).points, [{ text, refs: expected }]);
  const history = wiki.history?.();
  task.note.title = "已更名，不应因重复合并重写主题";
  assert.deepEqual(append(1.5, last.revision), { name, revision: last.revision, changed: false });
  assert.deepEqual(wiki.history?.(), history);
  assert.deepEqual(wiki.read(name).points, [{ text, refs: expected }]);
  if (wiki.verify) {
    task.transcript[0].text = "同时间码的内容已修改。";
    assert.deepEqual(topics.read(name).points[0].refs.map(item => item.valid), [false, true, true]);
    assert.throws(() => append(1.5, last.revision), /原文已变化/);
    assert.throws(() => topics.save({ action: "revise", name, point: 0, ref: ref(1.5),
      text: "不能悄悄重新绑定", base_revision: last.revision }), /原文已变化/);
    assert.equal(wiki.read(name).revision, last.revision);
  }
});

test("merging an existing Wiki citation with a bare range keeps its digest and all other sources", async t => {
  const { wiki, topics } = await fixture(t);
  const video = ref(1.5);
  let other = ref(3);
  if (wiki.verify) {
    video.digest = digest("记录现场的声音。");
    const text = "合成手册";
    const { id } = await wiki.transfer.importSource({ title: "录音手册", text });
    other = { task_id: id, start: 0, end: text.length, digest: digest(text) };
  }
  const first = wiki.save({ name, points: [{ text: "原有观点", refs: [other, video] }] });
  const merge = { action: "merge", name, point: 0, ref: ref(1.5), base_revision: first.revision };
  assert.deepEqual(topics.save(merge), { name, revision: first.revision, changed: false });
  assert.deepEqual(topics.read(name).points[0].refs.map(item => item.valid), [true, true]);
  topics.save({ ...merge, action: "revise", text: "不同观点" });
  assert.deepEqual(wiki.read(name).points, [
    { text: "原有观点", refs: [other] }, { text: "不同观点", refs: [video] },
  ]);
});
