// Set WORKBENCH_TEST_BROWSER=chrome or msedge to run with the optional playwright-core dependency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openAgentChat } from "../src/agent/chat.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

async function fixture(t) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-extended-ui-"));
  const goals = [], prompts = [], jobs = [], plans = [], sent = [];
  const calls = [], saved = [];
  const plugin = "sample";
  const tools = ["read", "write"].map(effect => ({
    id: plugin + "/" + effect, plugin, effect, version: "1", description: effect === "read" ? "查询示例状态" : "更新示例",
    inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"], additionalProperties: false }
  }));
  const plugins = {
    list: () => tools,
    execute: ({ tool, args }) => {
      calls.push({ effect: tool.effect, args });
      return { ok: true, text: tool.effect === "read" ? "状态正常" : "示例已更新" };
    }
  };
  const source = { task_id: "ext-" + "b".repeat(64), start: 0, end: 6 };
  const page = { name: "录音准备", points: [{ text: "采集环境底噪", refs: [source] }], questions: [] };
  const workbench = {
    listTasks: () => [], listGoals: () => goals, videoStorage: () => ({ retention_days: 7 }),
    wiki: { snapshot: () => ({ pages: [page] }) }, agentWikiPage: () => page,
    searchKnowledge: () => ({ points: [{ page: page.name, ...page.points[0] }] }),
    rememberKnowledgeAnswer: row => saved.push(row),
    saveGoal({ title }) {
      const goal = { id: randomUUID(), title, active: true };
      goals.push(goal);
      return goal;
    }
  };
  const agentChat = openAgentChat({
    dataDirectory, workbench, plugins,
    async generate(prompt, schema, signal, options) {
      if (options.imagePath) return { text: "合成图片说明" };
      const input = JSON.parse(prompt.split("\n").at(-1));
      prompts.push(input);
      if (input.message === "查找底噪出处") {
        if (!input.steps.length) return { action: "knowledge", query: "底噪" };
        return { action: "reply", text: "采访前请先采集环境底噪。", sources: [input.sources.at(-1).id] };
      }
      if (input.message === "更新插件示例") return { action: "tool:1", args: { label: "合成名称" } };
      if (input.message === "创建采访练习目标") {
        return { action: "goal_create", query: "采访练习", target: 0, text: "", sources: [] };
      }
      const text = input.sources.length ? "采访要保留环境声。" : "接着讨论采访技巧。";
      return { action: "reply", target: 0, query: "", text, sources: input.sources.map(item => item.id) };
    },
    async planner({ text }) {
      plans.push(text);
      return "在首页添加合成示例入口并核对两个视口。";
    },
    async runAssistant(request, { onProgress }) {
      jobs.push(request);
      onProgress("正在整理合成示例");
      return request.mode === "general" ? "采访提纲整理完毕。" : "合成开发草案已生成。";
    }
  });
  const entries = [
    { ticket: 21, text: "另一轮提问", reply: "另一轮答案", state: "replied", replyState: "sent" },
    { ticket: 22, text: "合成问题", reply: "合成答案", state: "replied", replyState: "sent" }
  ];
  const wechatConversation = {
    health: () => ({ available: true, health: { status: "connected", plugins: [], success: Date.now() } }),
    read: () => ({ available: true, unread: 0, entries }),
    send: message => sent.push(message)
  };
  const server = createWebServer({ workbench, dataDirectory, agentChat, wechatConversation });
  t.after(async () => {
    server.close();
    await agentChat.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: "http://127.0.0.1:" + server.address().port, goals, prompts, jobs, plans, sent, calls, saved, source };
}

async function checkLayout(tab, stage) {
  const overflow = await tab.evaluate(() => [...document.querySelectorAll(
    "html,body,#agent-panel,.ag-main,#ag-scroll,#ag-options,#ag-compose,.ag-controls,.ag-attachments")]
    .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1)
    .map(node => [node.id || node.className, node.scrollWidth, node.clientWidth]));
  assert.deepEqual(overflow, [], stage);
}

