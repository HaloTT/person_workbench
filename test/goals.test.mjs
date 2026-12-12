import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWebServer } from "../src/entries/web-server.mjs";
import { buildResultAttachment } from "../src/entries/wechat/result-attachment.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { recommendWithCodex } from "../src/video-notes/codex-personalization.mjs";

const topic = "AI 混剪成片质量";
const common = { start: 1.25, end: 4.75, text: "自动混剪先按镜头语义去重。" };
const additional = { start: 8.25, end: 12.5, text: "用字幕和口型对齐分数做二轮排序。" };
const original = (id) => `https://example.test/video/${id}`;

test("local goal edits inform two video notes across instances without conflating archive and mastery", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-goals-"));
  const path = join(directory, "workbench.sqlite");
  const instances = [];
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await Promise.all(instances.map(instance => instance.workbench.close()));
    await rm(directory, { recursive: true, force: true });
  });

  let modelCalls = 0;
  async function generate(prompt) {
    modelCalls++;
    const { goals, candidates, evidence, observations } = JSON.parse(prompt.split("\n").at(-1));
    const [goal] = goals;
    assert.equal(goal.title, topic);
    const repeated = candidates.find(candidate => candidate.id === "r1");
    assert.ok(repeated);
    if (modelCalls === 1) {
      assert.deepEqual(evidence, []);
      assert.deepEqual(observations, []);
      return { items: [{ goal_id: goal.id, candidate_id: repeated.id, evidence_id: null,
        coverage: "unknown", reason: "去重方法可用于减少重复镜头。" }] };
    }
    assert.match(goal.interests, /字幕/);
    assert.deepEqual(observations, [{ goal_id: goal.id, topic: "镜头语义去重", kind: "self_report",
      text: "我觉得自己熟悉镜头语义去重。", observed_at: "2026-12-01T00:00:00.000Z" }]);
    const [reference] = evidence;
    assert.match(reference.text, /镜头语义去重/);
    return { items: [
      { goal_id: goal.id, candidate_id: repeated.id, evidence_id: reference.id, coverage: "covered", reason: "这里重述了镜头语义去重。" },
      { goal_id: goal.id, candidate_id: "r2", evidence_id: reference.id, coverage: "additional", reason: "在去重之外增加字幕与口型对齐评分。" },
      { goal_id: goal.id, candidate_id: "guessed", evidence_id: null, coverage: "unknown", reason: "凭空猜测" }
    ] };
  }

  function openInstance() {
    const store = openStore(path);
    const wiki = createKnowledgeWiki({ dataDirectory: directory, store });
    const workbench = createWorkbench({
      store, dataDirectory: directory, extractShareUrl: value => value,
      resolveSource: async (url) => ({ platform: "douyin", id: url.split("/").at(-1), url,
        title: "自动混剪镜头语义去重", duration_seconds: 20, mediaUrl: "https://example.test/synthetic.mp4" }),
      transcribe: async (source) => source.id === "one" ? [common] : [common, additional],
      summarize: async ({ source, transcript }) => ({
        title: source.title, summary: transcript.map(row => row.text).join(""), cleaned_transcript: transcript,
        highlights: [{ start: common.start, end: common.end, title: "镜头语义去重", summary: common.text }]
      }),
      personalizationContext: createPersonalizationContext({ goals: store.goals, wiki, store }),
      recommend: (input, options) => recommendWithCodex(input, { ...options, generate })
    });
    const instance = { store, wiki, workbench };
    instances.push(instance);
    return instance;
  }

  const web = openInstance();
  const receiver = openInstance();
  server = createWebServer({ workbench: web.workbench, dataDirectory: directory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (route, method, body, headers = {}) => fetch(base + route, { method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const direct = await fetch(base + "/api/goals");
  assert.equal(direct.status, 200);
  assert.equal(direct.headers.get("set-cookie"), null);
  assert.equal((await request("/api/goals", "POST", { title: " " })).status, 400);
  const created = await request("/api/goals", "POST", { title: topic, context: "改进带货成片",
    experience: "做过基础自动混剪", interests: "镜头重复" });
  assert.equal(created.status, 201);
  const { goal } = await created.json();
  const goalPath = "/api/goals/" + goal.id;
  assert.equal(goal.active, true);
  assert.equal(receiver.workbench.listGoals()[0].id, goal.id);
  assert.equal((await request(goalPath, "PUT", { active: false }, { origin: "https://untrusted.test" })).status, 403);

  async function waitFor(workbench, id, status) {
    for (let i = 0; i < 100; i++) {
      const current = await workbench.getVideoTask(id);
      if (current.status === status) return current;
      assert.ok(!current.error, current.error?.message);
      await delay(10);
    }
    assert.fail(`任务未到达 ${status}`);
  }

  const first = await (await request("/api/submissions", "POST", { share_text: original("one") })).json();
  await waitFor(web.workbench, first.task_id, "ready");
  assert.equal((await request(`/api/tasks/${first.task_id}/summarize`, "POST")).status, 202);
  await waitFor(web.workbench, first.task_id, "complete");
  assert.equal(web.store.findById(first.task_id).note.personal_points[0].coverage, "unknown");

  web.wiki.save({ name: "自动混剪去重", points: [{ text: common.text,
    refs: [{ task_id: first.task_id, start: common.start, end: common.end }] }] });
  assert.equal((await request(goalPath, "PUT", { interests: "字幕口型对齐和语义去重" })).status, 200);
  web.store.mastery.record({ goal_id: goal.id, topic: "镜头语义去重", kind: "self_report",
    text: "我觉得自己熟悉镜头语义去重。", observed_at: "2026-12-01T08:00:00+08:00" });
  const second = await receiver.workbench.submitVideo(original("two"));
  await waitFor(receiver.workbench, second.task_id, "ready");
  await receiver.workbench.summarizeTask(second.task_id);
  const completed = await waitFor(receiver.workbench, second.task_id, "complete");
  const note = JSON.parse(await readFile(completed.note_path, "utf8"));
  assert.deepEqual(note.personal_points.map(point => [point.coverage, point.start, point.end, point.comparison.task_id]), [
    ["covered", common.start, common.end, first.task_id],
    ["additional", additional.start, additional.end, first.task_id]
  ]);
  const html = await (await request(`/notes/${second.task_id}/`, "GET")).text();
  const attachment = await buildResultAttachment(completed, receiver.workbench.renderReadingPage);
  assert.doesNotMatch(attachment.bytes.toString("utf8"), /data-personal-start="8\.25"|对你值得看|AI 混剪成片质量/);
  assert.match(html, /对你值得看/);
  assert.match(html, /资料库已有相关内容/);
  assert.match(html, /对已有资料有新补充/);
  assert.match(html, /data-personal-start="8\.25"/);
  assert.doesNotMatch(html, /做过基础自动混剪|凭空猜测|你已掌握/);

  assert.equal((await request(goalPath, "PUT", { active: false })).status, 200);
  const third = await receiver.workbench.submitVideo(original("three"));
  await waitFor(receiver.workbench, third.task_id, "ready");
  await receiver.workbench.summarizeTask(third.task_id);
  await waitFor(receiver.workbench, third.task_id, "complete");
  assert.equal(receiver.store.findById(third.task_id).note.personal_points, undefined);
  assert.equal(modelCalls, 2);
});
