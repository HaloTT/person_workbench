import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { createPersonalizationContext } from "../src/knowledge/personalization.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { saveWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";

function fixture(t) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "workbench-private-wiki-test-"));
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  t.after(() => { store.close(); rmSync(dataDirectory, { recursive: true, force: true }); });
  function archive(title, index, noteFields = {}) {
    const id = String(index).repeat(64);
    const key = "upload:" + id;
    const task = store.registerSource(key, { id, platform: "upload", title, mediaUrl: "https://example.test/v?signed=TEMP" });
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), [{ start: index + 0.25, end: index + 3, text: `第 ${index} 段原话。` }]);
    store.saveNote(task.id, { source: task.source, title, summary: "合成记录", highlights: [{ start: index, end: index + 4, title, summary: "观点" }], ...noteFields });
    const folder = join(dataDirectory, "notes", task.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "index.html"), "<title>合成笔记</title>");
    return task.id;
  }
  return { dataDirectory, store, archive, wiki: createKnowledgeWiki({ dataDirectory, store }) };
}

test("two archived sources support one topic; exact evidence, retries, revisions and search", (t) => {
  const { wiki, archive, dataDirectory } = fixture(t);
  const a = archive("甲方演示", 1);
  const b = archive("乙方演示", 2);
  // One transcript row and one archived highlight; neither range can be borrowed from the other source.
  const refA = { task_id: a, start: 1.25, end: 4 };
  const refB = { task_id: b, start: 2, end: 6 };
  const topic = { name: "光线与演示", points: [{ text: "两段示例都提到自然光 [原文]。", refs: [refA, refA, refB] }] };
  assert.deepEqual(wiki.source(a).transcript, [{ start: 1.25, end: 4, text: "第 1 段原话。" }]);
  assert.doesNotMatch(JSON.stringify(wiki.source(a)), /signed=|mediaUrl/);
  const first = wiki.save(topic);
  assert.equal(first.points[0].refs.length, 2);
  assert.equal(wiki.save(topic).changed, false);
  assert.deepEqual(wiki.read(topic.name).points[0], first.points[0]);
  assert.match(readFileSync(join(dataDirectory, "wiki", topic.name + ".md"), "utf8"), /甲方演示 · 1.25–4 秒/);
  assert.deepEqual(wiki.list("自然光 原文").map((p) => p.name), [topic.name]);
  assert.deepEqual(wiki.list("未出现"), []);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "交换了任务", refs: [{ ...refA, task_id: b }] }] }), /可核对的区间/);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "伪造任务", refs: [{ ...refA, task_id: "9fa51643-b020-47ea-b8a9-0e55fc2e9f51" }] }] }), /找不到已归档/);
  assert.throws(() => wiki.save({ ...topic, points: [{ text: "无依据", refs: [] }] }), /至少需要一条/);
  assert.throws(() => wiki.save({ ...topic, name: "../越界" }), /文件名/);
  const questions = [{ question: "未确认的细节？", answer: "待核对\n下一段", refs: [] }];
  assert.throws(() => wiki.save({ ...topic, questions }), /base_revision/);
  const next = wiki.save({ ...topic, questions, base_revision: first.revision });
  assert.notEqual(next.revision, first.revision);
  assert.deepEqual(wiki.read(topic.name).questions, questions);
  assert.throws(() => wiki.save({ ...topic, base_revision: first.revision }), /base_revision/);
  assert.equal(wiki.check().ok, true);
  assert.equal(wiki.check().warnings.length, 1);
});

