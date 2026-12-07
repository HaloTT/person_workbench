import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAssistantTask } from "../src/entries/wechat/assistant.mjs";
import { openDevelopmentCheckpoint } from "../src/entries/wechat/development-checkpoint.mjs";
import { createDevelopmentJobs } from "../src/entries/wechat/development-jobs.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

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

test("a resumed task sends its new final result even after the old failure reply was sent", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sent = [];
  const receiver = createReceiver({ db, account: { owner: "owner", bot: "bot" }, workbench: {}, dataDirectory: ".",
    transport: { send: async (text, _context, id) => sent.push({ text, id }) },
    runAssistant: async () => "已通过语法检查。", });
  db.exec(`INSERT INTO inbox(ticket,message_key,kind,state,payload) VALUES(70,'legacy','assistant','assistant_paused','{"mode":"development","text":"验证已确认方案"}');
    INSERT INTO development_runs(ticket,blocked,reason) VALUES(70,1,'受影响的源码已变化，需要重新核对方案。');
    INSERT INTO outbox(id,body,state) VALUES('reply:70','旧任务失败。','sent');`);
  receiver.accept({ msgs: [{ message_id: "continue", message_type: 1, from_user_id: "owner", to_user_id: "bot",
    context_token: "synthetic", item_list: [{ type: 1, text_item: { text: "继续开发任务 #70" } }] }] });
  assert.equal(await receiver.processOne(undefined, "control"), true);
  assert.equal(await receiver.processOne(undefined, "assistant"), true);
  while (await receiver.deliverOne()) { /* Drain the local test transport. */ }
  assert.deepEqual(sent.map(item => item.text), ["已将开发任务 #70 重新排队。", "助手任务 #70\n已通过语法检查。"]);
  assert.equal(db.prepare("SELECT state FROM outbox WHERE id='reply:continued:70'").get().state, "sent");
});
