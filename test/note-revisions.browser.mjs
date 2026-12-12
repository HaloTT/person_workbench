// Explicit browser regression. Run with node --test test/note-revisions.browser.mjs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import test from "node:test";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createReadingFeedbackService } from "../src/knowledge/reading-exercises.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

test("revision and rollback keep interleaved originals, time buttons, topic actions and player nodes", async () => {
  const tmp = await mkdtempDisposable(tmpdir() + "/revision-browser-");
  const store = openStore(":memory:");
  const workbench = createWorkbench({ store, dataDirectory: tmp.path, readingFeedback: createReadingFeedbackService({ store }) });
  const server = createWebServer({ workbench, dataDirectory: tmp.path });
  let browser;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = "http://127.0.0.1:" + server.address().port;
    const source = { platform: "youtube", id: "example0001", url: "https://example.invalid/example0001" };
    const { id } = store.registerSource(source.url, source);
    const rows = ["开场", "光全与景深", "停顿", "快门速度"].map((text, i) => ({ start: i, end: i + 1, text }));
    store.markTranscriptReady(id, store.claimTranscription(id), rows);
    store.saveNote(id, { source, title: "合成原片", summary: "旧摘要",
      cleaned_transcript: [{ ...rows[1], emphasis: ["光全"] }, { ...rows[3], text: "快门", speaker: "甲", translation: "译文" }],
      highlights: [{ start: 1, end: 4, title: "曝光", summary: "原片演示" }] });
    browser = await launchLocalChromium();
    for (const width of [1280, 360]) {
      const mobile = width === 360;
      const page = await browser.newPage({ viewport: { width, height: 760 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(6000);
      await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
      await page.goto(base + "/notes/" + id + "/#t=1,4");
      await page.locator("#reading-personal-input").fill("手写草稿");
      const annotation = page.locator("#reading-playback textarea");
      if (workbench.readingPlayback) {
        await page.locator("#reading-playback summary").click();
        await page.locator("#reading-playback [data-add]").click();
        await annotation.fill("摘记草稿");
      }
      await page.evaluate(() => {
        // Also exercise this contract on branches without the reference and topic tools.
        const clean = document.querySelectorAll("#transcript .transcript-line:not([data-original-row])");
        if (!document.querySelector("[data-original-row]")) {
          document.querySelector("#transcript").open = true;
          for (const line of clean) line.setAttribute("data-referenced", "");
          clean[1].insertAdjacentHTML("beforeend", '<span class="reference-original">原始时间稿 · 快门速度</span>');
          clean.forEach((line, index) => line.insertAdjacentHTML("beforebegin",
            '<p class="transcript-line" data-original-row><span class="time">原片</span>' + (index ? "停顿" : "开场") + '</p>'));
        }
        for (const line of clean) {
          const time = line.querySelector(".time");
          if (time.tagName !== "BUTTON") {
            const button = document.createElement("button");
            button.className = "time";
            button.textContent = time.textContent;
            button.dataset.transcriptPlay = "";
            time.replaceWith(button);
          }
          if (!line.querySelector(".topic-mark")) line.insertAdjacentHTML("beforeend", '<button class="topic-mark">＋ 主题</button>');
        }
        window.preserved = [...document.querySelectorAll("#video, #transcript .time, .topic-mark, [data-original-row], #transcript [lang]")];
        window.before = window.preserved.map(node => node.outerHTML);
        window.active = [...document.querySelectorAll("#transcript [data-referenced]")];
      });
      const comparison = page.locator("#transcript [data-referenced] .reference-original");
      assert.deepEqual(await comparison.allTextContents(), ["原始时间稿 · 快门速度"]);
      const open = page.locator("#revision-open");
      const dialog = page.locator("#note-revision");
      const act = button => mobile ? button.tap() : button.click();
      for (const restore of [false, true]) {
        await act(open);
        if (restore) {
          await dialog.locator("#revision-version").selectOption("0");
          await page.waitForFunction(() => document.querySelector("#revision-summary").readOnly);
        } else {
          await dialog.locator("#revision-summary").fill("新摘要");
          await dialog.locator("#revision-cleaned_transcript-0").fill("光圈与景深");
          await dialog.locator("#revision-cleaned_transcript-1").fill("快门速度");
        }
        assert.ok(await dialog.evaluate(node => node.scrollWidth === node.clientWidth &&
          document.documentElement.scrollWidth === document.documentElement.clientWidth));
        await act(dialog.locator("[type=submit]"));
        await dialog.waitFor({ state: "hidden" });
        assert.deepEqual(await comparison.allTextContents(), [restore ? "原始时间稿 · 快门速度" : "原始时间稿 · 光全与景深"]);
        assert.ok(await comparison.isVisible());
        assert.equal(await page.locator("#reading-personal-input").inputValue(), "手写草稿");
        if (workbench.readingPlayback) assert.equal(await annotation.inputValue(), "摘记草稿");
        assert.ok(await page.evaluate(() => location.hash === "#t=1,4" && document.querySelector("#transcript").open &&
          window.active.every(line => line.isConnected && line.hasAttribute("data-referenced"))));
        assert.ok(await page.evaluate(() => window.preserved.every((node, i) => node.isConnected && node.outerHTML === window.before[i])));
        const lines = await page.locator("#transcript .transcript-line").allTextContents();
        assert.equal(lines.length, 4);
        assert.match(lines[1], restore ? /光全与景深/ : /光圈与景深/);
        assert.match(lines[3], restore ? /甲 快门译文/ : /甲 快门速度译文/);
        assert.equal(await page.locator(".lede").textContent(), restore ? "旧摘要" : "新摘要");
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await tmp.remove();
  }
});
