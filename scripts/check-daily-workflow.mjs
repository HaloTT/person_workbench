import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWebServer } from "../src/entries/web-server.mjs";
import { configureReadingLinks } from "../src/entries/reading-links.mjs";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { openLocalWorkbench } from "../src/local-workbench.mjs";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { openStore } from "../src/submissions/store.mjs";

const port = async server => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
};

function seed(directory, width) {
  const store = openStore(join(directory, "workbench.sqlite"));
  try {
    const goal = store.goals.save({ title: "私人目标" + width });
    const source = { platform: "douyin", id: String(width), title: "合成采访", url: "https://example.test/clip" };
    const { id } = store.registerSource(source.url, source);
    const rows = [{ start: 0, end: 3, text: "仅在原稿的开场白" },
      { start: 4, end: 9, text: "保留一段背景声作为参考。" }];
    store.markTranscriptReady(id, store.claimTranscription(id), rows);
    const clip = { start: 4, end: 9, title: "采集背景声" };
    store.saveNote(id, { source, title: source.title, summary: "测试访谈录音", duration_seconds: 15, tags: ["录音"],
      highlights: [{ ...clip, summary: "一段环境声有助于核对噪音。" }], cleaned_transcript: [rows[1]],
      personal_points: [{ ...clip, goal_id: goal.id, goal_title: goal.title, reason: "个性化理由", coverage: "unknown" }] });
    store.readingFeedback.savePersonalText(id, { revision: 0, text: "仅本人检索" });
    return id;
  } finally { store.close(); }
}

