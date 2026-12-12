// Run from this checkout: node scripts/check-goal-integration.mjs <integration checkout> [--browser]
// Use a disposable archive and an in-memory WeChat transport. Never start the live workbench.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [target, option] = process.argv.slice(2);
if (!target || target.startsWith("--") || (option && option !== "--browser")) {
  throw new Error("Usage: node scripts/check-goal-integration.mjs <integration checkout> [--browser]");
}
const load = file => import(pathToFileURL(resolve(target, "src", file)).href);
const dataDirectory = await mkdtemp(join(tmpdir(), "synthetic-goal-integration-"));
process.env.WORKBENCH_DATA_DIR = dataDirectory;
delete process.env.WORKBENCH_WIKI_SYNC_DIR;
const plan = {
  title: "合成访谈录音", outcome: "让访谈对白清楚。", context: "", experience: "", interests: "",
  stages: [
    { title: "试听基线", approach: "先试听一遍。", done_when: "找出一处干扰。" },
    { title: "对比降噪", approach: "在两个房间试录。", done_when: "复核两段录音。" }
  ]
};
const web = { topic: "静室复听", text: "静室手记：我调低了风扇转速。\n对白明显更清楚。", review: "换到大厅再试吗？" };
const wechat = { topic: "暗棚复听", text: "暗棚手记：我把话筒移近。\n呼吸声仍然很重。", review: "改成侧面收音呢？" };
const blocked = async () => { throw new Error("Unexpected generation or network operation"); };
const findings = new Set();
function check(condition, description) {
  if (!condition) findings.add(description);
}
let seed, workbench, server, base;
async function request(route, input, code = 200) {
  const response = await fetch(base + route, input ? {
    method: "POST", headers: { "Content-Type": "application/json", origin: base }, body: JSON.stringify(input)
  } : {});
  const data = await response.json();
  assert.equal(response.status, code, route + " " + JSON.stringify(data.error));
  return data;
}

async function message(createReceiver, key, text, query = null, action = "knowledge") {
  const db = new DatabaseSync(":memory:");
  try {
    const sent = [];
    let calls = 0;
    const receiver = createReceiver({ db, account: { owner: "synthetic-owner", bot: "synthetic-bot" },
      workbench, dataDirectory, transport: { send: async body => sent.push(body) },
      urlFor: id => "https://example.test/results/" + id + "/?ticket=synthetic",
      searchWeb: blocked, runAssistant: blocked, proposeDevelopment: blocked,
      generate: async (_prompt, schema) => {
        calls++;
        assert.ok(query && schema.properties.action.enum.includes(action));
        return { action, text: query, ticket: 0, facts: [], continue: false };
      } });
    const incoming = { message_id: key, message_type: 1, from_user_id: "synthetic-owner", context_token: "synthetic",
      item_list: [{ type: 1, text_item: { text } }] };
    receiver.accept({ msgs: [incoming, incoming] });
    assert.equal(await receiver.processOne(undefined, "conversation"), true);
    while (await receiver.deliverOne()) {}
    assert.equal(calls, query ? 1 : 0);
    assert.equal(sent.length, 1);
    return sent[0];
  } finally { db.close(); }
}

async function inspectBrowser(ref, time) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--disable-background-networking"] });
  const expected = `/notes/${ref.task_id}/#t=12.5,18.5`;
  try {
    for (const width of [1280, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 840 }, hasTouch: width === 360,
        isMobile: width === 360, reducedMotion: "reduce" });
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
      const layout = async route => check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        route + " overflows at " + width);
      const origin = async (locator, name) => {
        await locator.waitFor({ state: "visible" });
        const text = await locator.innerText();
        const links = await locator.locator("a").evaluateAll(nodes => nodes.map(a => a.pathname + a.hash));
        console.log(width, name, JSON.stringify({ text, links }));
        check(text.includes(time), name + " missing observation time " + time);
        check(text.includes("微信") && text.includes(plan.stages[1].title), name + " missing channel or stage");
        check(links.includes(expected), name + " missing exact clip link " + expected);
        await layout(name);
      };
      await page.goto(base + "/#library");
      const query = page.locator("#library-query");
      await query.fill("暗棚手记");
      await query.press("Enter");
      await origin(page.locator("#library-results .library-result").filter({ hasText: "暗棚手记" }), "library");
      await page.goto(base + "/#wiki/ask");
      const ask = page.getByLabel("向知识库提问");
      await ask.fill("暗棚手记");
      await ask.press("Enter");
      await page.getByText("查看匹配的知识、片段和历史记录", { exact: true }).click();
      await origin(page.locator("#wiki-content .wk-line").filter({ hasText: "暗棚手记" }).first(), "wiki answer");
      await page.goto(base + "/#wiki/map");
      const topic = page.locator("#wiki-content .wk-line").filter({ hasText: wechat.topic }).first();
      await topic.waitFor();
      const href = await topic.locator("a[href*='/notes/']").first().getAttribute("href");
      console.log(width, "wiki map", href);
      check(href.endsWith(expected), "wiki map lost clip range: " + href);
      await layout("wiki map");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
}

