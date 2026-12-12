import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";

const channel = process.env.WORKBENCH_TEST_BROWSER;
test("workspace and sign-in apply the theme before the body can paint", { skip: !channel }, async t => {
  const { chromium } = await import("playwright-core");
  const server = createWebServer({
    workbench: { listTasks: () => [], listGoals: () => [] },
    remoteWorkspace: { hasSession: () => true, frameKey: () => "a".repeat(64) },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.clock.setFixedTime(new Date("2026-12-12T21:00:00+08:00"));
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!document.body) return;
      observer.disconnect();
      const style = getComputedStyle(document.documentElement);
      window.initialTheme = {
        scheme: style.colorScheme,
        matchesToolbar: document.querySelector('meta[name="theme-color"]').content === style.getPropertyValue("--wb-bg").trim(),
      };
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  for (const path of ["/", "/session/open"]) {
    await page.goto(`http://127.0.0.1:${server.address().port}${path}`);
    assert.deepEqual(await page.evaluate(() => window.initialTheme), { scheme: "dark", matchesToolbar: true }, path);
  }
});
