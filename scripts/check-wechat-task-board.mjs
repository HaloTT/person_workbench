// node scripts/check-wechat-task-board.mjs [checkout]
// Requires local Chromium and playwright-core. Only the synthetic notification reaches the fake transport.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(process.argv[2] || fileURLToPath(new URL("../", import.meta.url)));
const load = file => import(pathToFileURL(join(root, "src", file)));
const { launchLocalChromium } = await load("submissions/local-chromium.mjs");
const { openStore } = await load("submissions/store.mjs");
const { createWorkbench } = await load("submissions/workbench.mjs");
const { createReceiver } = await load("entries/wechat/receiver.mjs");
const { createWebServer } = await load("entries/web-server.mjs");
const { createWechatConversationViewer } = await load("entries/wechat/activity.mjs");
const { pluginNoticeKey, wechatReceiverDatabasePath } = await load("entries/wechat/outbox.mjs");

const account = { bot: "sample-bot", owner: "sample-owner", token: "sample-token", origin: "https://ilinkai.weixin.qq.com" };
const plugin = "sample-brief";
const notice = { id: "edition:sample", text: "合成通知正文" };
const noticeId = pluginNoticeKey(plugin, notice.id);
const description = "目标：合成显示测试\n做法：只检查文字\n影响：临时页面\n验证：双端一致";
const activityTime = Date.parse("2026-10-10T09:00:00+08:00");

// Seed already-existing states. Never accept inbound commands or run the assistant queue.
function seed(db) {
  function plan(ticket) {
    const body = "开发方案 #" + ticket + "\n" + description + "\n回复「确认方案 #" + ticket + "」以开始。";
    db.prepare("INSERT INTO inbox(ticket,message_key,kind,state,result) VALUES(?,?,'development-plan','done',?)")
      .run(ticket, JSON.stringify(["sample-" + ticket, 0]), body);
    db.prepare("INSERT INTO development_plans(ticket,task_text) VALUES(?,?)").run(ticket, "合成方案");
    db.prepare("INSERT INTO outbox(id,body,state,queued_at) VALUES(?,?,'sent',?)")
      .run("reply:" + ticket, body, baseTime + ticket);
  }
  const baseTime = Date.now() - 60_000;
  db.exec("INSERT INTO meta VALUES('context','sample-context'),('context_ticket','42')");
  plan(17);
  db.exec('INSERT INTO inbox(ticket,message_key,kind,state) VALUES ' +
    "(42,'[\"paused\"]','assistant','assistant_paused'),(7,'[\"old\"]','conversation','done');" +
    "INSERT INTO conversation_turns VALUES(7,'旧会话','没有记录时间')");
  db.prepare("INSERT INTO development_runs(ticket,progressed,stage,reason) VALUES(42,?,?,?)")
    .run(baseTime + 42, "已保留进度", "合成暂停");
  const timed = db.prepare("INSERT INTO conversation_activity(ticket,type,label,detail,time,notify) VALUES(?,?,?,?,?,1)");
  timed.run(17, "incoming", "合成方案", "合成私聊正文", activityTime);
  timed.run(17, "delivery", "微信已确认发送", "合成送达", activityTime + 1);
  timed.run(42, "incoming", "昨日活动", "昨日", activityTime - 86_400_000);
  return plan;
}