try {
  const { openStore } = await load("submissions/store.mjs");
  const { createGoalInterviewService } = await load("knowledge/goal-interviews.mjs");
  const { openLocalWorkbench } = await load("local-workbench.mjs");
  const { createWebServer } = await load("entries/web-server.mjs");
  const { createReceiver } = await load("entries/wechat/receiver.mjs");
  seed = openStore(join(dataDirectory, "workbench.sqlite"));
  const videoId = "a".repeat(64);
  const task = seed.registerSource("upload:" + videoId, { id: videoId, platform: "upload", title: "合成试听样例" });
  const line = { start: 12.5, end: 18.5, text: "先保持环境安静，录制房间底噪。" };
  const ref = { task_id: task.id, start: line.start, end: line.end };
  seed.markTranscriptReady(task.id, seed.claimTranscription(task.id), [line]);
  seed.saveNote(task.id, { source: task.source, title: "合成试听样例", highlights: [], summary: "合成资料",
    cleaned_transcript: [line], tags: ["合成标签"] });
  const goalInterviews = createGoalInterviewService({ goals: seed.goals,
    generateTurn: async ({ action }) => action === "start" ? { question: "想验证什么？" } : { proposal: plan } });
  async function start() {
    const opened = openLocalWorkbench({ wikiWorker: false, wikiGenerate: null, goalInterviews,
      autoSummarizeUploads: false, enableDiscovery: false, makeUploadRendition: null,
      resolveSource: blocked, transcribe: blocked, summarize: blocked, recommend: blocked });
    workbench = opened.workbench;
    assert.equal(opened.dataDirectory, dataDirectory);
    server = createWebServer({ workbench, dataDirectory });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  await start();
  const { goal } = await request("/api/goals", { title: plan.title }, 201);
  const path = "/api/goals/" + goal.id;
  const interview = (action, revision, text) => request(path + "/interview", { action, revision, text });
  await interview("start", 0);
  await interview("answer", 1, "我想验证两段录音。");
  const confirmed = await interview("confirm", 2);
  assert.deepEqual(confirmed.goal.plan.stages, plan.stages);
  const progress = input => request(path + "/progress", input);
  const initial = await progress();
  const selected = await progress({ action: "select", stage: 1, revision: initial.revision });
  const firstInsight = (await request("/api/wiki")).insights.goals.find(row => row.id === goal.id);
  console.log("Before first practice, current stage:", plan.stages[selected.stage].title, "suggestion:", firstInsight.suggestion);
  check(!firstInsight.suggestion?.includes(plan.stages[0].title), "wiki suggests the first stage instead of the selected second stage");
  const record = { action: "record", stage: 1, revision: selected.revision, ...web, request_id: "web-test-1", refs: [ref] };
  await request(path + "/progress", { ...record, refs: [{ ...ref, end: 17 }] }, 400);
  await progress(record);
  await progress(record);
  const command = `记录实践｜${plan.title}｜${wechat.topic}｜${wechat.text}\n待复核：${wechat.review}\n片段：/notes/${task.id}/#t=12.5,18.5`;
  const receipt = await message(createReceiver, "msg01", command);
  assert.match(receipt, /已记录/);
  assert.equal(await message(createReceiver, "msg01", command), receipt);
  const bare = "记录实践|" + plan.title + "|独立实践|没有附视频的本地试验。";
  assert.match(await message(createReceiver, "msg02", bare), /已记录/);
  console.log("PASS confirmed goal, web and WeChat records, invalid clip and duplicate callbacks");
  await new Promise(resolve => server.close(resolve));
  await workbench.close();
  await start();
  const after = await progress();
  assert.equal(after.stage, 1);
  assert.deepEqual(after.completed_at, [null, null]);
  assert.equal(after.recent.length, 3);
  assert.equal(after.pending.length, 2);
  const goalReply = await message(createReceiver, "current-status", "我的目标目前在哪个阶段？", "当前阶段", "goals");
  console.log("WeChat goal status", JSON.stringify(goalReply));
  check(goalReply.split("\n").some(line => line.includes(plan.stages[1].title) && !line.includes(plan.stages[0].title)),
    "WeChat goal status lists stages but does not distinguish the current stage");
  const library = input => request("/api/library/search", { goal: goal.id, ...input });
  assert.equal((await library({ kind: "observations" })).groups.observations.length, 3);
  assert.equal((await library({ kind: "observations", source: "upload", tag: "合成标签" })).groups.observations.length, 2);
  assert.equal((await library({ kind: "notes" })).groups.notes[0].task_id, task.id);
  const snapshot = await request("/api/wiki");
  const insights = snapshot.insights.goals.find(row => row.id === goal.id);
  assert.equal(insights.topics.filter(row => row.status === "application").length, 3);
  let observed;
  for (const [channel, item, query] of [["web", web, "静室手记"], ["wechat", wechat, "暗棚手记"]]) {
    const [row] = (await request(path + "/evidence?q=" + encodeURIComponent(query))).observations;
    assert.equal(row.text, item.text);
    assert.equal(row.practice.channel, channel);
    assert.equal(row.practice.stage_title, plan.stages[1].title);
    assert.equal(row.practice.review, item.review);
    assert.deepEqual(row.refs, [ref]);
    assert.ok(Number.isFinite(Date.parse(row.observed_at)));
    const { groups } = await library({ query: query + " 对比降噪" });
    const entry = groups.observations[0];
    assert.equal(entry.text, item.text);
    assert.equal(entry.observed_at, row.observed_at);
    assert.deepEqual(entry.refs, [{ ...ref, title: "合成试听样例" }]);
    const metadata = entry.practice ?? entry;
    check(metadata.channel === channel && metadata.stage_title === plan.stages[1].title,
      "library API drops practice.channel or practice.stage_title");
    assert.deepEqual(workbench.searchKnowledge(query + " 对比去噪").observations, [row]);
    const { result } = await request("/api/wiki", { action: "ask", query, save: true });
    assert.equal(result.mode, "insufficient");
    assert.equal(result.saved, undefined);
    assert.deepEqual(result.matches.observations, [row]);
    const chat = await message(createReceiver, "lookup-" + channel, "找回" + query, query);
    const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .format(new Date(row.observed_at));
    console.log("WeChat lookup", JSON.stringify(chat));
    assert.ok(chat.includes(time) && chat.includes(channel === "web" ? "网页" : "微信"));
    assert.ok(chat.includes(plan.stages[1].title) && chat.includes(item.text));
    assert.ok(chat.includes("/results/" + task.id + "/?ticket=synthetic#t=12.5,18.5"));
    if (channel === "wechat") observed = time;
  }
  console.log("PASS restart, goal evidence, library filters, wiki insights, aliases, source boundaries and WeChat lookup");
  if (option === "--browser") await inspectBrowser(ref, observed);
  const reviewed = await progress({ action: "review", revision: after.revision, item: after.pending[0].item });
  assert.equal(reviewed.pending.length, 1);
  assert.equal((await library({ kind: "observations" })).groups.observations.length, 3);
  assert.deepEqual(reviewed.completed_at, [null, null]);
  const done = await progress({ action: "complete", revision: after.revision, stage: 1 });
  assert.ok(done.completed_at[1] && !done.completed_at[0]);
  console.log("PASS explicit completion only");
  if (findings.size) {
    for (const finding of findings) console.error("REVIEW", finding);
    process.exitCode = 1;
  }
} finally {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await workbench?.close();
  seed?.close();
  await rm(dataDirectory, { recursive: true, force: true });
}
