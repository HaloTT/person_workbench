import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const channel = process.env.WORKBENCH_TEST_BROWSER;
test("Agent answers render safe Markdown and keep tables and code scrollable", { skip: !channel }, async t => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  const module = await readFile(new URL("../src/entries/web/agent-markdown.js", import.meta.url), "utf8");
  await tab.addStyleTag({ path: "src/entries/web/agent-markdown.css" });
  const code = "<script>alert(1)</script>" + "x".repeat(600);
  const text = [
    "## 回答", "检查 **音量** 和 `mix`", "> 片段一", "- 甲", "- 乙", "3. 丙",
    "|甲|乙|丙|丁|", "|---|---|---|---|", "|1|2|3|4|",
    "```html", code, "```", "<img onerror=alert(1)> ![图](https://example.invalid/pic)",
    "[资料](https://example.invalid/) [无效](javascript:alert) [拒绝](https://a:b@example.invalid/)",
    "[".repeat(8000)
  ].join("\n");
  await tab.evaluate(async ({ module, text }) => {
    const { renderAgentMarkdown } = await import("data:text/javascript," + encodeURIComponent(module));
    Object.defineProperty(navigator, "clipboard", { value: { writeText: value => { window.copied = value; } } });
    document.body.append(renderAgentMarkdown(text));
  }, { module, text });
  const root = tab.locator(".agent-markdown");
  assert.equal(await root.locator("script,img,iframe,svg").count(), 0);
  assert.deepEqual(await root.locator("a").allTextContents(), ["资料"]);
  assert.equal(await root.locator("a").getAttribute("rel"), "noopener noreferrer");
  assert.deepEqual(await root.locator("h4,strong,p code,blockquote,li").allTextContents(),
    ["回答", "音量", "mix", "片段一", "甲", "乙", "丙"]);
  assert.equal(await root.locator("ol").getAttribute("start"), "3");
  assert.equal(await root.locator("tbody td").count(), 4);
  for (const width of [1280, 360]) {
    await tab.setViewportSize({ width, height: 700 });
    assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), width);
    assert.ok(await root.locator("pre").evaluate(node => node.scrollWidth > node.clientWidth));
    if (width === 360) assert.ok(await root.locator(".agent-table").evaluate(node => node.scrollWidth > node.clientWidth));
  }
  await root.getByRole("button", { name: "复制代码" }).click();
  assert.equal(await tab.evaluate(() => window.copied), code);
});
