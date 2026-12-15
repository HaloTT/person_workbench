// Set WORKBENCH_TEST_BROWSER=chrome or msedge to run with the optional playwright-core dependency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentAnswerError } from "../src/agent/answer.mjs";
import { openAgentChat } from "../src/agent/chat.mjs";
import { renderVideoNote } from "../src/video-notes/render.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

async function fixture(t, { generate } = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-ui-"));
  const goal = { id: randomUUID(), title: "学习剪辑", active: true };
  const transcript = [{ start: 15, end: 20, text: "保留自然停顿，表达情绪。" }];
  const note = { id: randomUUID(), title: "采访笔记", summary: "采访的剪辑方法。", source: { platform: "upload", id: "a".repeat(64) },
    highlights: [{ start: 15, end: 20, title: "停顿", summary: "保留停顿。" }], cleaned_transcript: transcript };
  const workbench = {
    listTasks: () => [], listGoals: () => [goal], videoStorage: () => ({ retention_days: 7 }),
    readArchivedNote: id => id === note.id ? { title: note.title, summary: note.summary } : null,
    getTranscript: id => id === note.id ? { transcript } : null,
    renderReadingPage: (id, options) => renderVideoNote(note, options)
  };
  const calls = [];
  const answer = async input => {
    calls.push(input);
    if (calls.length === 1) {
      input.onProgress("正在查找采访资料");
      await once(input.signal, "abort");
      input.signal.throwIfAborted();
    }
    if (calls.length === 2) throw new AgentAnswerError("资料读取失败，请重试。");
    if (input.text === "安排练习") return { text: "练习采访录音。" };
    return {
      text: "保留**自然停顿**。\n\n| 片段 | 起点 | 终点 | 备注 |\n| --- | --- | --- | --- |\n| 开场 | 15 | 20 | 表达情绪 |",
      sources: [{ title: "采访示例", start: 15, end: 20, href: "/notes/" + randomUUID() + "/#t=15" }]
    };
  };
  const agentChat = openAgentChat({ dataDirectory, workbench, answer: generate ? undefined : answer, generate });
  const pluginWorkspaces = [{ id: "demo", title: "示例插件", path: "/plugins/demo",
    pages: [{ id: "home", title: "插件主页", render: () => "<h1>插件主页</h1>" }] }];
  const server = createWebServer({ agentChat, dataDirectory, workbench, pluginWorkspaces });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await agentChat.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { url: "http://127.0.0.1:" + server.address().port, calls, goal, note };
}

async function drag(tab, launcher, mobile) {
  const box = await launcher.boundingBox();
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (mobile) {
    const session = await tab.context().newCDPSession(tab);
    const touch = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", start);
    await touch("touchMove", { x: 92, y: 225 });
    await touch("touchEnd");
    await session.detach();
  } else {
    await tab.mouse.move(start.x, start.y);
    await tab.mouse.down();
    await tab.mouse.move(92, 225, { steps: 6 });
    await tab.mouse.up();
  }
  assert.ok((await launcher.boundingBox()).x < 100);
  assert.equal(await launcher.getAttribute("aria-expanded"), "false");
}

async function checkLayout(tab, stage) {
  const problems = await tab.evaluate(() => {
    const errors = [];
    for (const node of document.querySelectorAll("html, body, #agent-page, #agent-panel, .agent-view, .ag-main, #ag-scroll, #ag-compose")) {
      if (node.scrollWidth > node.clientWidth + 1) errors.push([node.id || node.className, node.scrollWidth, node.clientWidth]);
    }
    for (const node of document.querySelectorAll("#ag-input, #ag-send, #ag-add, #ag-settings, #ag-history")) {
      const rect = node.getBoundingClientRect();
      if (!rect.width) continue;
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!node.contains(hit) || rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight) {
        errors.push([node.id, "obstructed", hit?.id || hit?.className]);
      }
    }
    return errors;
  });
  assert.deepEqual(problems, [], stage);
}

