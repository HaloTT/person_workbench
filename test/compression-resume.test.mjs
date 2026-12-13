import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { compressionKey } from "../src/entries/web/compression-cache.js";

test("checkpoints require matching video content and settings", async () => {
  const key = (middle, speed) => compressionKey(new File(["a", middle, "z"], "same.mp4"), [speed], () => {});
  assert.equal(await key("b", 1), await key("b", 1));
  assert.notEqual(await key("b", 1), await key("c", 1));
  assert.notEqual(await key("b", 1), await key("b", 2));
});

const channel = process.env.WORKBENCH_TEST_BROWSER;
const ffmpeg = process.env.WORKBENCH_FFMPEG;
test("resume a real compression after losing the tab and after a sleeping worker fails", {
  skip: !channel || !ffmpeg, timeout: 120_000,
}, async t => {
  const { chromium } = await import("playwright-core");
  const dir = await mkdtempDisposable(join(tmpdir(), "compression-"));
  t.after(() => dir.remove());
  const file = join(dir.path, "sample.mp4");
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=480x270:r=25",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=48000", "-t", "69.6", "-c:v", "libx264",
    "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", file]);
  let received = 0;
  const server = createWebServer({ dataDirectory: dir.path, workbench: {
    async submitUpload() {
      received++;
      return { task_id: "local-test", status: "queued" };
    },
  } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const url = "http://127.0.0.1:" + server.address().port;
  for (const width of [1280, 360]) {
    const mobile = width === 360;
    const page = await browser.newPage({ viewport: { width, height: 790 }, hasTouch: mobile,
      colorScheme: mobile ? "dark" : "light", reducedMotion: "reduce" });
    page.setDefaultTimeout(10000);
    await page.addInitScript(denied => {
      window.locks = { requests: 0, releases: 0 };
      Object.defineProperty(navigator, "wakeLock", { value: { async request() {
        window.locks.requests++;
        if (denied) throw new Error("denied");
        return Object.assign(new EventTarget(), { async release() { window.locks.releases++; } });
      } } });
      window.saved = [];
      window.mergeLabels = new Set();
      window.Worker = class extends Worker {
        constructor(...args) {
          super(...args);
          this.addEventListener("message", event => {
            if (event.data.progress > 0.9 && event.data.progress < 1) {
              window.mergeLabels.add(document.querySelector("#upload-compression-saved").textContent);
            }
            if (event.data.saved === undefined) return;
            window.saved.push(event.data.saved);
            if (event.data.saved === event.data.count && !window.stuck && denied) {
              window.stuck = true;
              this.terminate();
            }
            if (event.data.saved !== 1 && event.data.saved !== 2) return;
            if (!sessionStorage.interrupted) {
              sessionStorage.interrupted = "yes";
              this.terminate();
            } else if (!sessionStorage.slept) {
              sessionStorage.slept = "yes";
              Object.defineProperty(document, "hidden", { value: true, configurable: true });
              document.dispatchEvent(new Event("visibilitychange"));
              this.terminate();
              this.dispatchEvent(new ErrorEvent("error"));
              setTimeout(() => {
                delete document.hidden;
                document.dispatchEvent(new Event("visibilitychange"));
              }, 100);
            }
          });
        }
      };
    }, mobile);
    const click = selector => mobile ? page.tap(selector) : page.click(selector);
    async function select() {
      if (mobile) await click("#mobile-submission");
      else await page.keyboard.press("Control+k");
      await click(".command-upload");
      await page.setInputFiles("#file-input", file);
      await click("#upload-compression-open");
      await page.waitForFunction(() => !document.querySelector("#upload-frame-rate").disabled);
    }
    await page.goto(url);
    await select();
    await page.selectOption("#upload-frame-rate", "12");
    await click("#upload-compress-only");
    await page.waitForFunction(() => window.saved.includes(1));
    assert.match(await page.innerText("#upload-compression-screen"), mobile ? /无法自动防息屏/ : /已开启防息屏/);
    await page.reload();
    await select();
    assert.equal(await page.inputValue("#upload-frame-rate"), "12");
    await click(mobile ? "#upload-compress-submit" : "#upload-compress-only");
    if (mobile) {
      await page.waitForFunction(() => window.stuck);
      await page.evaluate(() => {
        const now = performance.now.bind(performance);
        performance.now = () => now() + 120_000;
      });
      await page.waitForFunction(() => window.saved.filter(n => n === 3).length === 2);
    }
    await page.waitForFunction(text => document.querySelector("#upload-message").textContent.includes(text),
      mobile ? "视频已接收" : "压缩完成");
    assert.equal(received, mobile ? 1 : 0);
    // The second encoder may already have committed its piece before the
    // browser delivers the first worker's notification.
    const saved = await page.evaluate(() => window.saved);
    assert.ok([1, 2].includes(saved[0]));
    assert.deepEqual(saved, [saved[0], ...Array.from({ length: 4 - saved[0] }, (_, i) => i + saved[0]),
      ...(mobile ? [3] : [])]);
    const labels = await page.evaluate(() => [...window.mergeLabels]);
    assert.ok(labels.length >= 3, JSON.stringify(labels));
    assert.deepEqual(await page.evaluate(() => window.locks), { requests: 2, releases: mobile ? 0 : 2 });
    assert.equal(await page.evaluate(() => [document.documentElement, document.querySelector("#submission-panel")]
      .every(el => el.scrollWidth <= el.clientWidth)), true);
    const download = page.waitForEvent("download");
    await click("#upload-compressed-download");
    const output = await (await download).path();
    execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
    const duration = await page.evaluate(async () => {
      const video = document.createElement("video");
      video.src = document.querySelector("#upload-compressed-download").href;
      await new Promise((resolve, reject) => { video.onloadedmetadata = resolve; video.onerror = reject; });
      return video.duration;
    });
    assert.ok(Math.abs(duration - 69.6) < 0.1, String(duration));
    await page.reload();
    await page.waitForFunction(() => !document.querySelector("#upload-compressed-result").hidden);
    assert.equal(await page.evaluate(async () => (await import("/compression-cache.js")).latestCompression()), undefined);
    await select();
    await page.selectOption("#upload-frame-rate", "15");
    await click("#upload-compress-only");
    await click("#upload-compression-cancel");
    await page.waitForFunction(() => document.querySelector("#upload-message").textContent.includes("已取消"));
    assert.deepEqual(await page.evaluate(() => window.locks), { requests: 1, releases: mobile ? 0 : 1 });
    await page.close();
  }
});