async function fixture(t) {
  const dataDirectory = mkdtempSync(join(tmpdir(), "workbench-wechat-board-"));
  let browser, db, workbench, server, store;
  t.after(() => browser?.close());
  t.after(() => server?.listening && new Promise(resolve => server.close(resolve)));
  t.after(() => workbench ? workbench.close() : store?.close());
  t.after(() => db?.close());
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));

  const dir = join(dataDirectory, "wechat");
  mkdirSync(dir);
  writeFileSync(join(dir, "account.json"), JSON.stringify(account));
  db = new DatabaseSync(wechatReceiverDatabasePath(dir, account));
  store = openStore(":memory:");
  const attempts = [], errors = [], retries = [];
  function blocked() {
    errors.push("Unexpected model, network or execution request");
    throw new Error(errors.at(-1));
  }
  workbench = createWorkbench({ store, dataDirectory, enableDiscovery: true, discoverySearch: blocked,
    resolveSource: blocked, transcribe: blocked, summarize: blocked });
  const receiver = createReceiver({ db, account, dataDirectory, workbench, generate: blocked, searchWeb: blocked,
    proposeDevelopment: blocked, runAssistant: blocked, transport: {
      async send(text, context, id) {
        attempts.push({ text, id });
        if (attempts.length === 1) throw Object.assign(new Error("Synthetic rejection"), { apiCode: -2 });
      }
    } });
  const plan = seed(db);
  assert.equal(receiver.notify(plugin, notice).status, "queued");
  assert.equal(receiver.notify(plugin, notice).status, "duplicate");
  await receiver.deliverOne();

  const viewer = createWechatConversationViewer(dataDirectory);
  server = createWebServer({ workbench, dataDirectory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  async function read(path) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    return response.json();
  }

  async function pending(count) {
    const snapshot = await viewer.tasks();
    assert.ok(snapshot.available);
    assert.deepEqual(await read("/api/wechat/tasks"), snapshot);
    const rows = [];
    const pages = Math.max(1, Math.ceil(count / 25));
    for (let page = 1; page <= pages; page++) {
      const board = await read("/api/task-board?filter=pending&page=" + page);
      assert.equal(board.wechatError, false);
      assert.equal(board.stats.total, 0);
      assert.equal(board.pendingCount, count);
      assert.equal(board.total, count);
      assert.equal(board.page, page);
      assert.equal(board.pages, pages);
      if (page === 1) assert.deepEqual(board.pending, board.history.slice(0, 3));
      assert.doesNotMatch(JSON.stringify(board), /sample-token|sample-owner|sample-context|合成通知正文|合成私聊正文/u);
      rows.push(...board.history);
    }
    assert.equal(rows.length, count);
    const keys = rows.map(({ wechat, discovery }) => wechat ? wechat.kind + ":" + wechat.id : "search:" + discovery.id);
    assert.equal(new Set(keys).size, count);
    assert.deepEqual(rows.filter(row => row.wechat).map(row => row.wechat), snapshot.items);
    return rows;
  }

  browser = await launchLocalChromium();
  async function device(width) {
    const phone = width === 360;
    const page = await browser.newPage({ viewport: { width, height: phone ? 760 : 862 },
      hasTouch: phone, isMobile: phone, serviceWorkers: "block", locale: "zh-CN" });
    page.setDefaultTimeout(12_000);
    page.on("pageerror", error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(activityTime + 1000));
    await page.addInitScript(() => {
      window.copied = [];
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => window.copied.push(text) } });
    });
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === origin) {
        if (req.method() === "GET") return route.continue();
        if (req.method() === "POST" && url.pathname === "/api/wechat/conversation/seen") return route.continue();
        if (req.method() === "POST" && url.pathname === "/api/wechat/notifications/retry") {
          retries.push(req.postDataJSON());
          if (retries.at(-1).id === noticeId) return route.continue();
        }
      }
      errors.push(req.method() + " " + url.pathname);
      return route.abort();
    });
    await page.goto(origin + "/#history");
    return page;
  }
  return { db, store, plan, receiver, viewer, errors, attempts, retries, read, pending, device };
}

async function press(page, control) {
  await control.scrollIntoViewIfNeeded();
  if (page.viewportSize().width === 360) await control.tap();
  else await control.press("Enter");
}

async function fits(page) {
  assert.ok(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= innerWidth));
}

async function refresh(page) {
  const response = page.waitForResponse(res => res.url().includes("/api/task-board?"));
  await press(page, page.locator("#refresh"));
  assert.equal((await response).status(), 200);
}

function waitForCounts(page, total, timeout = 12_000) {
  return page.waitForFunction(n => document.querySelector("#pending-count").textContent === String(n)
    && document.querySelectorAll("#pending-tasks li.task-inbox").length === Math.min(3, n)
    && document.querySelectorAll("#tasks li.task-inbox").length === Math.min(25, n), total, { timeout });
}

