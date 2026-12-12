import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAgentJobs, planDevelopment } from "../src/agent/jobs.mjs";
import { DevelopmentConflict } from "../src/entries/wechat/assistant.mjs";
import { CodexGenerationError } from "../src/video-notes/codex-summary.mjs";

const first = { id: "request-1", chat: "chat-1", kind: "assistant", text: "整理提纲" };
const second = { id: "request-2", chat: "chat-2", kind: "development", text: "新增示例文件" };

async function fixture(t, options) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-queue-"));
  const open = () => {
    const db = new DatabaseSync(join(dataDirectory, "agent.sqlite"));
    const jobs = createAgentJobs({ db, dataDirectory, ...options });
    return { jobs, async close() { await jobs.close(); db.close(); } };
  };
  let current = open();
  t.after(async () => {
    await current.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { dataDirectory, jobs: current.jobs, async restart() {
    await current.close();
    current = open();
    return current.jobs;
  } };
}

test("confirmed jobs serialize, deduplicate, stop and resume without accepting stale results", async t => {
  const calls = [];
  const pending = Promise.withResolvers();
  const { jobs } = await fixture(t, { runAssistant: async ({ mode }, options) => {
    calls.push({ mode, ...options });
    options.onProgress("查询中");
    if (calls.length === 1) return pending.promise;
    return "已完成：" + mode;
  } });
  assert.throws(() => jobs.enqueue({ ...first, text: " " }), { statusCode: 400 });
  assert.equal(jobs.enqueue(first).state, "queued");
  jobs.enqueue(second);
  await setImmediate();
  try {
    assert.equal(calls.length, 1);
    assert.equal(jobs.enqueue(first).progress, "查询中");
    assert.throws(() => jobs.enqueue({ ...first, text: "其他内容" }), { statusCode: 409 });
    assert.equal(jobs.stop(second.id).state, "stopped");
    assert.equal(jobs.stop(first.id).state, "stopped");
    assert.ok(calls[0].signal.aborted);
    assert.equal(jobs.resume(first.id).state, "queued");
    await setImmediate();
    assert.equal(calls.length, 1);
  } finally {
    pending.resolve("过期结果");
  }
  await setImmediate();
  assert.equal(jobs.enqueue(first).result, "已完成：general");
  jobs.resume(second.id);
  await setImmediate();
  assert.deepEqual(calls.map(call => call.mode), ["general", "general", "development"]);
  jobs.deleteChat(first.chat);
  assert.deepEqual(jobs.list().map(job => job.id), [second.id]);
});

test("reopening the queue restores its pending jobs and reuses the original development checkpoint", async t => {
  const paths = [];
  const { jobs, restart } = await fixture(t, { runAssistant: async ({ mode }, { signal, checkpointPath }) => {
    if (mode === "general") return "提纲";
    paths.push(checkpointPath);
    if (paths.length === 1) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return "草案";
  } });
  jobs.enqueue(second);
  jobs.enqueue(first);
  await setImmediate();
  assert.equal(jobs.enqueue(second).state, "running");
  const restored = await restart();
  await setImmediate();
  assert.equal(restored.enqueue(first).result, "提纲");
  assert.equal(restored.enqueue(second).result, "草案");
  assert.equal(paths.length, 2);
  assert.ok(paths[0] && paths[0] === paths[1]);
  assert.equal((await restart()).enqueue(second).state, "done");
});

test("development rounds pause after their budget and changed source requires another plan", async t => {
  let now = 0;
  let count = 0;
  const { jobs } = await fixture(t, { developmentClock: { now: () => now },
    runAssistant: async (_, { timeoutMs, onProgress }) => {
      if (++count === 3) throw new DevelopmentConflict("源码已变化");
      now += timeoutMs;
      onProgress("已保存进度");
      throw new CodexGenerationError("本轮结束", "timeout");
    }
  });
  jobs.enqueue(second);
  await setImmediate();
  assert.equal(count, 2);
  assert.equal(jobs.list()[0].state, "paused");
  assert.match(jobs.list()[0].error, /60 分钟/);
  jobs.resume(second.id);
  await setImmediate();
  assert.equal(jobs.list()[0].state, "paused");
  assert.match(jobs.list()[0].error, /源码已变化/);
  assert.throws(() => jobs.resume(second.id), { statusCode: 409 });
});

test("development asks for clarification before proposing an isolated draft", async () => {
  const history = [{ role: "user", text: "希望调整首页" }];
  const ask = generate => planDevelopment({ text: "增加一个入口", history, generate });
  assert.deepEqual(await ask(async () => ({ question: "打开哪个页面？" })), { question: "打开哪个页面？" });
  assert.match((await ask(async () => ({ existing: "点快捷操作" }))).question, /点快捷操作/);
  const plan = await ask(async (prompt, schema, signal, options) => {
    assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)).context, history);
    assert.equal(options.disableExtraTools, true);
    return { goal: "首页增加入口", approach: "增加导航", impact: "仅首页", verification: "检查手机布局" };
  });
  assert.match(plan, /首页增加入口[\s\S]*增加导航[\s\S]*仅首页[\s\S]*检查手机布局/);
});

test("a completed development conversation without edits does not report a finished draft", async t => {
  const { jobs } = await fixture(t, { generate: async () => ({ summary: "请补充范围", edits: [] }) });
  jobs.enqueue(second);
  await t.waitFor(() => assert.equal(jobs.list()[0].state, "no_draft"), { timeout: 15000 });
  assert.match(jobs.list()[0].result, /请补充范围/);
});

test("a synthetic edit is checked and written only to an independent source copy", async t => {
  const path = "examples/agent-draft-synthetic.js";
  const code = "export const title = '示例';";
  let options;
  const { dataDirectory, jobs } = await fixture(t, { generate: async (prompt, schema, signal, input) => {
    options = input;
    return { summary: "新增示例", edits: [{ path, before: "", after: code }] };
  } });
  jobs.enqueue(second);
  await t.waitFor(() => assert.ok(!["running", "queued"].includes(jobs.list()[0].state)), { timeout: 30000 });
  const [job] = jobs.list();
  assert.equal(job.state, "done", job.error);
  assert.equal(options.disableExtraTools, true);
  assert.ok(options.mcpServers.workbench_source);
  const directory = job.result.split("本机目录：").at(-1);
  assert.ok(resolve(directory).startsWith(resolve(dataDirectory, "assistant-jobs") + sep));
  assert.equal(await readFile(join(directory, path), "utf8"), code);
  await assert.rejects(readFile(path), { code: "ENOENT" });
});
