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

test("旧版空结果仅恢复本人确认过的方案，保留原号、暂停原因与重试能力", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const account = { owner:"owner", bot:"bot" };
  const calls = [];
  const open = () => createReceiver({ db, account, workbench:{}, dataDirectory:".", transport:{},
    runAssistant(action, { onNoDraft }) {
      calls.push(action);
      if (calls.length === 1) { onNoDraft(); return "缺少合成接口。"; }
      return "合成草案已保存。";
    } });
  open();
  db.exec(`INSERT INTO inbox(ticket,message_key,kind,state,result) VALUES
    (8,'plan','conversation','done','开发方案 #8
目标：合成预警
影响范围：涉及金融插件的行情模块
回复「确认方案 #8」'),
    (9,'empty','assistant','done','助手任务 #9
本次没有生成源码改动。
未找到插件'),
    (10,'ok','assistant','done','助手任务 #10
开发草案已写入独立源码副本。');
    INSERT INTO development_plans(ticket,task_text,assistant_ticket) VALUES(8,'',9);
    INSERT INTO development_runs(ticket) VALUES(9),(10);
    INSERT INTO outbox(id,body,state) VALUES('reply:9','原回复','sent');`);
  const state = ticket => db.prepare("SELECT state FROM inbox WHERE ticket=?").get(ticket).state;
  let receiver = open();
  assert.equal(state(9),"assistant_paused");
  assert.equal(state(10),"done");
  assert.equal(await receiver.processOne(undefined,"assistant"),false);
  for (const id of ["a","b"]) {
    receiver.accept({ msgs:[{message_id:id,message_type:1,from_user_id:"owner",to_user_id:"bot",
      context_token:"synthetic",item_list:[{type:1,text_item:{text:"继续开发任务 #9"}}]}] });
    await receiver.processOne(undefined,"control");
    await receiver.processOne(undefined,"assistant");
    if (id === "a") {
      assert.equal(state(9),"assistant_paused");
      assert.equal(db.prepare("SELECT reason FROM development_runs WHERE ticket=9").get().reason,"缺少合成接口。");
      receiver = open();
    }
  }
  assert.equal(calls.length,2);
  assert.equal(calls[0].finance,true);
  assert.match(calls[0].text,/合成预警/);
  assert.equal(state(9),"done");
  assert.match(db.prepare("SELECT body FROM outbox WHERE id='reply:continued:9'").get().body,/合成草案已保存/);
});

test("已缓存的空结果不会复用旧会话，非法阶段编辑不能写入进度", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(),"empty-result-"));
  t.after(()=>rm(dataDirectory,{recursive:true,force:true}));
  const checkpointPath = join(dataDirectory,"test","8.sqlite");
  const saved = openDevelopmentCheckpoint(checkpointPath);
  saved.save("final",{summary:"找不到源码",edits:[]});
  saved.save("session","old");
  saved.save("revision","invalid");
  saved.close();
  const action = { mode:"development", text:"新增合成资料" };
  const options = { dataDirectory, checkpointPath, signal:AbortSignal.timeout(15000) };
  await assert.rejects(runAssistantTask(action,{...options,generate(_p,_s,_stop,opt) {
    assert.equal(opt.resumeSession,undefined);
    return {complete:false,summary:"错误路径",edits:[{path:"plugins/finance/src/demo.mjs",before:"",after:"export {}"}]};
  }}),/无效编辑/);
  const result = await runAssistantTask(action,{...options,generate:()=>({complete:true,summary:"暂缺合成资料",edits:[]})});
  assert.match(result,/暂缺合成资料/);
  const check = openDevelopmentCheckpoint(checkpointPath);
  try {
    assert.equal(check.read("final"),null);
    assert.equal(check.read("draft"),null);
  } finally { check.close(); }
});
