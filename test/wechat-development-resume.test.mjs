import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAssistantTask } from "../src/entries/wechat/assistant.mjs";
import { openDevelopmentCheckpoint } from "../src/entries/wechat/development-checkpoint.mjs";
import { createDevelopmentJobs } from "../src/entries/wechat/development-jobs.mjs";

test("a saved draft with several edits to one file checks the working tree before applying the first edit", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-draft-check-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const path = "src/entries/wechat/capabilities.mjs";
  const checkpointPath = join(dataDirectory, "checkpoint", "70.sqlite");
  const checkpoint = openDevelopmentCheckpoint(checkpointPath);
  checkpoint.save("final", { summary: "调整两个标签。", edits: [
    { path, before: 'development: "开发任务"', after: 'development: "开发草案"' },
    { path, before: 'assistantStatus: "助手任务进度"', after: 'assistantStatus: "查看助手任务进度"' },
  ] });
  checkpoint.close();
  const events = [];
  const result = await runAssistantTask({ mode: "development", text: "验证同一源码文件的两处编辑" }, {
    dataDirectory, checkpointPath, signal: AbortSignal.timeout(15_000),
    generate: () => assert.fail("A complete checkpoint must not call the model"),
    onActivity: (type, label) => events.push({ type, label }),
  });
  assert.match(result, /已通过语法检查/);
  assert.ok(events.some(event => event.label === "复用已保存的完整草案"));
  assert.ok(events.every(event => event.type !== "agent"));
  const written = await readFile(join(dataDirectory, "assistant-jobs", "code-checkpoint-70", path), "utf8");
  assert.match(written, /development: "开发草案"/);
  assert.match(written, /assistantStatus: "查看助手任务进度"/);
});

test("an old ambiguous conflict can be rechecked while a verified source conflict remains blocked", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const jobs = createDevelopmentJobs(db, {});
  jobs.add(70);
  const block = db.prepare("UPDATE development_runs SET blocked=1,reason=? WHERE ticket=70");
  block.run("受影响的源码已变化，需要重新核对方案。");
  assert.equal(jobs.resume(70), true);
  block.run("源码「src/player.js」与固定版本不同，需要重新核对方案。");
  assert.equal(jobs.resume(70), false);
});
