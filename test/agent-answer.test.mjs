import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { AgentAnswerError, answerAgent } from "../src/agent/answer.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const input = prompt => JSON.parse(prompt.split("\n").at(-1));
const reply = (text, sources = []) => ({ action: "reply", text, sources, target: 0, query: "" });
const call = (action, query = "", target = 0) => ({ ...reply(""), action, query, target });

function fixture(t) {
  const store = openStore(":memory:");
  const wiki = { names: () => [] };
  const workbench = createWorkbench({ store, searchKnowledge: createKnowledgeSearch({ store, wiki }) });
  t.after(() => workbench.close());
  const id = "a".repeat(64);
  const task = store.registerSource("upload:" + id, { id, platform: "upload", title: "采访录音" });
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: 11.25, end: 16, text: "保留现场底噪样本。" }]);
  store.saveNote(task.id, { source: task.source, title: "采访录音", summary: "在录制前留好空白。",
    highlights: [{ start: 8, end: 20, title: "采样", summary: "预留十秒。" }] });
  const goal = workbench.saveGoal({ title: "录音练习", context: "完成三次练习" });
  workbench.saveGoal({ title: "无关目标" });
  return { workbench, task: task.id, goal: goal.id };
}

test("ordinary follow-ups use only recent dialogue and the restricted generator", async () => {
  const history = [{ role: "user", text: "太早的内容" }, ...Array.from({ length: 16 }, () => ({ role: "assistant", text: "草稿" }))];
  const workbench = new Proxy({}, { get: () => assert.fail("unexpected workspace read") });
  const result = await answerAgent({ text: "继续", history, workbench, generate(prompt, schema, _, options) {
    assert.equal(options.disableExtraTools, true);
    assert.equal(options.environment.ARK_API_KEY, undefined);
    assert.equal(options.mcpServers, undefined);
    assert.equal(options.onWebSearch, undefined);
    assert.equal(input(prompt).actions.includes("web"), false);
    assert.deepEqual(input(prompt).history, history.slice(1));
    assert.deepEqual(input(prompt).sources, []);
    return z.fromJSONSchema(schema).parse(reply("这是[草稿](https://fabricated.example.org/)"));
  } });
  assert.deepEqual(result, { text: "这是草稿", sources: [] });
});

test("task lookup, note summary, transcript search and citations use the read-only workspace API", async t => {
  const { workbench, task } = fixture(t);
  const progress = [], turns = [];
  const plan = [call("tasks"), call("note", "", 1), call("note", "底噪", 1), reply("先采样。", [4, 3, 4])];
  const result = await answerAgent({ text: "最近那条录音讲什么？", workbench, onProgress: stage => progress.push(stage),
    generate(prompt, schema) {
      turns.push(input(prompt));
      return z.fromJSONSchema(schema).parse(plan.shift());
    } });
  assert.deepEqual(turns[1].sources[0], { id: 1, title: "采访录音", status: "complete", canReadNote: true });
  assert.equal(turns[2].sources[1].summary, "在录制前留好空白。");
  assert.equal(turns[3].sources[3].transcript, "保留现场底噪样本。");
  assert.ok(progress.some(stage => stage.includes("任务")));
  assert.doesNotMatch(JSON.stringify(turns), new RegExp(task));
  assert.deepEqual(result.sources, [
    { title: "采访录音", href: "/notes/" + task + "/#t=11.25", start: 11.25, end: 16 },
    { title: "采访录音", href: "/notes/" + task + "/#t=8", start: 8, end: 20 }
  ]);
});

test("explicit attachments and knowledge results stay scoped to selected records", async t => {
  const { workbench, task, goal } = fixture(t);
  const context = [{ type: "goal", id: goal }, { type: "task", id: task }];
  const result = await answerAgent({ text: "按选中的目标分析", workbench, context, generate(prompt) {
    assert.doesNotMatch(prompt, /无关目标/);
    assert.match(prompt, /完成三次练习/);
    const { sources, videoSource } = input(prompt);
    assert.equal(sources[videoSource - 1].summary, "在录制前留好空白。");
    assert.doesNotMatch(prompt, new RegExp(task));
    assert.match(prompt, /预留|在录制前留好空白/);
    if (!input(prompt).steps.length) return call("knowledge", "底噪");
    assert.match(prompt, /保留现场底噪样本/);
    return reply("可对照原片练习。", [1, 4, 200, "1", { href: "file://secret" }]);
  } });
  assert.deepEqual(result.sources.map(source => source.href), ["/#goals", "/notes/" + task + "/#t=11.25"]);
});

test("imported text offsets link to the Wiki, never a fabricated video or file URL", async () => {
  const external = "ext-" + "b".repeat(64);
  const workbench = { searchKnowledge: () => ({
    clips: [{ task_id: external, title: "采访方法", text: "先列问题。", start: 0, end: 5 },
      { task_id: "../../x", start: 0, end: 2, text: "非法结果" }],
    observations: [{ text: "无关观察" }]
  }) };
  const result = await answerAgent({ text: "采访", workbench, generate(prompt) {
    if (!input(prompt).steps.length) return call("knowledge", "采访");
    assert.doesNotMatch(prompt, /无关观察|非法结果/);
    return reply("先列问题。", [1]);
  } });
  assert.deepEqual(result.sources, [{ title: "采访方法", href: "/#wiki/source/" + external + "/0/5" }]);
});

