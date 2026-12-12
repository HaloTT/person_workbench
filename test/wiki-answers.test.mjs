import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/entries/mcp.mjs";
import { knowledgeReply } from "../src/entries/wechat/knowledge-reply.mjs";
import { answerKnowledge } from "../src/knowledge/cited-answer.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { evidenceDigest } from "../src/knowledge/video-references.mjs";
import { wikiInsights } from "../src/knowledge/wiki-insights.mjs";
import { createWikiService } from "../src/knowledge/wiki-service.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";

function fixture(t) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "workbench-knowledge-query-"));
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const searchKnowledge = createKnowledgeSearch({ store, wiki });
  function clip(index, text) {
    const id = String(index).repeat(64);
    const title = "示例资料 " + index;
    const task = store.registerSource("upload:" + id, { id, platform: "upload", title });
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: 1, end: 8, text }]);
    store.saveNote(task.id, { source: task.source, title, highlights: [], summary: "合成示例" });
    return { task_id: task.id, start: 1, end: 8, digest: evidenceDigest(text) };
  }
  function run(...args) {
    const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8",
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  t.after(() => { store.close(); rmSync(dataDirectory, { recursive: true, force: true }); });
  return { wiki, store, clip, searchKnowledge, run };
}

test("aliases find supported statements, and edited evidence at unchanged times stops ranking as a wiki fact", t => {
  const { wiki, store, clip, searchKnowledge } = fixture(t);
  const text = "室内采访降噪要留一段底噪。";
  const ref = clip(1, text);
  wiki.save({ name: "采访降噪", aliases: ["采访消声处理"], points: [{ text, refs: [ref] }] });
  assert.deepEqual(searchKnowledge("采访消声处理怎么做？").points[0].refs, [ref]);
  assert.equal(searchKnowledge("采访去噪有哪些方法？").points[0]?.text, text);
  assert.equal(searchKnowledge("采访 未提到的要求").points.length, 0);
  const altered = { ...store, findById(id) {
    const task = store.findById(id);
    return { ...task, transcript: [{ start: 1, end: 8, text: "合成资料的其他版本。" }] };
  } };
  assert.deepEqual(createKnowledgeSearch({ store: altered, wiki })("采访降噪").points, []);
  store.goals.save({ title: "采访降噪" });
  const context = createPersonalizationContext({ goals: store.goals, store: altered, wiki });
  assert.deepEqual(context({ taskId: "new", note: { title: "采访降噪" } }).evidence, []);
});

test("multiple sources support separate claims without promoting prior Q&A, self reports or public results", async t => {
  const { wiki, store, clip, searchKnowledge } = fixture(t);
  const a = clip(1, "降噪先留一段底噪。");
  const b = clip(2, "降噪要保留自然呼吸声。");
  wiki.save({ name: "录音", points: [
    { text: "降噪先留一段底噪。", refs: [a] }, { text: "降噪要保留自然呼吸声。", refs: [b] }
  ], questions: [{ question: "降噪经验？", answer: "这句历史问答不能作证。", refs: [a] }] });
  const goal = store.goals.save({ title: "录音" });
  store.mastery.record({ goal_id: goal.id, kind: "self_report", topic: "降噪", text: "这句个人观察不能作证。" });
  const calls = [];
  const generate = async (prompt, schema, _signal, options) => {
    assert.equal(options.disableExtraTools, true);
    assert.ok(schema.properties.claims);
    assert.doesNotMatch(prompt, /不能作证|公开关键词/);
    return { claims: [
      { text: "先录下环境声。", supports: [{ id: 1, quote: "留一段底噪" }] },
      { text: "保留人物呼吸声。", supports: [{ id: 2, quote: "自然呼吸声" }] }
    ] };
  };
  const service = createWikiService({ store, wiki, generate, worker: false,
    searchWeb: async query => { calls.push(query); return "公开结果"; } });
  t.after(() => service.close());
  const query = "采访前如何降噪？";
  const local = await service.action({ action: "ask", query: "降噪", save: true });
  assert.equal(local.mode, "synthesis");
  assert.match(local.answer, /环境声。\s*\[1\].*呼吸声。\s*\[2\]/su);
  assert.deepEqual(local.refs, [a, b]);
  assert.deepEqual(local.related, ["录音"]);
  assert.deepEqual(calls, []);
  const publicResult = await service.action({ action: "ask", query: "降噪", save: true, publicQuery: "公开关键词" });
  assert.deepEqual(calls, ["公开关键词"]);
  assert.equal(publicResult.publicAnswer, "公开结果");
  assert.equal(publicResult.saved, local.saved);
  assert.doesNotMatch(wiki.read(local.saved).questions[0].answer, /公开结果|不能作证/);
  await assert.rejects(service.action({ action: "ask", query, publicQuery: "https://example.test/?token=secret" }), /公开关键词/u);
  assert.equal(calls.length, 1);
  assert.equal((await service.action({ action: "ask", query: "不能作证", save: true })).mode, "insufficient");
  const invalid = await answerKnowledge({ searchKnowledge, query: "降噪",
    generate: async () => ({ claims: [{ text: "无依据内容", supports: [{ id: 1, quote: "捏造的原话" }] }] }) });
  assert.equal(invalid.mode, "excerpt");
  assert.doesNotMatch(invalid.answer, /无依据内容/);
  const chat = await knowledgeReply({ searchKnowledge, generate, answerRequested: true, query: "降噪" });
  assert.match(chat, /环境声。.*0:01–0:08.*呼吸声。.*0:01–0:08/su);
});