async function inspect(browser, width) {
  const directory = await mkdtemp(join(tmpdir(), "daily-workflow-"));
  const disposers = [];
  try {
    await check(browser, width, directory, callback => disposers.unshift(callback));
  } finally {
    for (const dispose of disposers) await dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

async function check(browser, width, directory, onExit) {
  process.env.WORKBENCH_DATA_DIR = directory;
  delete process.env.WORKBENCH_WIKI_SYNC_DIR;
  const id = seed(directory, width);
  const { workbench } = openLocalWorkbench({
    wikiWorker: false, resolveSource: async () => null,
    summarize: async () => { throw new Error("合成数据验收不应发起模型请求"); },
  });
  onExit(() => workbench.close());
  const readingLinks = await configureReadingLinks(directory, { WORKBENCH_WECHAT_PUBLIC_BASE_URL: "https://example.test" });
  onExit(() => readingLinks.close());
  const plugins = [{
    id: "brief", module: fileURLToPath(new URL("../plugins/topic-brief/index.mjs", import.meta.url)),
    config: { topic: "声音", keywords: ["录音"], sources: [{ name: "示例", url: "https://example.test/feed" }],
      stateFile: join(directory, "brief.sqlite") }
  }];
  const file = join(directory, "plugins.json");
  await writeFile(file, JSON.stringify({ plugins }));
  const pluginWorkspaces = await loadPluginWorkspaces({
    file, dataDirectory: directory, scoreKnowledgeRelevance: workbench.wiki?.scoreKnowledgeRelevance,
  });
  const server = createWebServer({ workbench, readingLinks, dataDirectory: directory, pluginWorkspaces });
  const guest = createWebServer({ workbench, readingLinks, readingOnly: true });
  onExit(() => Promise.all([server, guest].filter(s => s.listening).map(s => new Promise(resolve => s.close(resolve)))));
  const root = await port(server);
  const visitor = await port(guest);
  const mobile = width === 360;
  const page = await browser.newPage({ viewport: { width, height: 860 }, hasTouch: mobile });
  onExit(() => page.close());
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    // The first submission returns the affected references for explicit confirmation.
    if (response.status() === 409 && response.request().method() === "PATCH" && path === `/api/notes/${id}/revisions`) return;
    if (response.status() >= 400) errors.push(response.status() + " " + path);
  });
  await page.route("**/*", route => new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort());
  page.setDefaultTimeout(15000);
  const find = selector => page.locator(selector);
  async function fits(screen) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, screen + " overflow " + overflow);
  }
  async function linkTo(hash) {
    if (mobile && !await find(".workspace-rail").isVisible()) await find(".rail-toggle").click();
    const link = find('.workspace-rail a[href="/#' + hash + '"]');
    await link.click();
    await find("#" + hash).waitFor();
    await fits(hash);
  }
  try {
    assert.equal(pluginWorkspaces.length, plugins.length);
    assert.ok(pluginWorkspaces.every(plugin => !plugin.unavailable && plugin.pages.length));
    await page.goto(root);
    await linkTo("history");
    await find("#tasks .task").first().waitFor();
    await linkTo("library");
    await find("#library-query").fill("仅本人检索");
    await find("#library-query").press("Enter");
    await find("#library-results").getByText("仅本人检索", { exact: false }).first().waitFor();
    await fits("我的笔记");
    await find("#library-query").fill("一段背景声");
    await find("#library-query").press("Enter");
    const ref = find('#library-results a[href$="#t=4,9"]').first();
    await ref.waitFor();
    const href = await ref.getAttribute("href");
    assert.equal(href, "/notes/" + id + "/#t=4,9");
    await linkTo("goals");
    await linkTo("wiki");
    assert.equal(await find("#library").isVisible(), false);
    await find("#wiki-content > *").first().waitFor();
    await find('#wiki-nav a[href="/#knowledge"]').click();
    await find("#knowledge").waitFor();
    assert.equal(await find("#wiki").isVisible(), false);
    await linkTo("history");
    await find("#batch-link").click();
    await find("#batches").waitFor();
    await fits("batches");
    await linkTo("history");

    await fits("历史任务");
    await page.goto(root + "/#storage");
    await find("#storage-content").waitFor();
    await fits("存储");
    await linkTo("library");
    assert.equal(await find("#storage").isVisible(), false);
    await page.goto(root + href);
    await find("#transcript[open]").waitFor();
    await fits("阅读页");

    assert.equal(await find("#transcript .transcript-line").count(), 2);
    assert.equal(await find("#reading-personal-input").inputValue(), "仅本人检索");
    await find("#reading-personal-input").fill("未保存的私人草稿");
    await find("#revision-open").click();
    await find("#revision-tags").fill("音频, 访谈");
    await find("#revision-summary").fill("已校订的录音摘要");
    await find("#note-revision [data-rows] textarea").first().fill("修订后保留一段背景声作为参考。");
    await find("#note-revision button[type=submit]").click();
    await page.waitForFunction(() => !document.querySelector("#note-revision").open || !document.querySelector("#note-revision [data-review]").hidden);
    if (await find("#note-revision [data-review]").isVisible()) await find("#note-revision button[type=submit]").click();
    await find("#note-revision").waitFor({ state: "hidden" });
    assert.equal(await find("#reading-personal-input").inputValue(), "未保存的私人草稿");
    assert.match(await find("#transcript [data-original-row]").textContent(), /仅在原稿/);
    const updated = find('#transcript .transcript-line[data-start="4"]');
    assert.match(await updated.textContent(), /修订后/);
    await updated.locator(".topic-mark").click();
    await find('#reading-topics [name=newTopic]').fill("环境声");
    assert.equal(await find('#reading-topics [name=wording]').inputValue(), "修订后保留一段背景声作为参考。");
    await find("#reading-topics button[type=submit]").click();
    await find("#reading-topics > a").waitFor();
    await find("#reading-topics [data-topic-close]").click();
    await find("#reading-playback summary").click();
    await find("#reading-playback [data-add]").click();
    await find("#reading-playback [name=time]").fill("0:04");
    await find("#reading-playback [name=text]").fill("私人摘记");
    await find("#reading-playback button[type=submit]").click();
    await find("#reading-playback li").first().waitFor();
    await fits("时间码摘记");
    const short = new URL(readingLinks.urlFor(id));
    const result = await fetch(visitor + short.pathname + short.search);
    assert.equal(result.status, 200);
    const html = await result.text();
    assert.match(html, /修订后/);
    assert.doesNotMatch(html, /私人目标|个性化理由|仅本人检索|私人摘记|仅在原稿|reading-topics\.js|reading-revision\.js|reading-playback\.js/);
    const downloadResponse = await fetch(root + "/notes/" + id + "/?download=html");
    assert.equal(downloadResponse.status, 200);
    const download = await downloadResponse.text();
    assert.match(download, /修订后/);
    assert.doesNotMatch(download, /私人目标|个性化理由|仅本人检索|私人摘记|仅在原稿|reading-topics\.js|reading-revision\.js|reading-playback\.js/);
    await page.goto(root + "/#knowledge");
    await find("#knowledge").getByText(/修订后/).first().waitFor();
    await fits("主题整理");
    assert.deepEqual(errors, []);
    console.log(width + "px 资料库、导航、原话定位、修订、主题整理、摘记、访客与下载隔离通过");
  } catch (error) {
    console.error(width, page.url(), errors, (await find("body").innerText()).slice(-1200));
    throw error;
  }
}
const browser = await launchLocalChromium();
try { for (const width of [1280, 360]) await inspect(browser, width); }
finally { await browser.close(); }
