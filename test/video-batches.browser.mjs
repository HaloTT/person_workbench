// Opt in with node --test test/video-batches.browser.mjs on a host with Chromium.
// BATCH_ACCEPTANCE_ROOT can point at a combined checkout with the task board.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { fixture, finished, item, query, subtitles } from "./fixtures/video-batches.mjs";

const target = process.env.BATCH_ACCEPTANCE_ROOT;
const sources = target ? pathToFileURL(join(target, "src/")) : undefined;
// Use the same Mediabunny installation for the test file and the server's duration check.
const { syntheticWebm } = await import(sources ? new URL("../test/fixtures/video-batches.mjs", sources) : "./fixtures/video-batches.mjs");

function addLaterVideos(store, count, offset = 0) {
  for (let i = offset; i < offset + count; i++) {
    const source = { platform: "douyin", id: String(9000 + i), title: "合成分页 " + i, url: "https://example.test/video/" + i };
    const { id } = store.registerSource(source.url, source);
    store.markTranscriptReady(id, store.claimTranscription(id), [{ start: 0, end: 1, text: "合成时间稿" }]);
    store.saveNote(id, { source, title: source.title, summary: "合成摘要", highlights: [] });
  }
}

async function checkBoard(origin, task, completed, total) {
  const filter = completed === 3 ? "all" : "pending";
  const response = await fetch(origin + "/api/task-board?filter=" + filter + "&current=" + task.id + "&search=" + task.id);
  assert.equal(response.status, 200);
  const board = await response.json();
  const shown = board.history.find(row => row.discovery?.id === task.id)?.discovery;
  assert.equal(board.stats.total, total);
  assert.equal(board.stats.complete, total - (3 - completed));
  assert.equal(board.current.completed, completed);
  assert.equal(board.current.total, 3);
  assert.equal(shown?.notes.length, 3, "Keep successful items in the original order for recovery");
  assert.deepEqual(shown.notes.map(note => note.original), task.notes.map(note => note.original));
  if (completed < 3) {
    assert.equal(shown.notes[1].failure_stage, "transcript");
    assert.ok(board.pending.some(row => row.discovery?.id === task.id));
  } else {
    assert.equal(board.pendingCount, 0);
    assert.equal(board.runningCount, 0);
    assert.ok(shown.notes.every(note => note.note_id));
  }
  return board;
}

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
  for (const single of [true, false]) {
    const scenario = single ? "deduplicated note" : "multi-video search during a competing refresh";
    test("stale pending card focuses the completed " + scenario + " at " + width + "px", { timeout: 60_000 }, async t => {
      const browser = await launchLocalChromium();
      t.after(() => browser.close());
      const { origin, workbench, discovery, store } = await fixture(t, { sources, inMemory: true });
      if (!target && !workbench.taskBoard) return t.skip("Requires a checkout with the task board");
      const start = single ? discovery.submitLink(item("102").url) : discovery.submit(query);
      const initial = await finished(discovery, start.id);
      const index = single ? 0 : 1;
      assert.equal(initial.completed, single ? 0 : 2);
      assert.ok(initial.notes[index].error);
      addLaterVideos(store, 51);

      const mobile = width === 360;
      const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: mobile, isMobile: mobile,
        reducedMotion: "reduce", locale: "zh-CN" });
      page.setDefaultTimeout(15_000);
      await page.clock.install();
      const errors = [], filters = [];
      page.on("pageerror", error => errors.push(error.message));
      const boardRequest = request => new URL(request.url()).pathname === "/api/task-board";
      const focusRequest = request => boardRequest(request) && new URL(request.url()).searchParams.get("search") === String(start.id);
      const release = Promise.withResolvers();
      await page.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (focusRequest(request)) {
          filters.push(url.searchParams.get("filter"));
          if (!single && filters.length === 1) await release.promise;
        }
        return route.continue();
      });
      await page.goto(origin + "/");
      const pending = page.locator("#pending-tasks .task-inbox").filter({ hasText: initial.query });
      await pending.waitFor();
      assert.equal(await page.locator("#tasks [data-discovery-row]").count(), 0);

      // Finish the failed item in another session while this tab still shows its pending card.
      const other = await browser.newContext();
      const response = await other.request.post(origin + "/api/video-discoveries/" + start.id + "/items/" + (index + 1) + "/subtitles", {
        data: { original: initial.notes[index].original, confirmed: true, duration_seconds: 2, subtitles }
      });
      assert.equal(response.status(), 202);
      const result = await finished(discovery, start.id);
      assert.equal(result.completed, single ? 1 : 3);
      const note = result.notes[index].note_id;
      assert.ok(note);
      assert.ok(await pending.isVisible());

      const loaded = page.waitForResponse(focusRequest);
      try {
        const button = pending.getByRole("button");
        const started = page.waitForRequest(focusRequest);
        if (mobile) await button.tap(); else await button.click();
        await started;
        // The newer request must carry the same search ID even before the click request returns.
        if (!single) await page.evaluate(() => document.dispatchEvent(new Event("workbench:home")));
        await loaded;
      } finally {
        release.resolve();
      }
      const board = await (await loaded).json();
      assert.deepEqual(filters, single ? ["pending"] : ["pending", "pending"]);
      assert.equal(board.filter, "all");
      assert.equal(board.page, 3);
      assert.equal(board.current.id, start.id);
      assert.equal(board.current.completed, result.completed);
      assert.equal(board.pendingCount, 0);

      const row = page.locator(single ? '#tasks [data-note-task="' + note + '"]' : '#tasks [data-discovery-row="' + start.id + '"]');
      await row.waitFor();
      assert.equal(await row.evaluate(node => node === document.activeElement), true);
      assert.equal(new URL(page.url()).hash, "#history");
      assert.equal(new URL(page.url()).searchParams.get("page"), "3");
      assert.equal(new URL(page.url()).searchParams.has("tasks"), false);
      assert.equal(await page.locator("#task-filters [data-filter=all]").getAttribute("aria-pressed"), "true");
      if (single) assert.equal(await page.locator("#tasks [data-discovery-row]").count(), 0);
      const reading = origin + "/notes/" + note + "/";
      assert.equal(await row.locator('a[href="' + reading + '"]').count(), 1);
      assert.equal(await row.locator('a[href^="' + origin + '/notes/"]').count(), result.completed);
      assert.equal((await other.request.get(reading)).status(), 200);
      assert.ok(await row.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.top < innerHeight && rect.bottom > 0 && document.documentElement.scrollWidth <= innerWidth;
      }));

      // Force a real list rebuild on the next automatic poll, then check the replacement row.
      addLaterVideos(store, 1, 51);
      const refreshed = page.waitForResponse(response => boardRequest(response) && !focusRequest(response));
      await page.clock.fastForward(17_000);
      const next = await (await refreshed).json();
      assert.equal(next.total, board.total + 1);
      await page.waitForFunction(count => document.querySelector("#history-total").textContent.includes(String(count)), next.total);
      assert.equal(await row.evaluate(node => node === document.activeElement), true, "Keep focus after polling");
      assert.deepEqual(errors, []);
    });
  }

  test("favorite batches follow search availability at " + width + "px", { timeout: 60_000 }, async t => {
    const browser = await launchLocalChromium();
    t.after(() => browser.close());
    const mobile = width === 360;
    // Exercise both reasons an older instance may have no discovery routes.
    const { origin, workbench, calls } = await fixture(t, { sources, inMemory: true,
      enableDiscovery: mobile, withoutSummary: mobile });
    assert.ok(!workbench.videoDiscovery);
    const board = typeof workbench.taskBoard === "function";
    const path = board ? "/api/task-board" : "/api/tasks";
    const inactive = await (await fetch(origin + path)).json();
    if (board) assert.equal(inactive.searchEnabled, false);
    else assert.equal(inactive.discoveries, undefined);
    const active = board ? { ...inactive, searchEnabled: true } : { ...inactive, discoveries: [] };
    const page = await browser.newPage({ viewport: { width, height: 820 }, isMobile: mobile,
      hasTouch: mobile, reducedMotion: "reduce", locale: "zh-CN" });
    await page.clock.install();
    const errors = [], requests = [];
    page.on("pageerror", error => errors.push(error.message));
    let enabled = false;
    const initial = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    t.after(() => { initial.resolve(); delayed.resolve(); });
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === path) {
        await initial.promise;
        return route.fulfill({ json: enabled ? active : inactive });
      }
      if (!url.pathname.startsWith("/api/favorite-batches")) return route.continue();
      requests.push(url.pathname);
      if (!enabled) return route.fulfill({ status: 404, json: { error: "不可用" } });
      if (url.pathname.endsWith("/preview")) {
        await delayed.promise;
        return route.fulfill({ json: { preview: "stale", title: "过期预览", items: [] } });
      }
      return route.fulfill({ json: { batches: [
        { id: 1, created_at: 1, title: "合成记录", status: "running", notes: [{ title: "合成视频" }] }
      ] } });
    });
    const click = locator => mobile ? locator.tap() : locator.click();
    const section = page.locator("#batches");
    async function checkVisibility(visible) {
      for (const id of ["batch-link", "batches"]) {
        assert.equal(await page.locator("#" + id).evaluate(node => node.hidden), !visible);
      }
      assert.equal(await section.isVisible(), visible);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    async function switchSearch(value) {
      enabled = value;
      const loaded = page.waitForResponse(response => new URL(response.url()).pathname === path);
      await click(page.locator("#refresh"));
      await loaded;
      await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
      await checkVisibility(enabled);
    }

    await page.goto(origin + "/#batches");
    await page.waitForFunction(() => document.querySelector("#refresh").disabled);
    await checkVisibility(false);
    initial.resolve();
    await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
    await checkVisibility(false);
    await page.evaluate(() => {
      document.querySelector("#batch-refresh").click();
      document.querySelector("#batch-preview").requestSubmit();
    });
    await switchSearch(false);
    assert.deepEqual(requests, []);
    await switchSearch(true);
    const record = page.locator("#batch-records summary");
    await record.waitFor();
    assert.ok(await section.evaluate(node => node.getBoundingClientRect().top < innerHeight));
    await switchSearch(true);
    assert.deepEqual(requests, ["/api/favorite-batches"]);
    const preview = page.locator("#batch-preview button");
    const started = page.waitForRequest("**/api/favorite-batches/preview");
    await click(preview);
    await started;
    const cancelled = page.waitForEvent("requestfailed", request => request.url().endsWith("/preview"));
    await switchSearch(false);
    await cancelled;
    delayed.resolve();
    await page.clock.fastForward(3000);
    assert.equal(await record.count(), 0);
    assert.deepEqual(requests, ["/api/favorite-batches", "/api/favorite-batches/preview"]);
    await switchSearch(true);
    await record.waitFor();
    assert.equal(await preview.isEnabled(), true);
    assert.equal(await page.locator("#batch-choice").isHidden(), true);
    assert.deepEqual(requests.slice(2), ["/api/favorite-batches"]);
    assert.deepEqual(calls.pages, []);
    assert.deepEqual(calls.folders, []);
    assert.deepEqual(errors, []);
  });

  test("batch recovery in a " + width + "px viewport", { timeout: 180_000 }, async t => {
    const browser = await launchLocalChromium();
    t.after(() => browser.close());
    const { origin, discovery, calls, workbench, store, root } = await fixture(t, { sources, inMemory: true });
    const boardEnabled = typeof workbench.taskBoard === "function";
    if (target) assert.ok(boardEnabled, "The selected checkout must include /api/task-board");
    const task = await finished(discovery, discovery.submit(query).id);
    assert.equal(task.completed, 2);
    if (boardEnabled) {
      addLaterVideos(store, 51);
      await checkBoard(origin, task, 2, 54);
    }
    const mobile = width === 360;
    // A wiring regression must not launch the real CLI or an account browser.
    for (const key of ["WORKBENCH_DOUYIN_CLI", "WORKBENCH_BROWSER_PATH"]) {
      const prior = process.env[key];
      process.env[key] = join(root, "no-private-account-access");
      t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    }
    const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: mobile,
      isMobile: mobile, reducedMotion: "reduce", locale: "zh-CN" });
    page.setDefaultTimeout(30_000);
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
      if (process.env.BATCH_SCREENSHOTS) {
        const prefix = boardEnabled ? "batch-board-" : "batch-";
        await page.screenshot({ path: ".workbench/" + prefix + width + "-" + name + ".png" });
      }
    }

    await page.goto(origin + (boardEnabled ? "/" : "/#history"));
    const row = page.locator("#tasks [data-discovery-row='" + task.id + "']");
    if (boardEnabled) {
      const pending = page.locator("#pending-tasks .task").filter({ hasText: query });
      await pending.waitFor();
      assert.equal(await row.count(), 0, "Earlier searches should be beyond page one");
      const focused = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === "/api/task-board" && url.searchParams.get("search") === String(task.id);
      });
      await click(pending.getByRole("button"));
      assert.equal((await (await focused).json()).filter, "pending");
    }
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
    if (boardEnabled) {
      assert.equal((await finished(discovery, task.id)).completed, 3);
      await page.locator("#pending-count").filter({ hasText: /^0$/u }).waitFor();
      const finishedBoard = await checkBoard(origin, task, 3, 54);
      assert.equal(finishedBoard.page, 3);
      await click(page.locator("#task-filters [data-filter=all]"));
      await page.locator("#history-page").filter({ hasText: "1 / 3" }).waitFor();
      for (const n of [2, 3]) {
        await click(page.locator("#history-next"));
        await page.locator("#history-page").filter({ hasText: n + " / 3" }).waitFor();
      }
      await page.reload();
      await page.locator("#history-page").filter({ hasText: "3 / 3" }).waitFor();
    }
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
    if (boardEnabled) await checkBoard(origin, batch, 2, 57);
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
    if (boardEnabled) {
      const board = await checkBoard(origin, batch, 3, 57);
      assert.equal(board.stats.upload, 1);
      assert.equal(board.stats.douyin, 56);
      t.diagnostic("Task board: 51 later videos, pending search, page 3, recovered upload, 57/57 complete.");
    }
    await checkLayout("done");
    await page.goto("about:blank");
    await page.goto(origin + "/#batches");
    await record.locator("summary").filter({ hasText: "已完成 3/3" }).waitFor();
    assert.ok(await page.locator("#batches").evaluate(node => {
      const rect = node.getBoundingClientRect();
      return rect.top < innerHeight && rect.bottom > 0;
    }), "Direct links should reveal the section after rendering task history");
    assert.equal(calls.folders.length, 1);
    assert.equal(calls.pages.length, 2);
    assert.deepEqual(errors, []);
  });
}
