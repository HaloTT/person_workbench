import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { defaultWechatCapabilities, saveWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { createGoalStore } from "../src/knowledge/goals.mjs";

function conversation(t, { respond, workbench = {}, runAssistant = () => assert.fail("Unexpected assistant job"),
  proposeDevelopment = () => assert.fail("Unexpected development plan"), developmentClock,
  searchWeb = () => assert.fail("Unexpected public search"), download = () => assert.fail("Unexpected attachment download") }) {
  const directory = mkdtempSync(join(tmpdir(), "workbench-conversation-test-"));
  const path = join(directory, "receiver.sqlite");
  const account = { owner: "synthetic-owner", bot: "synthetic-bot" };
  const sent = [];
  let db, receiver, sequence = 0;
  function reopen() {
    db?.close();
    db = new DatabaseSync(path);
    receiver = createReceiver({ db, account, dataDirectory: directory, workbench, runAssistant, proposeDevelopment, searchWeb, developmentClock,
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
const examplePlan = { goal: "支持日期筛选", approach: "复用笔记列表查询并加入日期参数",
  impact: "笔记列表和查询接口", verification: "按日期筛选并核对列表" };

test("owner knowledge lookup finds cited clips, earlier questions and first answers across conversations", async t => {
  const ref = { task_id: "synthetic-note", start: 4, end: 10 };
  const chat = conversation(t, {
    respond(_input, actions) {
      return actions.includes("knowledge") ? reply("knowledge", "合成方法") : reply("reply", "请先开启笔记查询。");
    },
    workbench: { searchKnowledge(query) {
      assert.equal(query, "合成方法");
      return { clips: [{ ...ref, title: "例子", text: "片段" }], points: [],
        questions: [{ question: "为什么？", answer: "合成回答", refs: [ref] }],
        feedback: [{ task_id: ref.task_id, topic: "方法", correct: false, evidence: { ...ref, quote: "原句" } }] };
    } },
  });
  chat.reopen();
  const body = await chat.ask("之前哪些笔记和自测讲过合成方法？");
  for (const term of ["0:04–0:10", "为什么？", "答错", "原句", "synthetic-note"]) assert.ok(body.includes(term));
  assert.equal((body.match(/synthetic-note/gu) || []).length, 1);
  await chat.setCapabilities({ videoLookup: false });
  assert.match(await chat.ask("再查一下合成方法"), /开启笔记查询/);
});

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
  assert.match(await chat.ask("再查一次今天的节目单"), /公开查询没有完成/);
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

test("a natural development request needs a delivered plan and owner confirmation, and job status comes from the queue", async t => {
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
    if (message.startsWith("确认方案")) return reply("reply", "引用的确认不算数。");
    assert.equal(assistantTickets.length, 1);
    return reply("assistant_status", modelClaim, assistantTickets[0]);
  }, proposeDevelopment({ request: original }) {
    assert.equal(original, request);
    return examplePlan;
  }, runAssistant(action) { runs.push({ mode: action.mode, text: action.text }); return completion; } });

  const quotedReply = await chat.ask(request, true);
  assert.doesNotMatch(quotedReply, /接下|已排队|已经上线/);
  assert.equal(await chat.step("assistant"), false);
  const plan = await chat.ask(request);
  assert.match(plan, /开发方案 #2[\s\S]*技术方案：复用笔记列表查询[\s\S]*影响范围：笔记列表和查询接口/);
  assert.deepEqual(allowed, [false, true]);
  assert.equal(await chat.step("assistant"), false);
  assert.match(await chat.ask("确认方案 #2", true), /引用的确认不算数/);
  assert.equal(await chat.step("assistant"), false);
  chat.reopen();
  const receipt = await chat.ask("确认方案 #2");
  assert.match(receipt, /已接下助手任务 #4/);
  assert.match(await chat.ask("确认方案 #2"), /已确认，对应助手任务 #4/);
  assert.deepEqual(runs, []);
  assert.match(await chat.ask("我让你加的筛选排到哪里了？"), /已排队/);
  assert.equal(await chat.step("assistant"), true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].mode, "development");
  assert.ok(runs[0].text.includes(request));
  assert.ok(runs[0].text.includes(examplePlan.impact));
  assert.doesNotMatch(runs[0].text, /已经上线/);
  const [delivered] = await chat.deliver();
  assert.ok(delivered.endsWith(completion));
  assert.equal(await chat.ask("那个开发任务现在怎么样了？"), delivered);
  assert.doesNotMatch(delivered, /已经上线/);
  assert.equal(await chat.step("assistant"), false);
});

test("a request beyond current capabilities carries its context into a plan without automatically developing", async t => {
  const goal = "当合成标的接近昨收时提醒我";
  const gap = "现有条件单只支持固定价格。";
  const plans = [];
  const chat = conversation(t, {
    respond({ message }) {
      if (message === goal) return reply("capability_gap", gap);
      return reply("clarify", "目标价是多少元？");
    },
    proposeDevelopment(input) { plans.push(input); return examplePlan; },
    runAssistant() { return "草案已生成。"; },
  });
  assert.match(await chat.ask(goal), /只支持固定价格。\n这次没有执行该请求/);
  assert.deepEqual(plans, []);
  assert.equal(await chat.step("assistant"), false);
  assert.match(await chat.ask("那就把这个功能补上"), /开发方案 #2/);
  assert.deepEqual(plans[0].context.map(turn => turn.text), [goal, gap + "\n这次没有执行该请求。"]);
  assert.equal(await chat.step("assistant"), false);
  assert.match(await chat.ask("按这个方案做"), /已接下助手任务 #3/);
  assert.equal(await chat.step("assistant"), true);
  await chat.deliver();
  assert.equal(await chat.ask("涨到目标价时提醒我"), "目标价是多少元？");
});

test("a request to develop does not create a pending plan when a combination of existing tools can satisfy it", async t => {
  const chat = conversation(t, {
    respond: () => reply("development"),
    proposeDevelopment() { return { existing: "先读目标列表，再查询指定目标的当前阶段。" }; },
  });
  const result = await chat.ask("帮我补一个查询目标阶段的功能");
  assert.match(result, /现有功能可以完成.*\n先读目标列表/);
  assert.doesNotMatch(result, /确认方案/);
  assert.match(await chat.ask("确认方案 #1"), /没有找到待确认的开发方案/);
  assert.equal(await chat.step("assistant"), false);
});

test("a development job keeps running past 8 minutes, yields after 30, pauses on a stall and resumes once by the original ticket", async t => {
  let now = Date.UTC(2026, 11, 7);
  let tick;
  const attempts = [];
  const chat = conversation(t, {
    respond: () => reply("development"),
    proposeDevelopment: () => examplePlan,
    developmentClock: { now: () => now, watch: callback => { tick = callback; return () => { tick = undefined; }; } },
    runAssistant(_action, options) {
      const completion = Promise.withResolvers();
      attempts.push({ ...options, completion });
      options.signal.addEventListener("abort", () => completion.reject(options.signal.reason), { once: true });
      return completion.promise;
    },
  });
  const minutes = count => { now += count * 60_000; tick(); };
  await chat.ask("开发：给合成列表加筛选");
  assert.match(await chat.ask("确认方案 #1"), /助手任务 #2/);
  const first = chat.step("assistant");
  assert.equal(attempts[0].timeoutMs, 30 * 60_000);
  minutes(9);
  assert.equal(attempts[0].signal.aborted, false);
  assert.match(await chat.ask("查助手任务 2", false, "control"), /5 分钟没有新的可见进展/);
  attempts[0].onProgress("已保存第一批");
  minutes(9);
  attempts[0].onProgress("已保存第二批");
  minutes(7);
  attempts[0].onProgress("已保存第三批");
  minutes(5);
  await first;
  assert.match(await chat.ask("查助手任务 2", false, "control"), /已排队[\s\S]*本轮时间额度用完/);
  chat.reopen();
  const second = chat.step("assistant");
  assert.equal(attempts[1].ticket, 2);
  assert.equal(attempts[1].checkpointPath, attempts[0].checkpointPath);
  minutes(12);
  await second;
  assert.match((await chat.deliver())[0], /连续 12 分钟.*疑似卡住/);
  assert.match(await chat.ask("继续开发任务 #2", false, "control"), /任务 #2 重新排队/);
  assert.match(await chat.ask("继续开发任务 #2", false, "control"), /任务 #2 已排队/);
  const third = chat.step("assistant");
  assert.equal(attempts[2].ticket, 2);
  assert.equal(attempts[2].checkpointPath, attempts[0].checkpointPath);
  attempts[2].completion.resolve("续办完成。");
  await third;
  assert.match((await chat.deliver())[0], /任务 #2\n续办完成/);
  assert.equal(await chat.step("assistant"), false);
});

test("continuous progress reaches the 60 minute budget and cannot start another round without an owner reply", async t => {
  let now = Date.UTC(2026, 11, 7);
  let tick;
  let worker;
  const chat = conversation(t, {
    proposeDevelopment: () => examplePlan,
    developmentClock: { now: () => now, watch: callback => { tick = callback; return () => { tick = undefined; }; } },
    runAssistant(_action, options) {
      worker = options;
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    },
  });
  await chat.ask("开发：给合成列表加筛选");
  await chat.ask("确认方案 #1");
  for (let round = 0; round < 2; round++) {
    const pending = chat.step("assistant");
    for (let step = 1; step <= 6; step++) {
      now += 5 * 60_000;
      if (step < 6) worker.onProgress("阶段 " + step);
      tick();
    }
    await pending;
  }
  assert.match((await chat.deliver())[0], /任务 #2 已暂停[\s\S]*60 分钟运行额度/);
  assert.equal(await chat.step("assistant"), false);
  assert.match(await chat.ask("查助手任务 #2", false, "control"), /继续开发任务 #2/);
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
        assert.deepEqual(assistantTickets, [3]);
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
    proposeDevelopment() { return examplePlan; },
    runAssistant() { return "已经受理的开发任务正常完成。"; },
  });
  chat.receive("https://v.douyin.com/synthetic/");
  chat.receive("开发：写一份受理后才关闭的合成方案");
  assert.equal(await chat.step("conversation"), true);
  assert.equal((await chat.deliver()).length, 2);
  assert.match(await chat.ask("确认方案 #2"), /已接下助手任务 #3/);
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
  assert.match(await chat.ask("查助手任务 3", false, "control"), /助手任务进度已关闭/);
  assert.doesNotMatch(await chat.ask("查结果 3", false, "control"), /已经受理|助手任务 #3/);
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
  assert.match(await chat.ask("查结果 3", false, "control"), /已经受理的开发任务正常完成/);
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
    proposeDevelopment({ context }) {
      assert.deepEqual(context, []);
      return examplePlan;
    },
    runAssistant({ text }) { jobs.push(text); return "合成开发结果。"; },
  });
  await chat.ask(previous);
  await chat.setCapabilities({ conversationHistory: false });
  await chat.ask(duringOff);
  assert.match(await chat.ask(request), /开发方案 #3/);
  assert.match(await chat.ask("确认方案 #3"), /已接下助手任务/);
  assert.equal(await chat.step("assistant"), true);
  await chat.deliver();
  assert.equal(jobs.length, 1);
  assert.ok(jobs[0].includes(request));
  assert.doesNotMatch(jobs[0], /纸鹤|只在观测会话里保留/);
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

test("不支持的独立仓库不发确认指令，金融仓库范围随已送达的方案交接", async t => {
  const actions = [];
  const chat = conversation(t, {
    proposeDevelopment: ({ request }) => ({ ...examplePlan, repository: request.includes("金融") ? "finance" : "unsupported" }),
    runAssistant: action => { actions.push(action); return "已按合成范围生成草案。"; },
  });
  assert.match(await chat.ask("开发：调整另一独立仓库"), /无法读取所需的独立仓库/);
  assert.match(await chat.ask("确认方案 #1"), /没有找到待确认/);
  const plan = await chat.ask("开发：调整金融插件");
  if (!existsSync(new URL("../plugins/finance/.git", import.meta.url))) {
    assert.match(plan,/无法读取工作台或金融插件/);
    assert.match(await chat.ask("确认方案 #3"),/没有找到待确认/);
    return;
  }
  assert.match(plan,/源码范围：工作台主体和金融插件/);
  assert.equal(await chat.step("assistant"),false);
  chat.reopen();
  await chat.ask("确认方案 #3");
  assert.equal(await chat.step("assistant"),true);
  assert.equal(actions[0].finance,true);
});