async function closePanel(page) {
  await press(page, page.locator("#wechat-close"));
  await page.locator("#wechat-panel").waitFor({ state: "hidden" });
}

async function openTask(page, item, area = "pending-tasks") {
  const button = page.locator("#" + area).getByRole("button", { name: "查看详情 · " + item.title, exact: true });
  await press(page, button);
  const key = item.kind + ":" + item.id;
  await page.waitForFunction(id => document.activeElement?.dataset?.key === id, key);
  assert.equal(await page.locator("[data-wechat-section=tasks]").getAttribute("aria-pressed"), "true");
  assert.ok(await page.locator("#wechat-compose").isHidden());
  const article = page.locator("#wechat-operations-items article")
    .filter({ has: page.getByRole("heading", { name: item.title, exact: true }) });
  assert.equal(await article.getAttribute("data-key"), key);
  assert.equal(await article.locator(".wechat-operation-detail").textContent(), item.detail);
  assert.ok(await article.evaluate(node => {
    const box = node.getBoundingClientRect();
    const view = document.querySelector("#wechat-operations").getBoundingClientRect();
    const panel = document.querySelector("#wechat-panel").getBoundingClientRect();
    return Math.min(view.bottom, box.bottom, innerHeight) > Math.max(view.top, box.top, 0)
      && panel.left >= -1 && panel.right <= innerWidth + 1;
  }), key + " should be visible in the panel");
  await fits(page);
  return article;
}

async function checkCommands(page, item, area) {
  const article = await openTask(page, item, area);
  const buttons = article.locator("button");
  assert.deepEqual(await buttons.allTextContents(), item.commands.map(c => "复制「" + c + "」"));
  if (item.commands.length) assert.match(await article.textContent(), /已绑定的本人微信私聊/u);
  for (const [index, command] of item.commands.entries()) {
    await press(page, buttons.nth(index));
    await page.waitForFunction(text => window.copied.at(-1) === text, command);
  }
  await closePanel(page);
}

async function checkHome(page, items) {
  const [delivery, task, proposal] = items;
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await waitForCounts(page, 3);
    await fits(page);
    await page.waitForFunction(() => document.querySelectorAll("#today-activity time").length === 2);
    const activity = page.locator("#today-activity");
    assert.deepEqual(await activity.locator("strong").allTextContents(), ["通过微信发出回复", "收到微信消息"]);
    assert.deepEqual(await activity.locator("time").evaluateAll(rows => rows.map(n => Date.parse(n.dateTime))),
      [activityTime + 1, activityTime]);
    assert.doesNotMatch(await activity.textContent(), /正文|昨日|旧会话/u);
  }
  await press(page, page.getByRole("link", { name: "从最近任务查看全部待处理任务" }));
  await page.waitForSelector("#task-filters [data-filter=pending][aria-pressed=true]");
  for (const area of ["pending-tasks", "tasks"]) {
    assert.deepEqual(await page.locator("#" + area + " li.task-inbox h3").allTextContents(), items.map(row => row.title));
  }
  await checkCommands(page, proposal);
  await checkCommands(page, task, "tasks");
  const article = await openTask(page, delivery);
  assert.deepEqual(await article.locator("button").allTextContents(), ["重试发送"]);
  await closePanel(page);
  assert.deepEqual(await page.evaluate(() => window.copied), [...proposal.commands, ...task.commands]);
}

async function checkMixedHistory(page, rows) {
  await refresh(page);
  await page.waitForFunction(() => document.querySelector("#pending-count").textContent === "52");
  const newest = rows[0].discovery;
  await press(page, page.locator("#pending-tasks").getByRole("button", { name: "去回答 · " + newest.query, exact: true }));
  await page.waitForFunction(id => document.activeElement?.dataset?.discoveryDraft === String(id), newest.id);
  await fits(page);
  assert.equal(await page.locator("#tasks [data-discovery-row]").count(), 25);
  for (const number of [2, 3]) {
    await press(page, page.locator("#history-next"));
    await page.waitForFunction(n => document.querySelector("#history-page").textContent.includes(n + " / 3"), number);
  }
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#history-page").textContent.includes("3 / 3"));
  assert.equal(await page.locator("#task-filters [data-filter=pending]").getAttribute("aria-pressed"), "true");
  assert.deepEqual(await page.locator("#tasks li.task-inbox h3").allTextContents(), rows.slice(-2).map(row => row.wechat.title));
  await checkCommands(page, rows.at(-1).wechat, "tasks");
  assert.deepEqual(await page.evaluate(() => window.copied), ["确认方案 #100", "取消方案 #100"]);
}