const channel = process.env.WORKBENCH_TEST_BROWSER;
for (const width of [1280, 360]) {
  test("Agent attachments, memory, confirmed actions, background work and WeChat import at " + width, { skip: !channel }, async t => {
    const { chromium } = await import("playwright-core");
    const { url, goals, prompts, jobs, plans, sent, calls, saved: knowledge, source } = await fixture(t);
    const browser = await chromium.launch({ channel, headless: true });
    t.after(() => browser.close());
    const mobile = width < 500;
    const tab = await browser.newPage({ viewport: { width, height: 820 }, isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
    tab.setDefaultTimeout(15000);
    tab.setDefaultNavigationTimeout(30000);
    const errors = [];
    tab.on("pageerror", error => errors.push(error.message));
    const click = node => mobile ? node.tap() : node.click();
    const messages = tab.locator("#ag-messages");
    const input = tab.locator("#ag-input");
    const options = tab.locator("#ag-options");
    const settings = tab.locator("#ag-settings");
    const text = value => messages.getByText(value, { exact: true }).first().waitFor();
    const decision = name => click(messages.getByRole("button", { name, exact: true }).last());
    const send = async question => {
      await input.fill(question);
      await click(tab.locator('#ag-send[aria-label="发送"]'));
      await messages.locator(".ag-question").filter({ hasText: question }).last().waitFor();
    };
    const tools = async section => {
      if (!(await options.isVisible())) await click(settings);
      await click(options.getByText(section, { exact: true }).first());
    };
    const closeOptions = async () => {
      if (await options.isVisible()) await click(options.getByRole("button", { name: "关闭工具" }));
    };
    const mode = async value => {
      const selector = tab.locator("#ag-mode");
      if (!(await selector.isVisible())) await tools("权限");
      await selector.selectOption(value);
      await closeOptions();
    };

    await tab.goto(url);
    await click(tab.locator("#agent-launcher"));
    const choosing = tab.waitForEvent("filechooser");
    await click(tab.locator("#ag-attach"));
    const chooser = await choosing;
    assert.equal(chooser.isMultiple(), true);
    await chooser.setFiles([
      { name: "采访记录.md", mimeType: "text/markdown", buffer: Buffer.from("合成素材中的环境声") },
      { name: "草稿.txt", mimeType: "text/plain", buffer: Buffer.from("不应发送") }
    ]);
    const files = tab.locator(".ag-attachments");
    await click(files.getByRole("button", { name: "移除附件 草稿.txt" }));
    await click(files.locator("summary"));
    await files.getByText("合成素材中的环境声").waitFor();
    await checkLayout(tab, "attachment preview");
    assert.equal(prompts.length, 0);
    await send("整理采访记录");
    await text("采访要保留环境声。");
    assert.deepEqual(prompts[0].sources.map(item => item.excerpt), ["合成素材中的环境声"]);
    assert.equal(await files.locator("summary").count(), 0);

    await tools("长期记忆");
    const preference = "优先提供中文提纲";
    await tab.locator("#ag-memory-text").fill(preference);
    await checkLayout(tab, "memory");
    const saved = tab.waitForResponse(response => response.url() === url + "/api/agent" &&
      response.request().method() === "POST" && response.request().postDataJSON().action === "memorySave");
    await click(options.getByRole("button", { name: "保存记忆" }));
    assert.ok((await saved).ok());
    await options.locator("#ag-memories").getByText(preference, { exact: true }).waitFor();
    await tools("权限");
    assert.ok(await tab.locator("#ag-operations-enabled").isChecked());
    await checkLayout(tab, "permissions");
    await closeOptions();
    await send("创建采访练习目标");
    await messages.getByText(/新增并启用「采访练习」/).waitFor();
    assert.equal(goals.length, 0);
    assert.ok(prompts.at(-1).preferences.some(item => item.text === preference));
    await decision("确认执行");
    await messages.getByText(/已创建目标「采访练习」/).waitFor();
    assert.deepEqual(goals.map(item => item.title), ["采访练习"]);

    await mode("development");
    await send("开发首页示例入口");
    await messages.getByText(/在首页添加合成示例入口/).waitFor();
    assert.deepEqual(plans, ["开发首页示例入口"]);
    assert.equal(jobs.length, 0);
    await decision("取消操作");
    await messages.getByText(/已取消/).first().waitFor();
    assert.equal(jobs.length, 0);
    await mode("assistant");
    await send("在后台整理采访提纲");
    await messages.getByText(/后台 Codex 仅接收/).waitFor();
    assert.equal(jobs.length, 0);
    await decision("确认执行");
    await messages.getByText(/采访提纲整理完毕/).first().waitFor();
    assert.deepEqual(jobs, [{ mode: "general", text: "在后台整理采访提纲" }]);
    await mode("development");
    await send("开发第二个首页示例入口");
    await messages.locator(".ag-turn").last().getByText(/在首页添加合成示例入口/).waitFor();
    assert.equal(jobs.length, 1);
    await decision("确认执行");
    await messages.getByText(/合成开发草案已生成/).first().waitFor();
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].mode, "development");
    assert.match(jobs[1].text, /开发第二个首页示例入口[\s\S]*在首页添加合成示例入口/);
    await tools("后台任务");
    await options.getByText("后台文字任务 · 已完成").waitFor();
    await options.getByText("开发任务 · 已完成").waitFor();
    await checkLayout(tab, "background tasks");
    await closeOptions();
    await mode("chat");
    await click(tab.locator("#ag-close"));

    await click(tab.locator("#wechat-launcher"));
    await click(tab.locator('#wechat-panel [data-ticket="22"]').getByRole("button", { name: "在 Agent 中继续" }));
    await text("合成答案");
    assert.equal(await messages.locator(".ag-turn").count(), 1);
    assert.doesNotMatch(await messages.innerText(), /另一轮/);
    await send("接着上面的话题");
    await text("接着讨论采访技巧。");
    assert.deepEqual(prompts.at(-1).history.map(item => item.text), ["合成问题", "合成答案"]);
    assert.deepEqual(sent, []);

    await click(tab.locator("#ag-expand"));
    await tab.locator("#agent-page #ag-input").waitFor();
    await click(tab.locator("#ag-new"));
    const selectReference = async title => {
      await click(tab.locator("#ag-add"));
      await click(tab.locator("#ag-files").getByText(title, { exact: true }));
    };
    await selectReference("知识页 · 录音准备");
    await selectReference("对话 · 微信 · 合成问题");
    await send("查找底噪出处");
    await text("采访前请先采集环境底噪。");
    assert.equal(prompts.at(-1).sources[0].excerpt, "采集环境底噪");
    assert.match(prompts.at(-1).sources[1].excerpt, /合成答案/);
    assert.equal(await messages.locator(".ag-source").last().getAttribute("href"), url + "/#wiki/source/" + source.task_id + "/0/6");
    tab.once("dialog", d => d.accept());
    await decision("存入知识库");
    await text("已保存到知识库");
    assert.deepEqual(knowledge.map(row => row.refs), [[source]]);
    await click(tab.locator("#ag-new"));
    await tools("权限");
    const grant = tab.locator("#ag-plugins input");
    assert.equal(await grant.isChecked(), false);
    const granted = tab.waitForResponse(response => response.url() === url + "/api/agent" &&
      response.request().method() === "POST" && response.request().postDataJSON().action === "pluginGrant");
    await click(grant);
    assert.ok((await granted).ok());
    await closeOptions();
    await selectReference("插件 · sample");
    await send("更新插件示例");
    await messages.getByText(/合成名称/).first().waitFor();
    assert.deepEqual(calls, []);
    await checkLayout(tab, "plugin confirmation");
    await decision("确认执行");
    await text("示例已更新");
    assert.deepEqual(calls, [{ effect: "write", args: { label: "合成名称" } }]);
    assert.deepEqual(errors, []);
  });
}
