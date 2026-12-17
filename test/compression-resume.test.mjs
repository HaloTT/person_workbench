import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { makeUploadRendition } from "../src/submissions/upload-rendition.mjs";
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
    await page.selectOption("#upload-frame-rate", "1");
    await click("#upload-compress-only");
    await page.waitForFunction(() => window.saved.includes(1));
    assert.match(await page.innerText("#upload-compression-screen"), mobile ? /无法自动防息屏/ : /已开启防息屏/);
    await page.reload();
    await select();
    assert.equal(await page.inputValue("#upload-frame-rate"), "1");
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
    const probe = process.env.WORKBENCH_FFPROBE || join(dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    const frames = execFileSync(probe, ["-v", "error", "-select_streams", "v:0", "-count_packets",
      "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", output]);
    assert.equal(Number(frames), 70);
    await makeUploadRendition(output, join(dir.path, "archive.mp4"));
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

test("a mono batch with no source audio keeps the video and sound on their original timeline", {
  skip: !channel || !ffmpeg, timeout: 90_000,
}, async t => {
  await checkMono(t, false);
});

test("mono preserves sound on both sides of a gap that spans an entire batch", {
  skip: !channel || !ffmpeg, timeout: 90_000,
}, async t => {
  await checkMono(t, false, true);
});

test("a silent native AAC encoder is replaced on retry even when it advertises support", {
  skip: !channel || !ffmpeg, timeout: 90_000,
}, async t => {
  await checkMono(t, true);
});

async function checkMono(t, stall, gap = false) {
  const { chromium } = await import("playwright-core");
  const dir = await mkdtempDisposable(join(tmpdir(), "mono-batches-"));
  t.after(() => dir.remove());
  const file = join(dir.path, "recording.mp4");
  const seconds = stall ? 38 : gap ? 625 : 311;
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "color=s=160x90:r=12:d=" + seconds,
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=44100:d=" + (stall || gap ? seconds : 300),
    ...(gap ? ["-af", "aselect='not(between(t,295,605))'"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", file]);
  const server = createWebServer({ dataDirectory: dir.path, workbench: {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: stall ? 360 : 1280, height: 790 }, hasTouch: stall });
  let fallback = false;
  if (stall) {
    page.on("request", request => { if (request.url().endsWith("/upload-aac-encoder.js")) fallback = true; });
    await page.route("**/upload-compression-worker.js", async route => {
      const response = await route.fetch();
      const unsupported = `self.AudioEncoder = class extends EventTarget {
        static async isConfigSupported() { return { supported: true }; }
        encodeQueueSize = 4;
        configure() {}
        encode() {}
        flush() { return new Promise(() => {}); }
        close() {}
      };\n`;
      await route.fulfill({ response, body: unsupported + await response.text() });
    });
    // Accelerate the foreground watchdog without changing the worker clock.
    await page.addInitScript(() => {
      const now = performance.now.bind(performance);
      performance.now = () => now() * 20;
    });
  }
  await page.goto("http://127.0.0.1:" + server.address().port);
  if (stall) await page.tap("#mobile-submission");
  else await page.keyboard.press("Control+k");
  const click = selector => stall ? page.tap(selector) : page.click(selector);
  await click(".command-upload");
  await page.setInputFiles("#file-input", file);
  await click("#upload-compression-open");
  await page.check("#upload-mono");
  await page.selectOption("#upload-frame-rate", "8");
  await click("#upload-compress-only");
  await page.waitForFunction(() => document.querySelector("#upload-compression-progress").hidden);
  assert.match(await page.innerText("#upload-message"), /压缩完成/);
  if (stall) assert.ok(fallback);
  assert.ok(await page.evaluate(() => [document.documentElement, document.querySelector("#submission-panel")]
    .every(el => el.scrollWidth <= el.clientWidth)));
  const download = page.waitForEvent("download");
  await click("#upload-compressed-download");
  const output = await (await download).path();
  const decoded = execFileSync(ffmpeg, ["-v", "error", "-xerror", "-i", output, "-map", "0:a", "-ar", "8000",
    "-f", "s16le", "pipe:1", "-map", "0:v", "-f", "null", "-"], { maxBuffer: 12 * 1024 ** 2 });
  assert.ok(Math.abs(decoded.length / 16000 - seconds) < 0.2);
  assert.ok(decoded.subarray(16000, 32000).some(x => x));
  if (gap) {
    assert.ok(decoded.subarray(305 * 16000, 595 * 16000).every(x => !x));
    assert.ok(decoded.subarray(610 * 16000, 611 * 16000).some(x => x));
  } else if (!stall) assert.ok(decoded.subarray(-32000).every(x => !x));
}