test("CLI finds Q&A, reports broken links and spots modified timestamps", (t) => {
  const { archive, dataDirectory } = fixture(t);
  const taskId = archive("样例", 1);
  const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  function run(args, input) {
    return spawnSync(process.execPath, [entry, ...args], {
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, encoding: "utf8", input: input && JSON.stringify(input)
    });
  }
  const ref = { task_id: taskId, start: 1.25, end: 4 };
  const topic = { name: "照明", kind: "topic", points: [{ text: "顶光", refs: [ref] }], related: ["采光(一)"] };
  const qa = { name: "采光(一)", kind: "qa", questions: [{ question: "怎么做？", answer: "当前材料不足。", refs: [] }] };
  assert.equal(JSON.parse(run(["source", taskId]).stdout).task_id, taskId);
  assert.deepEqual(JSON.parse(run(["sources", "样"]).stdout).map((source) => source.task_id), [taskId]);
  assert.deepEqual(JSON.parse(run(["sources", "没有匹配"]).stdout), []);
  assert.equal(run(["save"], topic).status, 0);
  let check = run(["check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /不存在的页面/);
  assert.equal(run(["save"], qa).status, 0);
  assert.deepEqual(JSON.parse(run(["check"]).stdout), { ok: true, errors: [], warnings: [] });
  assert.deepEqual(JSON.parse(run(["list", "材料不足"]).stdout).map((p) => p.name), [qa.name]);
  assert.equal(JSON.parse(run(["read", qa.name]).stdout).questions[0].question, "怎么做？");
  const path = join(dataDirectory, "wiki", topic.name + ".md");
  writeFileSync(path, readFileSync(path, "utf8").replace("1.25–4 秒", "1.25–3 秒"));
  check = run(["check"]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /没有可核对的区间/);
});

test("the knowledge CLI can retrieve answer evidence and its original timestamp without a Wiki page", (t) => {
  const { store, archive, dataDirectory } = fixture(t);
  const taskId = archive("示例原片", 1);
  const goal = store.goals.save({ title: "影像判断" });
  store.readingFeedback.saveQuestions(taskId, [{
    id: "q1", topic: "原话判断", prompt: "哪一项来自原片？", options: ["第 1 段原话。", "材料之外的猜测"],
    correct_choice: 0, explanation: "原片第一段给出这句。", goal_id: goal.id, goal_title: goal.title,
    evidence: { start: 1.25, end: 4, quote: "第 1 段原话。" }
  }]);
  store.readingFeedback.answer(taskId, "q1", 1);
  const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  function search(...args) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const [result] = search("evidence", "影像判断");
  assert.equal(result.goal_id, goal.id);
  assert.equal(result.task_id, taskId);
  assert.equal(result.topic, "原话判断");
  assert.equal(result.correct, false);
  assert.deepEqual(result.evidence, { start: 1.25, end: 4, quote: "第 1 段原话。" });
  assert.deepEqual(search("evidence", "没有匹配"), []);
  assert.deepEqual(search("list"), []);
});

test("a fresh CLI retrieves both originals, saved Q&A and the first answer with their timestamps", t => {
  const { dataDirectory, archive, wiki, store } = fixture(t);
  const first = archive("摄影 剪辑甲", 1);
  const second = archive("摄影 剪辑乙", 2);
  const refs = [{ task_id: first, start: 1, end: 5 }, { task_id: second, start: 2, end: 6 }];
  wiki.save({ name: "拍摄笔记", points: [{ text: "摄影剪辑要校准画面", refs }], questions: [
    { question: "剪辑时如何校准？", answer: "摄影时先录参照画面", refs },
    { question: "剪辑前该买摄影器材吗？", answer: "仍待核实", refs: [] }
  ] });
  const question = { id: "choice", topic: "摄影剪辑校准", prompt: "用什么校准？", options: ["猜测", "参照画面"],
    correct_choice: 1, explanation: "需有参照", evidence: { start: 1.25, end: 4, quote: "第 1 段原话。" } };
  store.readingFeedback.saveQuestions(first, [question]);
  store.readingFeedback.answer(first, "choice", 0);
  store.readingFeedback.answer(first, "choice", 1);
  store.readingFeedback.saveQuestions(second, [question]);

  const entry = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entry, "search", "剪辑", "摄影"], {
    env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  const { clips, points, questions, feedback } = JSON.parse(result.stdout);
  assert.deepEqual(clips.slice(0, 2).map(row => row.task_id).sort(), [first, second].sort());
  assert.ok(clips.some(row => row.task_id === first && row.start === 1.25 && row.end === 4));
  assert.deepEqual(points, [{ page: "拍摄笔记", text: "摄影剪辑要校准画面", refs }]);
  assert.deepEqual(questions.map(row => row.refs), [refs, []]);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].correct, false);
  assert.deepEqual(feedback[0].evidence, question.evidence);
  assert.doesNotMatch(result.stdout, /signed=|mediaUrl/);
  const search = createKnowledgeSearch({ wiki, store });
  assert.deepEqual(search("不存在的关联"), { clips: [], points: [], questions: [], feedback: [], observations: [] });
  assert.deepEqual(search("第 1 段").clips.map(row => row.task_id), [first]);
  assert.equal(search("剪辑", { limit: 1 }).clips.length, 1);
  assert.throws(() => search(" "), /关键词/);
  assert.throws(() => search("摄影", { limit: 1000 }), /条/);
});

