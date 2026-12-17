import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { makeUploadRendition } from "../src/submissions/upload-rendition.mjs";
import { cutRanges } from "../src/submissions/upload-cuts.mjs";
import { summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";

const rows = ["是三次", "说错了，是五次", "点个关注", "先画圆", "外卖到了", "先画圆", "请关注，但只在周三练习", "最后填色"]
  .map((text, i) => ({ start: i, end: i + 1, text }));
const cuts = [
  { row: 1, reason: "mistake", evidence_row: 2 },
  { row: 3, reason: "promotion", evidence_row: 0 },
  { row: 5, reason: "unrelated", evidence_row: 0 },
  { row: 6, reason: "repeat", evidence_row: 4 },
  { row: 7, reason: "promotion", evidence_row: 0 }
];
function generate(prompt, schema) {
  assert.ok(schema.properties.cuts);
  assert.match(prompt, /保留完整有效信息/);
  return { title: "合成练习", summary: "每周三练习五次。", tags: [], cuts,
    cleaned_rows: rows.map((line, i) => ({ row: i + 1, text: [0, 2, 4, 5].includes(i) ? "" : line.text })),
    highlights: [2, 8].map(row => ({ first_row: row, last_row: row, title: rows[row-1].text, summary: "练习" })),
    transcript: [{ heading: "练习", text: "先画圆再填色。" }] };
}
const summarize = (input, options) => summarizeWithCodex(input, { ...options, generate });
test("only explicit supported whole-row edits remove speech, retaining examples, mixed lines and gaps", async () => {
  const input = { source: { platform: "upload" }, transcript: rows };
  const note = await summarize(input);
  assert.deepEqual(note.cut_rows, [1,3,5,6]);
  assert.deepEqual(cutRanges(rows, note.cut_rows, note.cleaned_transcript),
    [{ start: 0, end: 1 }, { start: 2, end: 3 }, { start: 4, end: 6 }]);
  assert.deepEqual(cutRanges(rows, [2,4,7,8], note.cleaned_transcript), []);
  const unsupported = await summarizeWithCodex(input, { generate: (...args) => ({
    ...generate(...args), cuts: [{ row: 1, reason: "mistake", evidence_row: 3 }, { row: 6, reason: "repeat", evidence_row: 500 }]
  }) });
  assert.equal(unsupported.cut_rows, undefined);
});

const ffmpeg = process.env.WORKBENCH_FFMPEG;
const channel = process.env.WORKBENCH_TEST_BROWSER;

test("1 fps audio and video are trimmed on the same clock", { skip: !ffmpeg }, async t => {
  const dir = await mkdtempDisposable(join(tmpdir(), "one-fps-"));
  t.after(() => dir.remove());
  const input = join(dir.path, "input.mp4");
  const output = join(dir.path, "output.mp4");
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=1",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "8", "-c:v", "libx264", "-c:a", "aac", input]);
  const result = await makeUploadRendition(input, output, { cuts: [{ start: 0, end: 1.25 }, { start: 3.48, end: 5.43 }] });
  assert.ok(Math.abs(result.duration - 4.8) < 0.12);
  execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
});

test("upload, real cut, signed ranges, interrupted browser download and local playback", {
  skip: !channel || !ffmpeg, timeout: 90000
}, async t => {
  const { chromium } = await import("playwright-core");
  const dir = await mkdtempDisposable(join(tmpdir(), "workbench-cut-"));
  const store = openStore(join(dir.path, "workbench.sqlite"));
  const workbench = createWorkbench({ dataDirectory: dir.path, store, makeUploadRendition, autoSummarizeUploads: true,
    transcribe: async () => rows, summarize });
  const readingLinks = createReadingLinks({ secret: "b".repeat(64), baseUrl: "https://notes.example" });
  const server = createWebServer({ workbench, dataDirectory: dir.path, readingLinks });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({ channel, headless: true });
  t.after(async () => {
    await browser.close();
    server.close();
    await workbench.close();
    await dir.remove();
  });
  const file = join(dir.path, "sample.mp4");
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=20,noise=alls=60:allf=t",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=48000", "-t", "8", "-c:v", "libx264",
    "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", file]);
  const response = await fetch(base + "/api/upload?name=demo.mp4", { method: "POST",
    headers: { "Content-Type": "application/octet-stream" }, body: await readFile(file) });
  const { task_id: id } = await response.json();
  assert.ok(id);
  for (let i = 0; i < 250 && store.findById(id)?.status !== "complete"; i++) await sleep(100);
  const task = store.findById(id);
  assert.equal(task.status, "complete", JSON.stringify(task.error));
  const cut = task.note.fine_cut;
  assert.ok(cut && Math.abs(cut.duration - 4) < 0.1, JSON.stringify(cut));
  assert.ok(cut.size > 1048576, String(cut.size));
  const url = new URL(readingLinks.urlFor(id));
  const signed = base + url.pathname + "video" + url.search + "&cut=1";
  const headers = { "x-forwarded-host": "notes.example", Range: "bytes=4-7" };
  assert.equal((await fetch(signed.split("?")[0] + "?cut=1", { headers })).status, 403);
  const range = await fetch(signed, { headers });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "ftyp");
  for (const width of [1280, 360]) {
    const mobile = width === 360;
    const page = await browser.newPage({ viewport: { width, height: 790 }, isMobile: mobile, hasTouch: mobile,
      colorScheme: mobile ? "dark" : "light", reducedMotion: "reduce",
      extraHTTPHeaders: mobile ? { "x-forwarded-host": "notes.example" } : {} });
    page.setDefaultTimeout(6000);
    page.on("pageerror", err => console.error(err.message));
    const click = selector => mobile ? page.tap(selector) : page.click(selector);
    const requests = [];
    const videoRequests = [];
    let interrupt = true;
    await page.route(/\/(uploads\/|results\/.*\/video)/, async route => {
      const request = route.request();
      videoRequests.push([request.resourceType(), request.url().includes("cut=1"), request.headers().range]);
      if (mobile) assert.match(request.url(), /\/results\/.*\/video\?/);
      if (request.resourceType() === "fetch") {
        const headers = request.headers();
        assert.equal(headers.skip_zrok_interstitial, "1");
        requests.push(headers.range);
        if (interrupt && requests.length === 2) return route.abort();
      }
      return route.continue();
    });
    await page.goto(base + (mobile ? url.pathname + url.search : "/notes/" + id + "/"));
    assert.equal(await page.getAttribute("#cutMode", "aria-pressed"), "true");
    if (mobile) await click("#cacheDownload");
    else {
      await page.waitForSelector("#cacheDownload:enabled");
      await page.focus("#cacheDownload");
      await page.keyboard.press("Enter");
    }
    await page.waitForFunction(() => document.querySelector("#cacheDownload").textContent === "继续下载");
    interrupt = false;
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#cacheDownload").textContent === "继续下载");
    await click("#cacheDownload");
    await page.waitForFunction(() => document.querySelector("#video").src.startsWith("blob:"));
    assert.equal(requests[1], requests[2]);
    assert.equal(requests.filter(r => r.startsWith("bytes=0-")).length, 1);
    const count = videoRequests.length;
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#video").src.startsWith("blob:"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.context().setOffline(true);
    await click("#playToggle");
    await page.waitForFunction(() => document.querySelector("#video").currentTime > 1.2);
    assert.ok(await page.evaluate(() => document.querySelector("#player").originalTime() > 3));
    await page.waitForFunction(() => document.querySelector("#video").ended);
    await click("button.segment:first-of-type");
    await page.waitForFunction(() => document.querySelector("#video").currentTime >= 3 && !document.querySelector("#video").paused);
    assert.match(await page.getAttribute("#video", "src"), /^blob:/);
    await page.waitForFunction(() => document.querySelector("#video").paused);
    assert.deepEqual(videoRequests.slice(count), []);
    await page.context().setOffline(false);
    await click("#cacheClear");
    await page.waitForFunction(() => !document.querySelector("#video").src.startsWith("blob:"));
    await page.evaluate(() => { document.querySelector("#playerOptions").open = true; });
    await click("#fullMode");
    await click("#cacheDownload");
    await page.waitForFunction(() => document.querySelector("#video").src.startsWith("blob:"));
    await click("button.segment:first-of-type");
    await page.waitForFunction(() => document.querySelector("#video").currentTime >= 7);
    await page.waitForFunction(() => document.querySelector("#video").paused);
    await page.evaluate(() => { document.querySelector("#playerOptions").open = true; });
    await click("#fullMode");
    assert.equal(await page.getAttribute("#fullMode", "aria-pressed"), "true");
    await page.close();
  }
  const native = await browser.newPage({ javaScriptEnabled: false });
  await native.goto(base + "/notes/" + id + "/");
  await native.locator("noscript video").evaluate(video => video.play());
  await sleep(500);
  assert.ok(await native.locator("noscript video").evaluate(video => !video.paused && video.currentTime > 0.1));
  await native.close();
});