test("long mono-only and parallel video conversions produce decodable batches across AAC boundaries", {
  skip: !channel || !ffmpeg, timeout: 90_000,
}, async t => {
  const { chromium } = await import("playwright-core");
  const dir = await mkdtempDisposable(join(tmpdir(), "compression-aac-"));
  t.after(() => dir.remove());
  const file = join(dir.path, "stereo.mp4");
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90:r=12",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=44100", "-t", "335", "-c:v", "libx264",
    "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", file]);
  const server = createWebServer({ dataDirectory: dir.path, workbench: {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.states = [];
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", ({ data }) => {
          if (data.merge?.batchNumbers) window.states.push(data.merge);
        });
      }
    };
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.keyboard.press("Control+k");
  await page.click(".command-upload");
  await page.setInputFiles("#file-input", file);
  await page.click("#upload-compression-open");
  await page.check("#upload-mono");
  await page.click("#upload-compress-only");
  await page.waitForFunction(() => document.querySelector("#upload-compression-progress").hidden);
  assert.match(await page.innerText("#upload-message"), /压缩完成/);
  const download = page.waitForEvent("download");
  await page.click("#upload-compressed-download");
  const output = await (await download).path();
  execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
  await page.evaluate(() => { window.states = []; });
  await page.selectOption("#upload-frame-rate", "8");
  await page.click("#upload-compress-only");
  await page.waitForFunction(() => document.querySelector("#upload-compression-progress").hidden);
  assert.match(await page.innerText("#upload-message"), /压缩完成/);
  const states = await page.evaluate(() => window.states);
  assert.ok(states.some(s => s.active === 2 && s.batchNumbers.length > 0));
  assert.equal(states.at(-1).saved, 12);
  assert.equal(states.at(-1).batches, 2);
  const secondDownload = page.waitForEvent("download");
  await page.click("#upload-compressed-download");
  const combined = await (await secondDownload).path();
  execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", combined, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
});
