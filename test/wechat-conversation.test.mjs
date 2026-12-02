import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { defaultWechatCapabilities, saveWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { createGoalStore } from "../src/knowledge/goals.mjs";

function conversation(t, { respond, workbench = {}, runAssistant = () => assert.fail("Unexpected assistant job"),
  searchWeb = () => assert.fail("Unexpected public search"), download = () => assert.fail("Unexpected attachment download") }) {
  const directory = mkdtempSync(join(tmpdir(), "workbench-conversation-test-"));
  const path = join(directory, "receiver.sqlite");
  const account = { owner: "synthetic-owner", bot: "synthetic-bot" };
  const sent = [];
  let db, receiver, sequence = 0;
  function reopen() {
    db?.close();
    db = new DatabaseSync(path);
    receiver = createReceiver({ db, account, dataDirectory: directory, workbench, runAssistant, searchWeb,
      transport: { download, send: async text => { sent.push(text); } },
      generate: (prompt, schema) => respond(JSON.parse(prompt.split("\n").at(-1)), schema.properties.action.enum) });
  }
  reopen();
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  function receiveItems(item_list) {
    receiver.accept({ msgs: [{ message_id: ++sequence, message_type: 1, from_user_id: account.owner,
      to_user_id: account.bot, context_token: "synthetic-context", item_list }] });
  }
  function receive(text, quoted = false) {
    receiveItems([{ type: 1, text_item: { text }, ...(quoted ? { ref_msg: { message_id: "quoted-original" } } : {}) }]);
  }
  async function deliver() {
    while (await receiver.deliverOne()) { /* Pump the local outbox. */ }
    return sent.splice(0);
  }
  async function ask(text, quoted, lane = "conversation") {
    receive(text, quoted);
    assert.equal(await receiver.processOne(undefined, lane), true);
    const replies = await deliver();
    assert.equal(replies.length, 1);
    return replies[0];
  }
  return { ask, receive, receiveItems, reopen, deliver, step: lane => receiver.processOne(undefined, lane),
    setCapabilities: settings => saveWechatCapabilities(directory, settings) };
}

function reply(action, text = null, ticket = 0, facts = []) { return { action, text, ticket, facts }; }

test("a natural public query and follow-up search only with the rewritten question and deliver sourced replies", async t => {
  const today = "今天 CCTV-5 的节目单";
  const tomorrow = "明天 CCTV-5 的节目单";
  const privateNote = "这是我私人的课堂笔记。";
  const queries = [];
  const source = "https://example.com/programs";
  const chat = conversation(t, {
    respond({ message, history }, actions) {
      assert.ok(actions.includes("web_search"));
      if (message === privateNote) return reply("reply", "我知道了。");
      if (message === "明天呢？") {
        assert.ok(history.some(turn => turn.role === "user" && turn.text.includes("CCTV-5")));
        return reply("web_search", tomorrow);
      }
      return reply("web_search", today);
    },
    async searchWeb(query) {
      queries.push(query);
      return `合成节目查询\n来源：${source}`;
    }
  });
  await chat.ask(privateNote);
  assert.match(await chat.ask("CCTV-5 今天播什么？"), /合成节目查询\n来源：https:\/\/example\.com\/programs/);
  chat.reopen();
  assert.match(await chat.ask("明天呢？"), /合成节目查询\n来源：https:\/\/example\.com\/programs/);
  assert.deepEqual(queries, [today, tomorrow]);
});

test("search respects changes to the capability and avoids provider calls on quoted or private queries", async t => {
  let runs = 0;
  const chat = conversation(t, {
    respond({ message }, actions) {
      if (message === "引用的请求") assert.ok(!actions.includes("web_search"));
      if (message === "看看这个地址") return reply("web_search", "https://example.com/?token=hidden");
      if (message === "看看这段凭据") return reply("web_search", "Bearer synthetic-credential-for-testing");
      return reply("web_search", "今天 CCTV-5 的节目单");
    },
    async searchWeb() { runs++; throw new Error("unexpected-private-provider-detail"); }
  });
  await chat.setCapabilities({ webSearch: false });
  assert.match(await chat.ask("今天 CCTV-5 有什么节目？"), /联网搜索已关闭.*设置/);
  await chat.setCapabilities({ webSearch: true });
  assert.match(await chat.ask("再查一次今天的节目单"), /没有查到可核对的公开资料/);
  assert.doesNotMatch(await chat.ask("引用的请求", true), /unexpected-private-provider-detail/);
  assert.match(await chat.ask("看看这个地址"), /公开名称/);
  assert.match(await chat.ask("看看这段凭据"), /公开名称/);
  assert.equal(runs, 1);
});

test("a greeting gets a short reply and a follow-up writing request uses the conversation saved before restart", async t => {
  const first = "新卡片的主角是三棱镜，我想写个短标题。";
  const followup = "沿用刚才的主角，给我一个四字标题。";
  let captured;
  const chat = conversation(t, { respond({ message, history }) {
    if (message === "在吗") return reply("reply", "在，怎么了？");
    if (message === first) return reply("reply", "可以写它把光拆开的效果。");
    assert.equal(message, followup);
    captured = history;
    return reply("reply", history.some(turn => turn.role === "user" && turn.text === first) ? "一镜分光" : "你说的是哪一件？");
  } });
  const greeting = await chat.ask("在吗");
  assert.equal(greeting, "在，怎么了？");
  assert.doesNotMatch(greeting, /上传|相册|投递/);
  assert.equal(await chat.ask(first), "可以写它把光拆开的效果。");
  chat.reopen();
  assert.equal(await chat.ask(followup), "一镜分光");
  assert.deepEqual(captured, [{ role: "user", text: "在吗" }, { role: "assistant", text: greeting },
    { role: "user", text: first }, { role: "assistant", text: "可以写它把光拆开的效果。" }]);
  assert.equal(await chat.step("assistant"), false);
});

test("a plain development request queues the owner's exact words; quoted text cannot enqueue work and status comes from the job", async t => {
  const request = "请把工作台的笔记列表加上按日期筛选，直接修改代码并验证。";
  const completion = "合成实现已完成，日期筛选用例通过。";
  const modelClaim = "模型声称已经上线。";
  const runs = [];
  const allowed = [];
  const chat = conversation(t, { respond({ message, assistantTickets }, actions) {
    if (message === request) {
      allowed.push(actions.includes("development"));
      // Even a model that ignores its quoted-message schema cannot authorize the job.
      return reply("development", modelClaim);
    }
    assert.equal(assistantTickets.length, 1);
    return reply("assistant_status", modelClaim, assistantTickets[0]);
  }, runAssistant(action) { runs.push({ mode: action.mode, text: action.text }); return completion; } });

  const quotedReply = await chat.ask(request, true);
  assert.doesNotMatch(quotedReply, /接下|已排队|已经上线/);
  assert.equal(await chat.step("assistant"), false);
  const receipt = await chat.ask(request);
  assert.match(receipt, /(?:开发|助手)任务.*#\d+/);
  assert.deepEqual(allowed, [false, true]);
  assert.deepEqual(runs, []);
  assert.match(await chat.ask("我让你加的筛选排到哪里了？"), /已排队/);
  assert.equal(await chat.step("assistant"), true);
  assert.deepEqual(runs, [{ mode: "development", text: request }]);
  const [delivered] = await chat.deliver();
  assert.ok(delivered.endsWith(completion));
  assert.equal(await chat.ask("那个开发任务现在怎么样了？"), delivered);
  assert.doesNotMatch(delivered, /已经上线/);
  assert.equal(await chat.step("assistant"), false);
});

test("natural goal and video-status questions use the confirmed plan and the correct video receipt", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const goals = createGoalStore(db);
  const active = goals.save({ title: "准备材料实验课" });
  goals.save({ title: "过期的讲座安排", active: false });
  const proposal = { title: active.title, context: "", experience: "", interests: "", outcome: "学生能复现承重对照", stages: [
    { title: "搭建样本", approach: "折两个相同纸盒", done_when: "两个纸盒尺寸一致" }
  ] };
  goals.saveInterview(active.id, 0, { status: "proposal", proposal, messages: [] });
  goals.saveInterview(active.id, 1, { status: "confirmed", proposal: null, messages: [] }, { confirmation: proposal });
  const modelClaim = "虚构结果已经完成。";
  const chat = conversation(t, { workbench: { listGoals: goals.list,
    submitVideo: async () => ({ task_id: "synthetic-video" }),
    getVideoTask(id) { assert.equal(id, "synthetic-video"); return { status: "transcribing", source: { title: "本周课堂样片" } }; }
  }, respond({ message, tickets, facts }) {
    if (message === "我现在的目标怎么安排的？") return reply("goals", modelClaim);
    assert.equal(tickets.length, 1);
    const fact = facts.find(item => item.id === `${tickets[0]}.status`);
    assert.ok(fact);
    return reply("answer", modelClaim, 0, [fact.id]);
  } });
  const goalReply = await chat.ask("我现在的目标怎么安排的？");
  for (const value of [active.title, proposal.outcome, proposal.stages[0].title]) assert.ok(goalReply.includes(value));
  assert.doesNotMatch(goalReply, /过期的讲座安排|虚构结果/);
  chat.receive("https://v.douyin.com/synthetic/");
  assert.equal(await chat.step("video"), true);
  const [receipt] = await chat.deliver();
  const ticket = /投递 #(\d+)/.exec(receipt)[1];
  const status = await chat.ask(`刚发的视频投递 #${ticket} 做好了吗？`);
  assert.ok(status.includes(`#${ticket}`));
  assert.match(status, /本周课堂样片.*正在转录/);
  assert.doesNotMatch(status, /虚构结果|已完成/);
});

test("disabling a capability blocks the action, its private context, and alternate request paths", async t => {
  const attempts = {
    "助手：写个标题": "reply",
    "我设置了什么目标": "goals",
    "上条视频讲了什么": "answer",
    "把笔记重新发我": "result",
    "开发任务做完了吗": "assistant_status",
    "请修改工作台正文": "development",
  };
  let goals = 0;
  let submissions = 0;
  let videoLookups = 0;
  const chat = conversation(t, {
    respond({ message, tickets, assistantTickets, facts }, actions) {
      assert.deepEqual(tickets, []);
      assert.ok(!facts.some(({ id }) => id === "usage.result" || id.startsWith("1.")));
      if (message === "工作台里我有哪些目标？") {
        assert.deepEqual(assistantTickets, [2]);
        assert.ok(actions.includes("goals"));
        assert.ok(!actions.includes("reply"));
        return reply("goals");
      }
      assert.deepEqual(assistantTickets, []);
      if (message === "帮助") return reply("help");
      const action = attempts[message];
      if (action !== "answer") assert.ok(!actions.includes(action));
      if (action === "goals") return reply("disabled", "goalLookup");
      // Even an unexpected output from the model cannot add actions or read disabled facts.
      return reply(action, "模型生成的内容", 1, ["1.summary"]);
    },
    workbench: {
      submitVideo() { submissions++; return { task_id: "synthetic-video" }; },
      getVideoTask() { videoLookups++; return { status: "transcribing" }; },
      listGoals() { goals++; return [{ active: true, title: "已开启后查询到的目标" }]; },
    },
    runAssistant() { return "已经受理的开发任务正常完成。"; },
  });
  chat.receive("https://v.douyin.com/synthetic/");
  chat.receive("开发：写一份受理后才关闭的合成方案");
  assert.equal((await chat.deliver()).length, 2);
  assert.equal(await chat.step("video"), true);

  await chat.setCapabilities({ conversation: false, videoSubmission: false, videoLookup: false,
    goalLookup: false, assistantStatus: false, development: false });
  chat.receive("https://v.douyin.com/rejected/");
  chat.receiveItems([{ type: 4, file_item: { file_name: "合成.mov" } }]);
  chat.receive("开发：新建一个没受理的文件");
  const rejected = await chat.deliver();
  assert.equal(rejected.length, 3);
  for (const body of rejected.slice(0, 2)) assert.match(body, /微信视频投递已关闭/);
  assert.match(rejected[2], /开发任务已关闭/);
  assert.doesNotMatch(rejected.join("\n"), /已收到投递|已接下助手任务/);

  const expected = [/日常对话与文字处理已关闭/, /工作台目标查询已关闭/, /视频笔记与结果查询已关闭/,
    /视频笔记与结果查询已关闭/, /助手任务进度已关闭/, /开发任务已关闭/];
  for (const [index, message] of Object.keys(attempts).entries()) {
    assert.match(await chat.ask(message), expected[index]);
  }
  assert.match(await chat.ask("查结果 1", false, "control"), /视频笔记与结果查询已关闭/);
  assert.match(await chat.ask("查助手任务 2", false, "control"), /助手任务进度已关闭/);
  assert.doesNotMatch(await chat.ask("查结果 2", false, "control"), /已经受理|助手任务 #2/);
  assert.doesNotMatch(await chat.ask("帮助"), /查结果|查助手任务|直接跟我聊/);
  assert.equal(goals, 0);
  assert.equal(videoLookups, 0);
  assert.equal(await chat.step("video"), true);
  assert.equal(await chat.step("video"), false);
  assert.equal(videoLookups, 1);
  assert.equal(submissions, 1);
  assert.equal(await chat.step("assistant"), true);
  assert.match((await chat.deliver())[0], /已经受理的开发任务正常完成/);
  assert.equal(await chat.step("assistant"), false);

  await chat.setCapabilities({ goalLookup: true, assistantStatus: true });
  assert.match(await chat.ask("工作台里我有哪些目标？"), /已开启后查询到的目标/);
  assert.match(await chat.ask("查结果 2", false, "control"), /已经受理的开发任务正常完成/);
  assert.equal(goals, 1);
});

test("history off excludes earlier and current turns from memory and development handoff", async t => {
  const previous = "记得合成方案主角是一只纸鹤。";
  const duringOff = "这句话只在观测会话里保留。";
  const contexts = [];
  const request = "我确认，请直接实现刚才的方案。";
  const jobs = [];
  const chat = conversation(t, {
    respond({ message, history }) {
      contexts.push(history);
      return message === request ? reply("development") : reply("reply", "好。");
    },
    runAssistant({ text }) { jobs.push(text); return "合成开发结果。"; },
  });
  await chat.ask(previous);
  await chat.setCapabilities({ conversationHistory: false });
  await chat.ask(duringOff);
  assert.match(await chat.ask(request), /已接下助手任务/);
  assert.equal(await chat.step("assistant"), true);
  await chat.deliver();
  assert.deepEqual(jobs, [request]);
  await chat.setCapabilities({ conversationHistory: true });
  await chat.ask("重新开启记忆后，记得我说过什么吗？");
  assert.deepEqual(contexts.slice(0, 3), [[], [], []]);
  assert.deepEqual(contexts[3], [{ role: "user", text: previous }, { role: "assistant", text: "好。" }]);
});

test("no enabled conversation routes keep static help available without invoking Codex", async t => {
  const chat = conversation(t, { respond: () => assert.fail("Unexpected Codex classification") });
  await chat.setCapabilities(Object.fromEntries(Object.keys(defaultWechatCapabilities).map(key => [key, false])));
  assert.match(await chat.ask("可以聊聊吗？"), /微信浮窗左上角/);
  assert.doesNotMatch(await chat.ask("帮助"), /联网查询|查结果|查助手任务|直接跟我聊/);
});