const channel = process.env.WORKBENCH_TEST_BROWSER;
for (const width of [1280, 360]) {
  test("ask about the current video, follow up and return to the cited transcript at " + width, { skip: !channel }, async t => {
    const { chromium } = await import("playwright-core");
    const requests = [];
    const { url, note } = await fixture(t, { generate(prompt) {
      const data = JSON.parse(prompt.split("\n").at(-1));
      requests.push(data);
      if (!data.steps.length) return { action: "note", query: "停顿", target: 1, sources: [], text: "" };
      return { action: "reply", query: "", target: 0, sources: [2], text: "自然停顿可以表达情绪。" };
    } });
    const browser = await chromium.launch({ channel, headless: true });
    t.after(() => browser.close());
    const mobile = width < 500;
    const tab = await browser.newPage({ viewport: { width, height: 820 }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
    tab.setDefaultTimeout(10000);
    const errors = [];
    tab.on("pageerror", error => errors.push(error.message));
    const click = node => mobile ? node.tap() : node.click();
    const button = name => click(tab.getByRole("button", { name, exact: true }));
    const panel = tab.locator("#agent-panel");
    const input = tab.locator("#ag-input");
    const page = url + "/notes/" + note.id + "/";
    await tab.goto(page);
    await click(tab.locator(".wb-mode-switch label", { hasText: mobile ? "深色" : "浅色" }));
    await click(tab.locator("#readingMode"));
    assert.ok(await tab.locator("#agent-launcher").isHidden());
    await click(tab.locator("#readingMode"));
    assert.ok(await tab.locator("#agent-launcher").isVisible());
    await tab.route("**/api/agent", route => route.fulfill({ status: 503, json: { error: "请稍后再试" } }), { times: 1 });
    await click(tab.getByRole("link", { name: "问 Agent" }));
    await panel.getByText("请稍后再试").waitFor();
    await button("重新连接");
    await panel.locator("#ag-add:enabled").waitFor();
    await panel.locator("#ag-context").getByText(note.title).waitFor();
    await checkLayout(tab, "video welcome");
    await click(panel.getByRole("button", { name: /概括视频要点/ }));
    assert.match(await input.inputValue(), /核心观点/);
    assert.equal(requests.length, 0);
    if (mobile) {
      await tab.setViewportSize({ width, height: 470 });
      await checkLayout(tab, "mobile keyboard");
      await tab.setViewportSize({ width, height: 820 });
    } else {
      await button("展开对话");
      await checkLayout(tab, "expanded video chat");
      await button("还原浮窗");
    }
    await input.fill("哪些停顿值得保留？");
    if (mobile) await button("发送");
    else await input.press("Enter");
    const source = panel.locator(".ag-source");
    await source.first().waitFor();
    assert.equal(requests[0].videoSource, 1);
    assert.equal(requests[0].sources[0].summary, note.summary);
    assert.equal(requests[1].sources[1].transcript, note.cleaned_transcript[0].text);
    await input.fill("为什么？");
    await click(source.first());
    await tab.locator("#transcript[open] [data-referenced]").waitFor();
    assert.equal(tab.url(), page + "#t=15");
    assert.ok(await panel.isHidden());
    await click(tab.locator("#agent-launcher"));
    assert.equal(await input.inputValue(), "为什么？");
    await button("发送");
    await source.nth(1).waitFor();
    assert.equal(requests[2].history[0].text, "哪些停顿值得保留？");
    assert.equal(requests[2].videoSource, 1);
    assert.equal(requests[2].sources[0].summary, note.summary);
    await checkLayout(tab, "video follow-up");
    await button("新建对话");
    await panel.locator("#ag-context").getByText(note.title).waitFor();
    await click(panel.locator(".ag-chip"));
    assert.ok(await panel.locator("#ag-video-prompts").isHidden());
    await button("收起对话");
    await click(tab.locator("#agent-launcher"));
    assert.equal(await panel.locator(".ag-chip").count(), 0);
    await button("历史对话");
    await click(panel.locator("#ag-list").getByText("哪些停顿值得保留？"));
    await source.nth(1).waitFor();
    await panel.locator("#ag-context").getByText(note.title).waitFor();
    await tab.reload();
    await click(tab.locator("#agent-launcher"));
    await button("历史对话");
    await click(panel.locator("#ag-list").getByText("哪些停顿值得保留？"));
    await source.nth(1).waitFor();
    await panel.locator("#ag-context").getByText(note.title).waitFor();
    assert.deepEqual(errors, []);
  });

  test("Agent launcher, recovery, stop, shared drafts and history at " + width, { skip: !channel }, async t => {
    const { chromium } = await import("playwright-core");
    const { url, calls, goal, note } = await fixture(t);
    const browser = await chromium.launch({ channel, headless: true });
    t.after(() => browser.close());
    const mobile = width < 500;
    const tab = await browser.newPage({ viewport: { width, height: 820 }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
    tab.setDefaultTimeout(15000);
    tab.setDefaultNavigationTimeout(30000);
    const errors = [];
    tab.on("pageerror", error => errors.push(error.message));
    const click = node => mobile ? node.tap() : node.click();
    const button = name => click(tab.getByRole("button", { name, exact: true }));
    const input = tab.getByLabel("向 Agent 提问");
    const messages = tab.locator("#ag-messages");
    const panel = tab.locator("#agent-panel");
    const ball = tab.locator("#agent-launcher");
    const wechat = tab.locator(".masthead #wechat-launcher");
    await tab.goto(url + "/#history");
    await tab.locator("#history").scrollIntoViewIfNeeded();
    const { y } = await wechat.boundingBox();
    assert.ok(y >= 0 && y < 50);
    await click(wechat);
    await tab.locator("#wechat-panel").waitFor();
    await button("关闭微信会话");
    await drag(tab, ball, mobile);
    await tab.route(/\/api\/agent(?:\?|$)/, route => route.fulfill({ status: 503, json: { error: "对话暂不可用" } }), { times: 1 });
    await click(ball);
    await panel.getByText("对话暂不可用").waitFor();
    await input.fill("查找采访资料");
    assert.ok(await tab.locator("#ag-send").isDisabled());
    await button("重新连接");
    await tab.locator("#ag-send:enabled").waitFor();
    await checkLayout(tab, "floating");
    if (mobile) await button("发送");
    else await input.press("Enter");
    await messages.locator("summary").filter({ hasText: "正在查找采访资料" }).waitFor();
    await tab.locator("#agent-launcher.busy").waitFor();
    await button("收起对话");
    await panel.waitFor({ state: "hidden" });
    await click(ball);
    await button("停止回答");
    await messages.getByText("已停止回答").waitFor();
    assert.ok(calls[0].signal.aborted);
    await input.fill("哪些停顿值得保留？");
    await button("发送");
    await messages.getByText("资料读取失败，请重试。").waitFor();
    await click(messages.getByRole("button", { name: "重试" }));
    await messages.getByText("自然停顿").waitFor();
    assert.equal(calls[2].text, calls[1].text);
    assert.match(await messages.getByRole("link", { name: /采访示例/ }).getAttribute("href"), /#t=15$/);
    await checkLayout(tab, "reply with wide table");

    await input.fill("再举两个例子");
    await button("独立页面打开");
    await tab.locator("#agent-page #ag-input").waitFor();
    assert.ok(await ball.isHidden());
    assert.equal(await input.inputValue(), "再举两个例子");
    await messages.getByText("自然停顿").waitFor();
    await checkLayout(tab, "page");
    if (mobile) {
      await tab.setViewportSize({ width, height: 470 });
      await checkLayout(tab, "short mobile viewport");
      await tab.setViewportSize({ width, height: 820 });
    }
    await button("新建对话");
    assert.equal(await input.inputValue(), "");
    await button("引用资料");
    await button("目标 · " + goal.title);
    await input.fill("安排练习");
    await button("发送");
    await messages.getByText("练习采访录音。").waitFor();
    assert.deepEqual(calls[3].history, []);
    assert.deepEqual(calls[3].context, [{ type: "goal", id: goal.id }]);
    if (!(await tab.locator("#ag-list").isVisible())) await button("历史对话");
    await click(tab.locator("#ag-list").getByText("查找采访资料"));
    await messages.getByText("自然停顿").waitFor();
    assert.equal(await input.inputValue(), "再举两个例子");
    await tab.goBack();
    await click(ball);
    await panel.getByText("自然停顿").waitFor();
    assert.equal(await input.inputValue(), "再举两个例子");
    await button("收起对话");
    if (mobile) await click(tab.locator("#open-shortcuts"));
    else await tab.keyboard.press("Control+k");
    await click(tab.getByRole("option", { name: "新建 Agent 对话" }));
    await panel.locator("#ag-welcome").waitFor();
    assert.equal(await input.inputValue(), "");
    await button("收起对话");
    if (mobile) await click(tab.locator(".rail-toggle"));
    await click(tab.locator('.workspace-rail a[href="/#agent"]'));
    await tab.reload();
    await tab.locator("#agent-page #ag-input").waitFor();
    if (!(await tab.locator("#ag-list").isVisible())) await button("历史对话");
    await click(tab.locator("#ag-list").getByText("安排练习"));
    await messages.getByText("练习采访录音。").waitFor();
    await tab.goto(url + "/notes/" + note.id + "/");
    const ask = await tab.getByRole("link", { name: "问 Agent" }).getAttribute("href");
    await click(ball);
    await tab.locator("#ag-context").getByText(note.title).waitFor();
    await button("历史对话");
    await click(tab.locator("#ag-list").getByText("安排练习"));
    await messages.getByText("练习采访录音。").waitFor();
    assert.equal(await tab.locator("#ag-context button").count(), 0, "other conversations do not inherit this video");
    assert.ok(!(await (await fetch(url + "/notes/" + note.id + "/?download=html")).text()).includes("问 Agent"));
    assert.ok(!(await (await fetch(url + "/notes/" + note.id + "/?preview=share")).text()).includes("问 Agent"));
    await tab.goto(url + ask);
    await tab.locator("#ag-context").getByText(note.title).waitFor();
    assert.equal(calls.length, 4, "the reading page only supplies a reference");
    await click(tab.locator("#ag-context button"));
    assert.equal(await tab.locator("#ag-context button").count(), 0);
    await tab.goto(url + "/plugins/demo/home");
    await tab.frameLocator("#plugin-workspace iframe").getByText("插件主页").waitFor();
    await click(ball);
    await input.fill("插件页草稿");
    await button("收起对话");
    await click(wechat);
    await tab.locator("#wechat-panel").waitFor();
    await button("关闭微信会话");
    await click(ball);
    assert.equal(await input.inputValue(), "插件页草稿");
    assert.deepEqual(errors, []);
  });
}

test("slow requests preserve edits during first send and prevent sending to a previous chat", { skip: !channel }, async t => {
  const { chromium } = await import("playwright-core");
  const { url, calls } = await fixture(t);
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const input = tab.locator("#ag-input");
  await tab.goto(url + "/#agent");
  await input.fill("第一次提问");
  const send = Promise.withResolvers();
  await tab.route("**/api/agent", async route => {
    await send.promise;
    await route.continue();
  }, { times: 1 });
  await tab.locator("#ag-send").click();
  await input.fill("等待期间的草稿");
  await tab.locator("#ag-settings").click();
  await tab.locator("#ag-workspace").uncheck();
  send.resolve();
  await tab.getByRole("button", { name: "停止回答" }).waitFor();
  assert.equal(await input.inputValue(), "等待期间的草稿");
  assert.equal(await tab.locator("#ag-workspace").isChecked(), false);
  await tab.locator("#ag-new").click();
  await input.fill("留在新会话");
  const get = Promise.withResolvers();
  await tab.route("**/api/agent?id=*", async route => {
    await get.promise;
    await route.continue();
  }, { times: 1 });
  await tab.locator("#ag-list").getByText("第一次提问").click();
  assert.equal(await tab.locator("#ag-send").isDisabled(), true);
  get.resolve();
  await tab.locator("#ag-title", { hasText: "第一次提问" }).waitFor();
  assert.equal(calls.length, 1);
  assert.equal(await input.inputValue(), "等待期间的草稿");
  await tab.locator("#ag-send").click();
});