test("explicit observations keep independent histories, verified references and original wording across CLI sessions", t => {
  const { store, archive, dataDirectory } = fixture(t);
  const goal = store.goals.save({ title: "合成照明目标" });
  const other = store.goals.save({ title: "合成声音目标" });
  const taskId = archive("照明演示", 1);
  const ref = { task_id: taskId, start: 1.25, end: 4 };
  const command = fileURLToPath(new URL("../scripts/workbench-knowledge.mjs", import.meta.url));
  function run(args, input) {
    const child = spawnSync(process.execPath, [command, ...args], { encoding: "utf8",
      env: { ...process.env, WORKBENCH_DATA_DIR: dataDirectory }, input: input && JSON.stringify(input) });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  assert.ok(run(["goals"]).some(row => row.id === goal.id));
  const self = { id: "s1", goal_id: goal.id, topic: "补光", kind: "self_report", text: "我觉得我会补光。" };
  const first = run(["observe"], self);
  assert.deepEqual(run(["observe"], self), first);
  const detail = { ...self, id: "s2", kind: "explanation", text: "这个角度会改变影子。\n我会先看阴影。",
    observed_at: "2026-11-30T14:30:00+08:00", refs: [ref] };
  const explanation = run(["observe"], detail);
  assert.equal(explanation.observed_at, "2026-11-30T06:30:00.000Z");
  assert.equal(explanation.text, detail.text);
  run(["observe"], { ...detail, id: "s3", kind: "application", text: "我已经按这个角度重拍。", observed_at: "2026-11-30T16:00:00+08:00" });
  run(["observe"], { ...self, id: "s4", goal_id: other.id });
  assert.deepEqual(run(["observations", "--goal", goal.id, "--topic", "补光"]).map(row => row.id),
    [first, explanation, { id: "s3", observed_at: "2026-11-30T08:00:00.000Z" }]
      .sort((a, b) => b.observed_at.localeCompare(a.observed_at)).map(row => row.id));
  const results = run(["search", "照明目标", "阴影"]);
  assert.deepEqual(results.observations, [explanation]);
  assert.deepEqual(results.observations[0].refs, [ref]);
  assert.deepEqual(results.feedback, []);
  assert.throws(() => store.mastery.record({ ...self, text: "覆盖旧记录" }), /已用于/);
  assert.throws(() => store.mastery.record({ ...self, id: "bad", refs: [{ ...ref, end: 4.5 }] }), /没有可核对/);
  assert.throws(() => store.mastery.record({ ...self, goal_id: "missing" }), /找不到关联目标/);
  assert.throws(() => store.mastery.record({ ...self, kind: "read" }), /请选择/);
  assert.throws(() => store.mastery.record({ ...self, observed_at: "2026-11-30" }), /时区/);
});

test("personalization can compare a referenced answer and excludes questions awaiting verification", t => {
  const { wiki, store, archive } = fixture(t);
  const id = archive("演示", 1);
  const ref = { task_id: id, start: 1.25, end: 4 };
  wiki.save({ name: "拍摄", questions: [
    { question: "如何校准？", answer: "摄影前录参照画面。", refs: [ref] },
    { question: "摄影需要买器材吗？", answer: "待核实的猜测", refs: [] }
  ] });
  store.goals.save({ title: "摄影校准" });
  const context = createPersonalizationContext({ goals: store.goals, wiki, store });
  const { evidence } = context({ taskId: "new", note: { title: "摄影校准" } });
  const previous = evidence.find(item => item.type === "wiki");
  assert.equal(previous.task_id, id);
  assert.equal(previous.start, ref.start);
  assert.equal(previous.end, ref.end);
  assert.match(previous.text, /摄影前录参照画面/);
  assert.doesNotMatch(JSON.stringify(evidence), /待核实的猜测/);
  assert.deepEqual(context({ taskId: id, note: { title: "摄影校准" } }).evidence, []);
});

test("a cleaned transcript search hit can be cited by an answer at its archived times", t => {
  const { wiki, store, archive } = fixture(t);
  const taskId = archive("片段", 3, { cleaned_transcript: [{ start: 3.5, end: 5.5, text: "光圈的例子" }] });
  const [hit] = createKnowledgeSearch({ wiki, store })("光圈").clips;
  const ref = { task_id: hit.task_id, start: hit.start, end: hit.end };
  assert.deepEqual(ref, { task_id: taskId, start: 3.5, end: 5.5 });
  const page = wiki.save({ name: "光圈", questions: [{ question: "原片举了什么例子？", answer: hit.text, refs: [ref] }] });
  assert.deepEqual(page.questions[0].refs, [ref]);
});

test("unreadable pages and stale citations leave other searchable evidence intact", t => {
  const { wiki, store, dataDirectory, archive } = fixture(t);
  const a = archive("光圈演示", 1);
  const b = archive("镜头", 2);
  const unrelated = archive("构图", 3);
  const refA = { task_id: a, start: 1, end: 5 };
  const refB = { task_id: b, start: 2, end: 6 };
  wiki.save({ name: "光圈", points: [
    { text: "光圈旧记录", refs: [refB] },
    { text: "光圈混合出处", refs: [refB, refA] }
  ], questions: [
    { question: "光圈旧说法？", answer: "历史答复", refs: [refB] },
    { question: "光圈有什么依据？", answer: "两处引用", refs: [refA, refB] }
  ] });
  wiki.save({ name: "构图", points: [{ text: "居中", refs: [{ task_id: unrelated, start: 3, end: 7 }] }] });
  store.readingFeedback.saveQuestions(a, [{ id: "q", topic: "光圈", prompt: "选哪项？", options: ["甲", "乙"],
    correct_choice: 0, explanation: "参照片段", evidence: { ...refA, quote: "光圈演示" } }]);
  store.readingFeedback.answer(a, "q", 0);
  const pagePath = name => join(dataDirectory, "wiki", name + ".md");
  writeFileSync(pagePath("光圈"), readFileSync(pagePath("光圈"), "utf8").replaceAll("2–6 秒", "2–7 秒"));
  writeFileSync(pagePath("损坏页"), "# 光圈\n无效的知识页标记");
  writeFileSync(pagePath("同步中"), readFileSync(pagePath("光圈"), "utf8"));
  const sourceReads = [];
  const search = createKnowledgeSearch({
    wiki: { ...wiki, names() {
      const names = wiki.names();
      rmSync(pagePath("同步中"), { force: true });
      return names;
    } },
    store: { ...store, findById(id) { sourceReads.push(id); return store.findById(id); } }
  });
  const result = search("光圈");
  assert.deepEqual(result.points.map(point => [point.text, point.refs]), [["光圈混合出处", [refA]]]);
  assert.deepEqual(result.questions.map(question => question.refs), [[], [refA]]);
  assert.equal(result.feedback[0].task_id, a);
  assert.ok(result.clips.some(clip => clip.task_id === a));
  assert.deepEqual(sourceReads.sort(), [a, b].sort());
  assert.deepEqual(search("光圈", { limit: 1 }).points[0].refs, [refA]);
});

test("an owner question saves only the cited answer, survives replay, and can be found in a new conversation", async t => {
  const { wiki, archive, dataDirectory } = fixture(t);
  const taskId = archive("采访录音", 2);
  const refs = [{ task_id: taskId, start: 2, end: 6 }, { task_id: taskId, start: 2.25, end: 5 },
    { task_id: archive("采访补充", 3), start: 3, end: 7 }];
  const point = "采访降噪时先录一段房间底噪。";
  wiki.save({ name: "采访录音", points: [{ text: point, refs }] });
  const previous = process.env.WORKBENCH_DATA_DIR;
  let workbench;
  try {
    process.env.WORKBENCH_DATA_DIR = dataDirectory;
    ({ workbench } = openLocalWorkbench());
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_DATA_DIR;
    else process.env.WORKBENCH_DATA_DIR = previous;
  }
  async function ask(id, question, action, query) {
    const db = new DatabaseSync(":memory:");
    try {
      const owner = "synthetic-owner";
      const sent = [];
      const receiver = createReceiver({ db, dataDirectory, workbench, account: { owner, bot: "synthetic-bot" },
        transport: { send: async body => sent.push(body) },
        generate: async (_prompt, schema) => {
          assert.ok(schema.properties.action.enum.includes(action));
          return { action, text: query, ticket: 0, facts: [], continue: false };
        } });
      receiver.accept({ msgs: [{ message_id: id, message_type: 1, from_user_id: owner, context_token: "synthetic",
        item_list: [{ type: 1, text_item: { text: question } }] }] });
      assert.equal(await receiver.processOne(undefined, "conversation"), true);
      while (await receiver.deliverOne()) {}
      assert.equal(sent.length, 1);
      return sent[0];
    } finally { db.close(); }
  }
  try {
    const question = "我存的资料说降噪有什么窍门？";
    await saveWechatCapabilities(dataDirectory, { wikiAutoSave: true });
    const body = await ask("message-one", question, "knowledge_answer", "降噪");
    assert.ok(body.includes(point));
    assert.match(body, /0:02–0:06/u);
    assert.match(body, /共 3 处，展示前两处/u);
    const [entry] = workbench.searchKnowledge("窍门").questions;
    assert.deepEqual(entry.refs, refs);
    assert.equal(entry.question, question);
    assert.equal(entry.answer, point);
    assert.deepEqual(wiki.read(entry.page).related, ["采访录音"]);
    assert.equal(await ask("message-one", question, "knowledge_answer", "降噪"), body);
    const retrieved = await ask("message-two", "我之前问过哪些窍门？", "knowledge", "窍门");
    assert.ok(retrieved.includes(question));
    assert.ok(retrieved.includes(point));
    // Only a historic question matches the query. Do not recursively create another answer from it.
    await ask("message-three", "资料中还说了哪些窍门？", "knowledge_answer", "窍门");
    await ask("message-four", "完全没有匹配的资料呢？", "knowledge_answer", "无匹配");
    await saveWechatCapabilities(dataDirectory, { wikiAutoSave: false });
    assert.ok((await ask("message-five", "私下问下怎么降噪？", "knowledge_answer", "降噪")).includes(point));
    assert.equal(wiki.names().length, 2);
  } finally { await workbench.close(); }
});

test("WeChat follow-ups, single Wiki save, undo and auto-save are independent", async t => {
  const { wiki, store, dataDirectory, archive } = fixture(t);
  const taskId = archive("测试收音", 2);
  const original = wiki.source(taskId);
  const refs = [{ task_id: taskId, start: 2, end: 6 }];
  wiki.save({ name: "收音", points: [{ text: "降噪先采集环境音。", refs }] });
  const workbench = { searchKnowledge: createKnowledgeSearch({ wiki, store }),
    rememberKnowledgeAnswer: wiki.rememberAnswer, forgetKnowledgeAnswer: wiki.forgetAnswer };
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const account = { bot: "example", owner: "owner" };
  const replies = [];
  const history = [];
  const open = () => createReceiver({ db, account, dataDirectory, workbench, transport: { send: text => replies.push(text) },
    generate: async prompt => {
      const input = JSON.parse(prompt.split("\n").at(-1));
      history.push(input.history);
      return { action: "knowledge_answer", text: "降噪", ticket: 0, facts: [], continue: false };
    } });
  let receiver = open();
  async function ask(id, text) {
    receiver.accept({ msgs: [{ message_id: id, message_type: 1, from_user_id: account.owner, context_token: "example",
      item_list: [{ type: 1, text_item: { text } }] }] });
    assert.equal(await receiver.processOne(undefined, "conversation"), true);
    await receiver.deliverOne();
    return replies.pop();
  }
  assert.match(await ask(1, "采访如何降噪？"), /保存问答 #1/);
  await ask(2, "那室内呢？");
  assert.ok(history[1].some(item => item.text.includes("采访如何降噪")));
  assert.deepEqual(wiki.names(), ["收音"]);
  receiver = open();
  assert.match(await ask(3, "保存问答 #1"), /已保存到 Wiki.*撤销保存 #1/);
  assert.match(await ask(4, "保存问答 #1"), /未重复写入/);
  assert.equal(workbench.searchKnowledge("采访如何降噪").questions.length, 1);
  assert.equal(wiki.names().length, 2);
  assert.match(await ask(5, "撤销保存 #1"), /已撤销/);
  assert.deepEqual(wiki.names(), ["收音"]);
  assert.deepEqual(wiki.source(taskId), original);
  assert.match(await ask(6, "撤销保存 #1"), /暂无可撤销/);

  await saveWechatCapabilities(dataDirectory, { conversationHistory: false, wikiAutoSave: true });
  assert.match(await ask(7, "第二次采访如何降噪？"), /已保存到 Wiki/);
  assert.equal(history.at(-1)?.length ?? 0, 0);
  const [saved] = workbench.searchKnowledge("第二次采访").questions;
  const page = wiki.read(saved.page);
  wiki.save({ ...page, base_revision: page.revision, questions: [{ ...page.questions[0], answer: "本人修改后的答复" }] });
  assert.match(await ask(8, "撤销保存 #7"), /未能撤销/);
  assert.equal(wiki.read(saved.page).questions[0].answer, "本人修改后的答复");
  for (let i = 10; i < 92; i++) receiver.accept({ msgs: [{ message_id: i, message_type: 1, from_user_id: account.owner,
    item_list: [{ type: 1, text_item: { text: "后续会话" } }] }] });
  assert.deepEqual(db.prepare("SELECT ticket,draft FROM answer_receipts").all().map(row => [row.ticket, row.draft]), [[7, null]]);
});
