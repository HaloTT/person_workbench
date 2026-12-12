// Opt in with node --test test/video-batches.browser.mjs on a host with Chromium.
import assert from "node:assert/strict";
import test from "node:test";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { fixture, finished, query, subtitles, syntheticWebm } from "./fixtures/video-batches.mjs";

async function testRecording(page, seconds) {
  const frame = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    canvas.getContext("2d").fillRect(0, 0, 16, 16);
    const data = Promise.withResolvers();
    const encoder = new VideoEncoder({
      output(chunk) {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        data.resolve(Array.from(bytes));
      },
      error: data.reject
    });
    encoder.configure({ codec: "vp8", width: 16, height: 16, framerate: 1, bitrate: 50000 });
    const raw = new VideoFrame(canvas, { timestamp: 0 });
    encoder.encode(raw, { keyFrame: true });
    raw.close();
    await encoder.flush();
    encoder.close();
    return data.promise;
  });
  return { name: "lecture.webm", mimeType: "video/webm",
    buffer: Buffer.from(await syntheticWebm(seconds, new Uint8Array(frame))) };
}

for (const width of [1280, 360]) {
  test("batch recovery in a " + width + "px viewport", { timeout: 120_000 }, async t => {
    const { origin, discovery, calls } = await fixture(t);
    const task = await finished(discovery, discovery.submit(query).id);
    assert.equal(task.completed, 2);
    const mobile = width === 360;
    const browser = await launchLocalChromium();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: mobile,
      isMobile: mobile, reducedMotion: "reduce", locale: "zh-CN" });
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      return url.origin === origin || ["data:", "blob:"].includes(url.protocol) ? route.continue() : route.abort();
    });
    const click = locator => mobile ? locator.tap() : locator.click();
    async function checkLayout(name) {
      const dimensions = await page.evaluate(() => {
        const dialog = document.querySelector("#batch-recovery[open]");
        return [document.documentElement.scrollWidth, dialog && dialog.scrollWidth - dialog.clientWidth];
      });
      assert.ok(dimensions[0] <= width && !dimensions[1], name + " " + dimensions.join(","));
      if (process.env.BATCH_SCREENSHOTS) await page.screenshot({ path: ".workbench/batch-" + width + "-" + name + ".png" });
    }

    await page.goto(origin + "/#history");
    const row = page.locator("[data-discovery-row='1']");
    await row.getByText("部分成功 2/3").waitFor();
    assert.equal(await row.getByText("阅读笔记", { exact: true }).count(), 2);
    assert.equal(await row.getByRole("button", { name: "重试此项" }).count(), 1);
    assert.equal(await row.getByText(/原作 · 合成课程/).count(), 3);
    assert.deepEqual(calls.pages, []);
    assert.deepEqual(calls.folders, []);
    await row.scrollIntoViewIfNeeded();
    await checkLayout("history");
    await click(page.locator(".wb-settings-toggle"));
    await click(page.locator("#wb-settings input[value=dark]"));
    await page.locator("html[data-wb-theme=dark]").waitFor();
    await click(page.getByLabel("关闭设置"));
    const supply = row.getByText("补交字幕或录播");
    if (mobile) await click(supply);
    else {
      await supply.focus();
      await page.keyboard.press("Enter");
    }
    const dialog = page.locator("#batch-recovery");
    await dialog.waitFor();
    const confirm = page.locator("#recovery-confirmed");
    const send = page.locator("#recovery-submit");
    const file = page.locator("#recovery-file");
    const chooseSubs = text => file.setInputFiles({ name: "lecture.srt", mimeType: "text/plain", buffer: Buffer.from(text) });
    await chooseSubs(subtitles.replace("01,200", "09,200"));
    await page.locator("#recovery-detail").waitFor();
    assert.equal(await send.isDisabled(), true);
    assert.equal(await page.locator("#recovery-duration").inputValue(), "2");
    await click(confirm);
    await click(send);
    await page.locator("#recovery-notice").filter({ hasText: "不能超出" }).waitFor();
    await checkLayout("invalid");
    await chooseSubs(subtitles);
    await page.locator("#recovery-detail").filter({ hasText: "01,200" }).waitFor();
    await click(confirm);
    await click(send);
    await dialog.waitFor({ state: "hidden" });
    await row.getByText("已完成 3/3").waitFor();
    assert.deepEqual(calls.summaries, ["101", "103", "102"]);

    if (mobile) await click(page.locator(".rail-toggle"));
    await click(page.locator("a[href='/#batches']"));
    await click(page.locator("#batch-preview button"));
    await page.locator("#batch-more").waitFor();
    await click(page.locator("#batch-options label").first());
    await click(page.locator("#batch-more"));
    await page.locator("#batch-options label").nth(2).waitFor();
    assert.equal(await page.locator("#batch-options input:checked").count(), 1);
    await click(page.locator("#batch-cancel"));
    await page.locator("#batch-folder").fill("合成收藏夹");
    await click(page.locator("#batch-preview button"));
    await click(page.locator("#batch-confirm"));
    await page.locator("#batch-options label").nth(3).waitFor();
    await click(page.locator("#batch-all"));
    await click(page.locator("#batch-options label").last());
    await checkLayout("preview");
    const accepted = page.waitForResponse(response => response.url() === origin + "/api/favorite-batches/submit");
    await click(page.locator("#batch-submit"));
    const receipt = await accepted;
    assert.equal(receipt.status(), 202);
    const batch = await receipt.json();
    assert.equal(batch.total, 3);
    const record = page.locator("#batch-records details").first();
    await record.locator("summary").filter({ hasText: "部分成功 2/3" }).waitFor({ timeout: 30_000 }).catch(error => {
      t.diagnostic(JSON.stringify({ result: discovery.get(batch.id), errors }));
      throw error;
    });
    if (!await record.evaluate(node => node.open)) await click(record.locator("summary"));
    assert.deepEqual(calls.folders, ["合成收藏夹"]);
    assert.equal(calls.sources.includes("204"), false);
    await click(record.getByText("重试此项"));
    await record.locator("summary").filter({ hasText: "处理中" }).waitFor();
    await record.locator("summary").filter({ hasText: "部分成功 2/3" }).waitFor();
    assert.equal(calls.transcripts.filter(id => id === "201").length, 1);
    assert.equal(calls.transcripts.filter(id => id === "202").length, 2);
    await click(record.getByText("补交字幕或录播"));
    await file.setInputFiles(await testRecording(page, 5));
    await page.locator("#recovery-detail").filter({ hasText: "与原作不符" }).waitFor();
    await click(confirm);
    assert.equal(await send.isDisabled(), true);
    await file.setInputFiles(await testRecording(page, 2));
    await page.waitForFunction(() => {
      const video = document.querySelector("#recovery-video");
      return video.error || video.readyState >= 2;
    });
    assert.equal(await page.locator("#recovery-video").evaluate(video => video.error?.message), undefined);
    await page.locator("#recovery-detail").filter({ hasText: "2.00 秒" }).waitFor();
    await click(confirm);
    assert.equal(await page.locator("#recovery-notice").isVisible(), false);
    assert.equal(await send.isEnabled(), true);
    await checkLayout("recording");
    await click(send);
    await dialog.waitFor({ state: "hidden" });
    await record.locator("summary").filter({ hasText: "已完成 3/3" }).waitFor();
    await checkLayout("done");
    await page.reload();
    await page.locator("#batches").scrollIntoViewIfNeeded();
    await record.locator("summary").filter({ hasText: "已完成 3/3" }).waitFor();
    assert.equal(calls.folders.length, 1);
    assert.equal(calls.pages.length, 2);
    assert.deepEqual(errors, []);
  });
}