test("disabled capabilities and unsupported actions are enforced independently of generated output", async () => {
  let reads = 0;
  const workbench = { listGoals() { reads++; } };
  for (const action of ["goals", "knowledge", "tasks", "web", "note", "saveGoal"]) {
    await assert.rejects(answerAgent({ workbench, text: "看看目标", tools: { workspace: false },
      context: [{ type: "goal", id: "12345678-0000-4000-8000-123456789abc" }], generate(prompt) {
        assert.deepEqual(input(prompt).actions, ["reply"]);
        return call(action);
      } }), error => error instanceof AgentAnswerError && error.statusCode === 502 && /可用的操作/.test(error.message));
  }
  assert.equal(reads, 0);
});

test("public search receives only current public keywords and returns observed links", async t => {
  const { workbench, task } = fixture(t);
  const url = "https://notice.example.org/report";
  const webPrompts = [];
  const result = await answerAgent({ text: "查一下今天公开报告", tools: { web: true }, workbench,
    context: [{ type: "task", id: task }], history: [{ role: "assistant", text: "私密对话" }],
    generate(prompt, schema, signal, { onWebSearch }) {
      if (onWebSearch) {
        webPrompts.push(prompt);
        onWebSearch({ action: { url } });
        return { status: "complete", format: "text", answer: "已发布。", sources: [url, "https://fake.example.org/"] };
      }
      const { steps, sources, actions } = input(prompt);
      if (!steps.length) return call("web", "今天 公开报告");
      assert.ok(!actions.includes("web"));
      assert.equal(sources.at(-1).publicResult, "已发布。");
      return reply("已发布。", [sources.at(-1).id]);
    } });
  assert.equal(webPrompts.length, 1);
  assert.equal(input(webPrompts[0]).query, "今天 公开报告");
  assert.doesNotMatch(webPrompts[0], /私密对话|采访录音|录制前/);
  assert.deepEqual(result.sources, [{ title: "notice.example.org", href: url }]);
});

test("history, local paths and secrets cannot become public queries", async () => {
  for (const [text, query] of [["帮我查一下", "以前的地址"], ["查 alice@example.org", "alice"],
    ["查 C:\\private\\file.txt", "private"], ["查 token=abc", "abc"]]) {
    const prompts = [];
    await answerAgent({ text, tools: { web: true }, history: [{ role: "user", text: "以前的地址" }],
      generate(prompt) {
        prompts.push(prompt);
        return prompts.length === 1 ? call("web", query) : reply("请提供公开检索词。");
      } });
    assert.equal(prompts.length, 2);
    assert.match(input(prompts[1]).steps[0].error, /公开/);
  }
});

test("duplicate queries are not replayed and a turn has a bounded number of tool requests", async () => {
  let calls = 0, rounds = 0;
  const workbench = { listGoals() { calls++; return []; } };
  await answerAgent({ text: "目标", workbench, generate(prompt) {
    rounds++;
    return input(prompt).actions.includes("goals") ? call("goals") : reply("没查到。");
  } });
  assert.equal(rounds, 3);
  assert.equal(calls, 1);
});

test("cancellation prevents follow-up lookups and arbitrary model failures reveal no host information", async () => {
  const controller = new AbortController();
  const reason = new Error("已取消");
  await assert.rejects(answerAgent({ text: "任务", signal: controller.signal, generate(_, __, signal) {
    assert.equal(signal, controller.signal);
    controller.abort(reason);
    return call("tasks");
  } }), error => error === reason);
  await assert.rejects(answerAgent({ text: "你好", generate() { throw new Error("C:\\private\\secret"); } }),
    error => error instanceof AgentAnswerError && !error.message.includes("private"));
});

test("goal lookup lists summaries and discloses details only for the requested title", async t => {
  const { workbench } = fixture(t);
  const result = await answerAgent({ text: "录音目标的背景是什么？", workbench, generate(prompt) {
    const { sources, steps } = input(prompt);
    if (steps.length === 0) return call("goals");
    if (steps.length === 1) {
      assert.equal(sources.length, 2);
      assert.doesNotMatch(prompt, /完成三次练习/);
      return call("goals", "录音练习");
    }
    assert.equal(sources.at(-1).context, "完成三次练习");
    return reply("完成三次练习。", [sources.at(-1).id]);
  } });
  assert.deepEqual(result.sources, [{ title: "目标 · 录音练习", href: "/#goals" }]);
});

test("task errors and transient URLs stay private; partial attachments and failed queries are reported", async () => {
  const id = "ac079f82-a502-487a-9d68-2e3bec96c1eb";
  const workbench = {
    readArchivedNote: () => null,
    listGoals: () => [],
    listTasks: () => [{ task_id: id, status: "failed", source: { title: "测试 https://video.example.org/?secret" },
      error: { stage: "transcribing", message: "C:\\private\\file" } }],
    searchKnowledge() { throw new Error("C:\\private\\wiki"); }
  };
  const result = await answerAgent({ text: "核对任务", workbench, context: [{ type: "task", id }, { type: "goal", id }],
    generate(prompt) {
      const { warning, steps, sources } = input(prompt);
      assert.match(warning, /1 项附加资料/);
      assert.doesNotMatch(prompt, /secret|private/);
      assert.equal(sources[0].status, "failed");
      if (!steps.length) return call("knowledge", "测试");
      assert.match(steps[0].error, /失败/);
      return reply("投递处理失败。", [1]);
    } });
  assert.equal(result.sources[0].href, "/#history");
});
