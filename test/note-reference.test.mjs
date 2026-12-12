import assert from "node:assert/strict";
import test from "node:test";
import { knowledgeReply } from "../src/entries/wechat/knowledge-reply.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { noteReference } from "../src/video-notes/note-reference.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const first = { task_id: id, start: 1.25, end: 4.75 };
const second = { task_id: id, start: 9, end: 11.5 };

test("WeChat and the workspace distinguish two excerpts of one note, deduplicating identical references only", async () => {
  const url = "https://note.example/s/abcdef?signature=synthetic";
  const text = await knowledgeReply({ query: "采访", urlFor: () => url,
    searchKnowledge: () => ({
      clips: [{ ...first, title: "采访", text: "第一段原话" }],
      points: [{ text: "另一个条件", refs: [second] }],
      questions: [{ question: "什么条件？", answer: "两个因素", refs: [first, second] }],
      feedback: [{ task_id: id, topic: "采访", correct: false, evidence: { ...first, quote: "第一段原话" } }],
      observations: [{ observed_at: 0, kind: "application", topic: "采访", text: "近期试过", refs: [second] }],
    }) });
  assert.equal(noteReference(first), "/notes/" + id + "/#t=1.25,4.75");
  assert.equal(noteReference(second, url + "#other"), url + "#t=9,11.5");
  assert.deepEqual(text.split("\n").filter(line => line.includes(url)),
    ["[1] " + url + "#t=1.25,4.75", "[2] " + url + "#t=9,11.5"]);
  assert.equal(noteReference({ ...first, end: 0 }, url), url);
});

test("legacy owner notes include missing original rows and linked comparisons if the original can no longer play", async t => {
  const store = openStore(":memory:");
  const workbench = createWorkbench({ store, dataDirectory: "synthetic", resolveSource: async () => { throw new Error("expired"); } });
  t.after(() => workbench.close());
  const source = { platform: "douyin", id: "1", url: "https://original.example/video/1" };
  const task = store.registerSource(source.url, source);
  const rows = [{ start: first.start, end: first.end, text: "开头的原始文字" },
    { start: second.start, end: second.end, text: "被省略的时间稿 <原话>" }];
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), rows);
  store.saveNote(task.id, { title: "合成采访", source, summary: "内容提要",
    highlights: [{ start: first.start, end: first.end, title: "精华片段", summary: "要点" }],
    cleaned_transcript: [{ ...rows[0], text: "整理后的开头" }],
    personal_points: [{ start: first.start, end: first.end, goal_id: id, goal_title: "剪辑", title: "值得看",
      coverage: "covered", reason: "早期采访有相同情境", comparison: { type: "note", title: "早期采访", ...second } }] });
  const html = await workbench.renderReadingPage(task.id, { online: true, ownerAccess: true });
  assert.ok(html.includes(`href="${noteReference(second)}"`));
  assert.ok(html.includes(source.url));
  assert.match(html, /data-original-row>.*被省略的时间稿 &lt;原话&gt;/);
  assert.match(html, /<span class="reference-original">原始时间稿 · 开头的原始文字<\/span>/);
  assert.match(html, /整理后的开头/);
  const shared = await workbench.renderReadingPage(task.id, { online: true });
  assert.doesNotMatch(shared, /被省略的时间稿|早期采访|开头的原始文字/);
});
