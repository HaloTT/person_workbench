import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";

async function check(browser, width) {
  const store = openStore(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "workbench-board-"));
  const url = "https://example.test/failure";
  const source = { platform: "douyin", id: "retry", title: "早期投递", url };
  const { id } = store.registerSource(url, source);
  store.markTranscriptionFailed(id, store.claimTranscription(id), { stage: "transcription", message: "合成失败" });
  const transcript = [{ start: 0, end: 3, text: "合成段落" }];
  for (let i = 1; i <= 50; i++) {
    const item = { ...source, id: String(i), title: "视频 " + i, url: "https://example.test/post/" + i };
    const task = store.registerSource(item.url, item);
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
    store.saveNote(task.id, { source: item, title: item.title, summary: "样例", highlights: [
      { start: 0, end: 3, title: "回看", summary: "测试片段" },
    ] });
  }
  const search = store.discovery.create("采访主题");
  store.discovery.finish(search.id, store.discovery.claim(search.id), "clarification", { question: "具体哪一场？" });
  const workbench = createWorkbench({ store, dataDirectory: directory, extractShareUrl: value => value,
    enableDiscovery: true, discoverySearch: async () => ({ events: [], candidates: [] }),
    resolveSource: async () => source, summarize: async () => {}, transcribe: async () => transcript });
  const server = createWebServer({ workbench, dataDirectory: directory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width < 600 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    await page.goto(origin + "/#history");
    await page.waitForSelector("#pending-tasks .task");
    await fits();
    assert.equal(await page.textContent("#pending-count"), "2");
    await page.locator("#pending-tasks").getByText("去回答").click();
    await page.locator("#tasks textarea").fill("第一场");
    await page.locator("#tasks").getByText("继续解析").click();
    await page.waitForFunction(() => document.querySelector("#pending-count").textContent === "1");
    await page.locator("#pending-tasks").getByText("重试", { exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#tasks").textContent.includes("生成笔记"));
    await fits();
    await page.locator("#task-filters [data-filter=all]").click();
    await page.locator("#history-next").click();
    await page.waitForFunction(() => document.querySelector("#history-page").textContent.includes("2 / 3"));
    await page.locator("#history-next").click();
    await page.waitForFunction(() => document.querySelector("#history-page").textContent.includes("3 / 3"));
    assert.match(await page.textContent("#tasks"), /早期投递/);
    await page.reload();
    await page.locator("#pending-tasks .task").first().waitFor();
    assert.match(await page.textContent("#history-page"), /3 \/ 3/);
    await page.locator("#home-queues .home-all").first().click();
    await page.waitForFunction(() => document.querySelector("#task-filters [aria-pressed=true]").dataset.filter === "pending");
    assert.equal(await page.locator("#tasks .task").count(), 1);
    await page.locator("#task-filters [data-filter=complete]").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#history-total").textContent === "共 50 项");
    await fits();
    assert.deepEqual(errors, []);
    console.log(width + "px：待办、回答、重试、翻页、刷新、键盘筛选及溢出检查通过");
  } catch (error) {
    console.error(width, errors, (await page.locator("#overview-status").textContent()).slice(0, 200));
    throw error;
  } finally {
    await page.close();
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const browser = await launchLocalChromium();
try {
  for (const width of [1280, 360]) await check(browser, width);
} finally { await browser.close(); }
