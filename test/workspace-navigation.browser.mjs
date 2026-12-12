// node --test test/workspace-navigation.browser.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "navigation-ui-"));
  const store = openStore(":memory:");
  for (let i = 1; i <= 27; i++) {
    const item = { platform: "douyin", id: String(i), title: "合成任务 " + i, url: "https://example.test/video/" + i };
    const { id } = store.registerSource(item.url, item);
    store.markTranscriptionFailed(id, store.claimTranscription(id), { stage: "transcription", message: "合成失败" });
  }
  const workbench = createWorkbench({ store, dataDirectory: directory, extractShareUrl: text => text,
    resolveSource: async () => null, summarize: async () => {}, transcribe: async () => [] });
  const pluginWorkspaces = [
    { id: "finance", title: "金融", path: "/plugins/finance", pages: [
      { id: "report", title: "合成日报", render: ({ searchParams }) =>
        "<h1>" + (searchParams.get("date") === "2026-01-02" ? "指定日期" : "今日") + "</h1><div style='height:3000px'>样例</div>" },
    ] },
    { id: "demo", title: "演示插件", path: "/plugins/demo", pages: [
      { id: "start", title: "演示页", render: () => "<h1>合成页面</h1>" },
    ] },
  ];
  const server = createWebServer({ workbench, dataDirectory: directory, pluginWorkspaces });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await rm(directory, { recursive: true, force: true });
  });
  return "http://127.0.0.1:" + server.address().port;
}

for (const width of [1280, 360]) {
  test("独立视图、插件跳转、全局投递和任务书签 " + width, { timeout: 45000 }, async t => {
    const origin = await fixture(t);
    const browser = await launchLocalChromium();
    t.after(() => browser.close());
    const mobile = width === 360;
    const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: mobile,
      hasTouch: mobile, reducedMotion: "reduce", locale: "zh-CN" });
    t.after(() => page.close());
    page.setDefaultTimeout(9000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const get = selector => page.locator(selector);
    const click = selector => mobile ? get(selector).tap() : get(selector).click();
    async function view(id) {
      await get("#" + id).waitFor();
      assert.equal(await get(".workspace-shell > main:visible").count(), 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id);
    }
    async function navigate(section) {
      if (mobile) await click(".rail-toggle");
      await click('#workspace-nav a[href="/#' + section + '"]');
    }
    async function save(action) {
      const response = page.waitForResponse(res => res.url() === origin + "/api/home" && res.request().method() === "POST");
      await action();
      assert.equal((await response).status(), 200);
    }
    const history = "/?tasks=pending&page=2#history";
    await page.goto(origin + history);
    await view("history");
    await get("#history-page").filter({ hasText: "2 / 2" }).waitFor();
    assert.equal(await get("#tasks .task").count(), 2);
    assert.equal(await get("[data-task-count]:visible").textContent(), "27");
    await click('#task-nav a[href="/#dashboard"]');
    await view("dashboard");
    assert.ok(await get("#history").isHidden());
    await navigate("goals");
    await view("goals");
    await page.goBack();
    await view("dashboard");
    await page.goBack();
    await view("history");
    assert.equal(page.url(), origin + history);
    await get("#task-filters [data-filter=pending][aria-pressed=true]").waitFor();
    await navigate("settings");
    await view("settings");
    await click('#settings-content label:has(input[value="dark"])');
    assert.equal(await get("html").getAttribute("data-wb-theme"), "dark");
    await navigate("plugins");
    await view("plugins");
    const pin = '[data-pin-plugin="demo"]';
    await save(() => click(pin));
    await get(pin).filter({ hasText: "固定到侧栏" }).waitFor();
    if (!mobile) assert.ok(await get('#plugin-menus [data-plugin-id="demo"]').isHidden());
    await save(() => get("#mobile-entry").selectOption("demo"));
    await page.reload();
    await get('#mobile-destination[href="/plugins/demo"]').waitFor({ state: "attached" });
    await get(pin).filter({ hasText: "固定到侧栏" }).waitFor();
    await click(mobile ? "#mobile-destination" : '#plugin-list a[href="/plugins/demo"]');
    await page.frameLocator("#plugin-frame").getByText("合成页面").waitFor();
    await page.goBack();
    await view("plugins");
    await page.goto(origin + "/plugins/finance/report?date=2026-01-02");
    await view("plugin-workspace");
    const frame = page.frameLocator("#plugin-frame");
    await frame.getByText("指定日期").waitFor();
    const body = frame.locator("body");
    await body.evaluate(() => window.scrollTo(0, 340));
    assert.equal(await body.evaluate(() => window.scrollY), 340);
    if (mobile) {
      const viewport = await get("#plugin-frame").boundingBox();
      const bar = await get("#mobile-nav").boundingBox();
      assert.ok(viewport.y + viewport.height <= bar.y + 1);
    }
    await click(mobile ? "#mobile-submission" : "#open-submission");
    await view("submission-panel");
    await get("#submission-commands").getByText("视频解析").click();
    await get("#share-text").fill("合成草稿");
    await page.keyboard.press("Escape");
    await get("#submission-panel").waitFor({ state: "hidden" });
    assert.equal(page.url(), origin + "/plugins/finance/report?date=2026-01-02");
    assert.equal(await body.evaluate(() => window.scrollY), 340);
    await get("#open-shortcuts").focus();
    await page.keyboard.press("Control+k");
    await get("#submission-search").fill("知识整理");
    await page.keyboard.press("Enter");
    await view("knowledge");
    await page.goBack();
    await frame.getByText("指定日期").waitFor();
    await click(mobile ? '#mobile-nav a[href="/"]' : '#workspace-nav a[href="/"]');
    await view("home-composer");
    const submitted = [];
    await page.route("**/api/submissions", route => {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({ status: 202, json: { status: "queued" } });
    });
    await get("#home-composer textarea").fill("合成链接请求");
    await click("#home-composer button[type=submit]");
    await click("#link-message button");
    await view("history");
    assert.equal(await get("#home-composer textarea").inputValue(), "");
    assert.deepEqual(submitted, [{ share_text: "合成链接请求" }]);
    assert.deepEqual(errors, []);
  });
}
