import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { renderVideoNote } from "../src/video-notes/render.mjs";

// Generate a seekable six-second WebM with a real tone, using the application's own browser codec bundle.
// No microphone, network or user media is required.
async function sample(browser) {
  const tab = await browser.newPage();
  try {
    await tab.route("https://wiki.test/**", route => route.request().url().endsWith("media.js")
      ? route.fulfill({ contentType: "text/javascript", path: fileURLToPath(new URL(
        "../node_modules/mediabunny/dist/bundles/mediabunny.min.mjs", import.meta.url)) })
      : route.fulfill({ contentType: "text/html", body: "<!doctype html><canvas width='240' height='134'></canvas>" }));
    await tab.goto("https://wiki.test/");
    return await tab.evaluate(async () => {
      const { Output, WebMOutputFormat, CanvasSource, AudioBufferSource, BufferTarget } = await import("/media.js");
      const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
      const canvas = document.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const video = new CanvasSource(canvas, { codec: "vp8", bitrate: 140_000, keyFrameInterval: 0.5 });
      const audio = new AudioBufferSource({ codec: "opus", bitrate: 64_000 });
      output.addVideoTrack(video);
      output.addAudioTrack(audio);
      await output.start();
      const tone = new AudioBuffer({ numberOfChannels: 1, length: 6 * 48_000, sampleRate: 48_000 });
      const samples = tone.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(2 * Math.PI * 440 * i / 48_000) * 0.12;
      const audioDone = audio.add(tone);
      for (let i = 0; i < 60; i++) {
        ctx.fillStyle = "hsl(" + (i * 6) + " 80% 35%)";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "white";
        ctx.fillText(String(i / 10), 80, 65);
        await video.add(i / 10, 0.1);
      }
      await audioDone;
      await output.finalize();
      const data = output.target.buffer;
      const decoded = await new OfflineAudioContext(1, 48_000, 48_000).decodeAudioData(data.slice(0));
      if (!decoded.getChannelData(0).some(value => Math.abs(value) > 0.05)) throw new Error("合成音轨无声");
      return Array.from(new Uint8Array(data));
    });
  } finally { await tab.close(); }
}

const channel = process.env.WORKBENCH_TEST_BROWSER;
test("Wiki citation opens the exact transcript and audible source before highlight playback", { skip: !channel }, async t => {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel, headless: true });
  t.after(() => browser.close());
  const bytes = Buffer.from(await sample(browser));
  const page = await renderVideoNote({
    title: "合成片段", summary: "时间定位与连播", duration_seconds: 6, source: { platform: "demo", id: "sound" },
    highlights: [0.1, 2, 4].map((start, i) => ({ start, end: start + 0.8, title: "片段 " + i, summary: "合成测试" })),
    cleaned_transcript: [{ start: 1, end: 1.9, text: "引用位于精华之间" }]
  }, { online: true, embeddedVideo: { type: "video/webm", bytes } });

  for (const width of [1280, 360]) await t.test("seek, tap, autoplay, stop and resume original at " + width, async () => {
    const mobile = width === 360;
    const tab = await browser.newPage({ viewport: { width, height: 820 }, isMobile: mobile, hasTouch: mobile });
    try {
      const errors = [];
      tab.on("pageerror", error => errors.push(error.message));
      tab.setDefaultTimeout(6000);
      const click = locator => mobile ? locator.tap() : locator.click();
      await tab.route("https://wiki.test/**", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: page }));
      await tab.goto("https://wiki.test/notes/test/#t=1.25");
      await tab.waitForFunction(() => {
        const video = document.getElementById("video");
        return !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - 1.25) < 0.03;
      });
      assert.equal(await tab.locator("#fullMode").getAttribute("aria-pressed"), "true");
      assert.equal(await tab.locator('#transcript[open] .transcript-line[aria-current="true"]').count(), 1);
      assert.equal(await tab.locator("#video").evaluate(v => v.paused && !v.muted), true);
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const segments = tab.locator("button.segment");
      const playing = index => tab.waitForFunction(i => {
        const v = document.getElementById("video");
        const button = document.querySelectorAll("button.segment")[i];
        return button.getAttribute("aria-current") === "true" && !v.paused && !v.seeking &&
          v.currentTime > Number(button.dataset.start) && v.currentTime < Number(button.dataset.end);
      }, index);
      await click(segments.nth(1));
      await playing(1);
      await click(segments.nth(0));
      await playing(0);
      await playing(1);
      await playing(2);
      await tab.waitForFunction(() => {
        const v = document.getElementById("video");
        return v.paused && !v.seeking && Math.abs(v.currentTime - 4.8) < 0.03 &&
          document.getElementById("status").textContent === "精华播放完毕";
      });
      await click(tab.locator("#playerOptionsToggle"));
      await click(tab.locator("#fullMode"));
      await click(tab.locator("#playToggle"));
      await tab.waitForFunction(() => {
        const v = document.getElementById("video");
        return v.currentTime > 5 && !v.paused && !v.muted && v.webkitAudioDecodedByteCount > 0;
      });
      assert.equal(await tab.locator("#fullMode").getAttribute("aria-pressed"), "true");
      assert.deepEqual(errors, []);
    } finally { await tab.close(); }
  });
});