test("two devices share WeChat tasks, original identifiers and a three-page pending queue", { timeout: 180_000 }, async t => {
  const { db, store, plan, receiver, viewer, errors, attempts, retries, read, pending, device } = await fixture(t);
  const items = (await pending(3)).map(row => row.wechat);
  const [delivery, task, proposal] = items;
  assert.deepEqual(items.map(item => [item.kind, item.id, item.action]), [
    ["delivery", noticeId, "重试发送"], ["paused", "42", "继续开发任务 #42"], ["plan", "17", "确认方案 #17"]
  ]);
  assert.deepEqual(task.commands, ["继续开发任务 #42"]);
  assert.deepEqual(proposal.commands, ["确认方案 #17", "取消方案 #17"]);
  assert.equal(proposal.detail, description);
  for (const filter of ["running", "complete"]) {
    assert.deepEqual((await read("/api/task-board?filter=" + filter)).history, []);
  }
  const desktop = await device(1280);
  const mobile = await device(360);
  const pages = [desktop, mobile];
  for (const page of pages) await checkHome(page, items);
  assert.equal(db.prepare("SELECT state FROM inbox WHERE ticket=42").get().state, "assistant_paused");
  assert.equal(db.prepare("SELECT assistant_ticket FROM development_plans WHERE ticket=17").get().assistant_ticket, null);

  const article = await openTask(mobile, delivery);
  await press(mobile, article.getByRole("button", { name: "重试发送" }));
  await waitForCounts(mobile, 2);
  assert.deepEqual(retries, [{ id: noticeId, version: delivery.version }]);
  assert.equal((await viewer.notifications()).items[0].status, "queued");
  await receiver.deliverOne();
  assert.equal((await viewer.notifications()).items[0].status, "sent");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  await closePanel(mobile);
  // The idle dashboard polls every 16 seconds. Do not manually reload this device.
  await waitForCounts(desktop, 2, 25_000);
  await pending(2);

  db.exec("UPDATE outbox SET state='pending' WHERE id='reply:17'; UPDATE development_runs SET blocked=1 WHERE ticket=42");
  const [blockedTask, waiting] = (await pending(2)).map(row => row.wechat);
  assert.deepEqual(blockedTask.commands, []);
  assert.deepEqual(waiting.commands, ["取消方案 #17"]);
  for (const page of pages) {
    await refresh(page);
    await page.waitForFunction(() => document.querySelector("#pending-tasks").textContent.includes("等待微信确认"));
    await checkCommands(page, waiting, "tasks");
    await checkCommands(page, blockedTask);
  }

  // Simulate resolution on another device without sending any development command.
  db.exec("UPDATE development_plans SET cancelled=1 WHERE ticket=17; UPDATE inbox SET state='done' WHERE ticket=42");
  await pending(0);
  for (const page of pages) {
    await refresh(page);
    await waitForCounts(page, 0);
    assert.match(await page.locator("#pending-notice").textContent(), /没有待处理/u);
  }
  for (let i = 100; i < 127; i++) plan(i);
  const plans = await pending(27);
  for (let i = 1; i <= 25; i++) {
    const { id } = store.discovery.create("合成澄清 " + i);
    store.discovery.finish(id, store.discovery.claim(id), "clarification", { question: "合成问题 " + i });
  }
  const mixed = await pending(52);
  assert.deepEqual(mixed.slice(25), plans);
  for (const page of pages) await checkMixedHistory(page, mixed);

  assert.equal(db.prepare("SELECT count(*) AS n FROM development_plans WHERE assistant_ticket IS NOT NULL").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM inbox WHERE kind='assistant' AND state<>'done'").get().n, 0);
  assert.equal(retries.length, 1);
  assert.deepEqual(errors, []);
});