test("a follow-up requires direct support and a failed model does not return a prior answer", async t => {
  const { searchKnowledge, clip } = fixture(t);
  clip(1, "底噪采样要在现场安静时进行。");
  const input = { searchKnowledge, query: "那什么时候进行？", previousQuery: "底噪采样" };
  const result = await answerKnowledge({ ...input, generate: async prompt => {
    assert.match(prompt, /底噪采样/);
    return { claims: [{ text: "现场安静时采样。", supports: [{ id: 1, quote: "现场安静时" }] }] };
  } });
  assert.equal(result.mode, "synthesis");
  const failed = await answerKnowledge({ ...input, generate: async () => { throw new Error("synthetic"); } });
  assert.equal(failed.mode, "insufficient");
  const complex = await answerKnowledge({ searchKnowledge, query: "之前收藏的采访素材里，有什么录音经验？",
    generate: async (_prompt, schema) => schema.properties.keywords ? { keywords: ["底噪采样"] }
      : { claims: [{ text: "现场安静时采样。", supports: [{ id: 1, quote: "现场安静时" }] }] } });
  assert.equal(complex.mode, "synthesis");
});

test("an imported excerpt retains its exact character offsets, digest and local provenance through CLI and MCP", async t => {
  const { store, wiki, run, searchKnowledge } = fixture(t);
  const source = await wiki.transfer.importSource({ title: "降噪原理", text: "合成示例\n采访降噪先收音。" });
  const ref = { task_id: source.id, start: 5, end: 13, digest: evidenceDigest("采访降噪先收音。") };
  const hit = searchKnowledge("采访降噪").clips[0];
  assert.deepEqual([hit.start, hit.end, hit.digest], [ref.start, ref.end, ref.digest]);
  const chat = await knowledgeReply({ query: "采访降噪", searchKnowledge, answerRequested: true, generate: null });
  assert.match(chat, /字符 5–13/u);
  const answer = run("ask", "采访降噪", "--save");
  assert.deepEqual(wiki.read(answer.saved).questions[0].refs, [ref]);
  assert.equal(run("status").history.length, 1);
  const goal = store.goals.save({ title: "采访降噪" });
  assert.equal(run("insights").goals[0].id, goal.id);
  const service = createWikiService({ store, wiki, worker: false, generate: null });
  const server = createMcpServer({ searchKnowledge, wiki: service });
  const client = new Client({ name: "wiki-query-test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const ask = await client.callTool({ name: "ask_knowledge", arguments: { query: "采访降噪" } });
    assert.deepEqual(ask.structuredContent.refs, [ref]);
    const insights = await client.callTool({ name: "knowledge_insights", arguments: { goalId: goal.id } });
    assert.equal(insights.structuredContent.goals[0].title, goal.title);
  } finally { await client.close(); await server.close(); await service.close(); }
});

test("goal evidence stays separate from reading progress, errors surface ahead of self-reports, and inactive goals stop suggesting reviews", t => {
  const { store, clip, wiki } = fixture(t);
  const ref = clip(1, "录一段环境声。");
  const goal = store.goals.save({ title: "采访降噪" });
  const other = store.goals.save({ title: "提高效率" });
  const first = wiki.save({ name: "录音", goals: [goal.id, other.id], aliases: ["采音"], points: [
    { text: "录制环境声", refs: [ref] }
  ], relations: [{ name: "降噪", kind: "前置" }] });
  const second = wiki.save({ name: "降噪", related: ["录音"], points: [{ text: "保留自然声", refs: [ref] }] });
  const inspect = () => wikiInsights({ store, pages: [first, second] });
  const topic = id => inspect().goals.find(item => item.id === id).topics.find(item => item.name === "录音");
  assert.equal(topic(goal.id).status, "collected");
  assert.ok(inspect().goals.find(item => item.id === goal.id).pages.includes("降噪"));
  assert.deepEqual(inspect().edges, [{ from: "录音", to: "降噪", kind: "前置" }]);
  store.readingFeedback.setRead(ref.task_id, true);
  assert.equal(topic(goal.id).status, "read");
  store.readingFeedback.saveQuestions(ref.task_id, [{ id: "quiz", topic: "采音", prompt: "选哪项？", options: ["甲", "乙"],
    correct_choice: 0, explanation: "参照片段", evidence: { start: 1, end: 8, quote: "环境声" },
    goal_id: goal.id, goal_title: goal.title }]);
  store.readingFeedback.answer(ref.task_id, "quiz", 1);
  store.mastery.record({ topic: "采音", goal_id: goal.id, kind: "self_report", text: "我认为我会了。" });
  assert.equal(topic(goal.id).status, "review");
  assert.equal(topic(other.id).status, "read");
  assert.equal(inspect().reviews[0].topic, "录音");
  store.goals.save({ active: false }, goal.id);
  assert.deepEqual(inspect().reviews, []);
  store.mastery.record({ topic: "录音", goal_id: other.id, kind: "application", text: "我实际录过采访。" });
  assert.equal(topic(other.id).status, "application");
});
