// Run from this checkout with node scripts/check-reading.mjs. All data is disposable.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { configureReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createReadingFeedbackService } from "../src/knowledge/reading-exercises.mjs";
import { launchLocalChromium } from "../src/submissions/local-chromium.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const publicOrigin = "https://reading.example";
const remote = { hasSession: request => request.headers.cookie === "synthetic=owner" };
const problems = [];
const directory = await mkdtempDisposable(join(tmpdir(), "check-reading-"));
const database = join(directory.path, "workbench.sqlite");
const store = openStore(database);
const workbench = createWorkbench({ store, dataDirectory: directory.path,
  readingFeedback: createReadingFeedbackService({ store, generate: async () => [] }) });

function localPath(url) {
  const target = new URL(url, remote.origin);
  assert.ok([publicOrigin, remote.origin].includes(target.origin));
  return target.pathname + target.search + target.hash;
}

async function device(browser, width, owner = true) {
  const mobile = width === 360;
  const context = await browser.newContext({ baseURL: remote.origin, viewport: { width, height: mobile ? 800 : 900 },
    isMobile: mobile, hasTouch: mobile, reducedMotion: "reduce" });
  context.setDefaultTimeout(15_000);
  if (owner) await context.addCookies([{ name: "synthetic", value: "owner", url: remote.origin }]);
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== remote.origin || (!owner && /^\/(?:api\/|reading-.*\.js)/.test(url.pathname))) {
      problems.push("意外访问 " + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
  context.on("page", page => {
    page.on("pageerror", error => problems.push(error.message));
    page.on("dialog", dialog => dialog.accept());
  });
  return context;
}

// WebCodecs accepts explicit timestamps. Encode a full 24-minute timeline without waiting in real time.
async function recording(browser) {
  const context = await device(browser, 1280);
  const page = await context.newPage();
  let bytes;
  await page.route("/synthetic", route => {
    if (route.request().method() === "GET") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
    bytes = route.request().postDataBuffer();
    return route.fulfill({ status: 204 });
  });
  await page.goto("/synthetic");
  await page.evaluate(async () => {
    const { Output, WebMOutputFormat, BufferTarget, CanvasSource, AudioBufferSource } = await import("/upload-media-library.js");
    const target = new BufferTarget();
    const output = new Output({ format: new WebMOutputFormat(), target });
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 140;
    const paint = canvas.getContext("2d");
    const video = new CanvasSource(canvas, { codec: "vp8", bitrate: 32_000 });
    const audio = new AudioBufferSource({ codec: "opus", bitrate: 10_000 });
    output.addVideoTrack(video);
    output.addAudioTrack(audio);
    await output.start();
    const sampleRate = 48_000;
    const chunk = new AudioBuffer({ numberOfChannels: 1, sampleRate, length: 4 * sampleRate });
    const signal = chunk.getChannelData(0);
    for (let i = 0; i < signal.length; i++) signal[i] = 0.1 * Math.sin(2 * Math.PI * 330 * i / sampleRate);
    for (let second = 0; second < 24 * 60; second++) {
      paint.fillStyle = second % 2 ? "#324c72" : "#143646";
      paint.fillRect(0, 0, canvas.width, canvas.height);
      paint.fillStyle = "white";
      paint.font = "28px sans-serif";
      paint.fillText(Math.floor(second / 60) + ":" + String(second % 60).padStart(2, "0"), 20, 80);
      await video.add(second, 1, { keyFrame: true });
      if (second % 4 === 3) await audio.add(chunk);
    }
    await output.finalize();
    await fetch("/synthetic", { method: "POST", body: target.buffer });
  });
  await context.close();
  assert.ok(bytes?.length > 100_000, "未取得合成的 WebM");
  return bytes;
}

async function archive(key, upload, prior) {
  const source = { platform: "upload", id: key.repeat(64), title: "合成采访", media_type: "video/webm", duration_seconds: 1440 };
  const { id } = store.registerSource("upload:" + source.id, source);
  const rows = [
    { start: 1.25, end: 2.8, text: "做好采访前的准备。" },
    { start: 5.25, end: 6.7, text: "记录现场的声音。" },
    { start: 10, end: 11.5, text: "保留足够的上下文。" },
    { start: 12.5, end: 18.5, text: "只在原始时间稿里的话。" },
    { start: 1380, end: 1384.5, text: "第 23 分钟的测试素材。" },
  ];
  store.markTranscriptReady(id, store.claimTranscription(id), rows);
  const highlights = rows.slice(0, 3).map(({ start, end, text }, index) => ({
    start, end, title: ["准备", "环境音", "上下文"][index], summary: text,
  }));
  const note = { source, title: upload ? "采访现场的环境声" : "失去原片的采访", summary: "留下房间里自然的底噪。", highlights,
    cleaned_transcript: rows.filter(row => row.start !== 12.5).map(row => row.start === 5.25 ? { ...row, text: "保留环境声。" } : row) };
  if (prior) {
    const goal = store.goals.save({ title: "测试私密目标" + key });
    note.personal_points = [{ goal_id: goal.id, goal_title: goal.title, title: "重点", reason: "私密理由",
      start: 1.25, end: 2.8, coverage: "additional",
      comparison: { type: "note", task_id: prior, start: 12.5, end: 18.5, title: "私密参照" } }];
  }
  store.saveNote(id, note);
  if (upload) await writeFile(join(directory.path, "uploads", source.id), upload);
  return id;
}

function originalReceipt(id, links) {
  const original = "https://synthetic.example/" + id;
  const receipt = store.recordResolutionFailure(original, { stage: "resolution", message: "合成失败回执" }).id;
  const legacy = localPath(links.urlFor(receipt));
  if (store.linkRecoveredRecording) store.linkRecoveredRecording(original, id);
  else {
    // Reproduce a saved merge in checkouts that predate the replacement-recording workflow.
    const db = new DatabaseSync(database);
    try { db.prepare("UPDATE submissions SET merged_into = ? WHERE id = ?").run(id, receipt); }
    finally { db.close(); }
  }
  assert.equal(store.findById(receipt).id, id);
  return { receipt, legacy };
}

async function press(page, target) {
  const item = typeof target === "string" ? page.locator(target) : target;
  if (page.viewportSize().width === 360) await item.tap();
  else {
    await item.waitFor();
    await item.press("Enter");
  }
}

async function fit(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "页面超出视口宽度");
}

async function waitForProgress(id, matches) {
  for (let i = 0; i < 100; i++) {
    const progress = store.readingPlayback.get(id);
    if (matches(progress)) return;
    await delay(50);
  }
  assert.fail("存档中的进度或摘记不符合预期 " + JSON.stringify(store.readingPlayback.get(id)));
}

async function checkLayout(page) {
  const player = page.locator("#player");
  const original = await player.boundingBox();
  const desktop = page.viewportSize().width > 752;
  assert.equal(await page.locator("#playerLayout, #playerSize, #movePlayer, #resetPlayer").count(), 0);
  assert.equal(await page.locator(".screen .player-frame").isVisible(), desktop);
  if (desktop) {
    assert.ok(original.width > 480);
    const screen = await page.locator(".screen").boundingBox();
    const before = await page.locator("#video").evaluate(video => video.currentTime);
    async function dragFrom(x, y, dx, dy) {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 6 });
      await page.mouse.up();
    }
    await dragFrom(screen.x + screen.width - 4, screen.y + screen.height - 4, 90, 45);
    assert.ok((await player.boundingBox()).width > original.width + 75);
    await dragFrom(original.x + 8, original.y + 8, 130, 40);
    assert.ok((await player.boundingBox()).width < original.width);
    await page.mouse.dblclick(original.x + 75, original.y + 6);
    assert.deepEqual(await player.boundingBox(), original);
    await dragFrom(screen.x + screen.width / 2, screen.y + 5, 600, 45);
    assert.ok((await player.boundingBox()).x > original.x + original.width);
    const right = await player.boundingBox();
    await dragFrom(right.x + 3, right.y + 70, -600, -45);
    assert.deepEqual(await player.boundingBox(), original);
    assert.equal(await page.locator("#video").evaluate(video => video.currentTime), before);
    await player.press("ArrowRight");
    await player.press("ArrowDown");
    const moved = await player.boundingBox();
    const notes = await page.locator(".notes").boundingBox();
    assert.ok(moved.x > notes.x + notes.width && moved.y > original.y);
    await player.press("=");
    assert.ok((await player.boundingBox()).width > original.width);
    await player.press("Home");
    await dragFrom(screen.x + screen.width - 6, screen.y + 6, 550, 0);
    await fit(page);
    assert.ok((await page.locator(".notes").boundingBox()).width >= 380);
    await dragFrom(original.x + 8, original.y + 8, 850, 0);
    await fit(page);
    assert.ok((await player.boundingBox()).width < original.width);
    await player.press("Home");
    assert.deepEqual(await player.boundingBox(), original);
  }
  await press(page, "#readingMode");
  assert.ok(await player.isHidden());
  assert.ok(await page.locator("#transcript[open]").isVisible());
  assert.ok(await page.locator(".note-tools").isHidden());
  await fit(page);
  if (desktop) await page.keyboard.press("Escape");
  else await press(page, "#readingMode");
  assert.deepEqual(await player.boundingBox(), original);
  await press(page, "#readingMode");
}

async function playAndAnnotate(page, id) {
  const panel = page.locator("#reading-playback");
  await page.route("**/api/notes/" + id + "/playback", route => route.abort(), { times: 1 });
  await page.goto("/notes/" + id + "/");
  await panel.locator("[data-retry]").waitFor();
  assert.match(await panel.locator("[data-progress-status]").innerText(), /重试/);
  await press(page, panel.locator("[data-retry]"));
  await page.locator(".quick-annotation").waitFor();
  await page.waitForFunction(() => document.querySelector("#video").readyState >= 1);
  assert.ok(await page.locator("#video").evaluate(video => Math.abs(video.duration - 1440) < 0.1));
  const theme = page.viewportSize().width === 360 ? "dark" : "light";
  await page.locator('.wb-mode-switch label:has([value="' + theme + '"])').click();
  assert.equal(await page.locator("html").getAttribute("data-wb-theme"), theme);
  await fit(page);

  await checkLayout(page);
  await press(page, page.locator("button.segment").first());
  assert.ok(await page.locator("#player").isVisible());
  await page.waitForFunction(() => document.querySelector("#video").currentTime >= 5.2);
  await page.waitForFunction(() => document.querySelector("#status").textContent.includes("播放完毕"));
  const final = await page.locator("#video").evaluate(video => ({
    time: video.currentTime, paused: video.paused, audible: !video.muted && video.webkitAudioDecodedByteCount > 0,
  }));
  assert.ok(final.time >= 11.45 && final.time < 11.65 && final.paused && final.audible, JSON.stringify(final));
  await press(page, page.locator("button.segment").nth(1));
  await page.waitForFunction(() => {
    const video = document.querySelector("#video");
    // The play handler closes the options drawer. Wait until playback actually advances.
    return !video.paused && !video.seeking && video.currentTime > 5.35 && video.currentTime < 6.7;
  });
  await press(page, "#playerOptionsToggle");
  await press(page, "#fullMode");
  assert.equal(await page.locator("#fullMode").getAttribute("aria-pressed"), "true");
  await press(page, "#readingMode");
  const paused = await page.locator("#video").evaluate(v => v.paused && v.currentTime);
  assert.ok(paused >= 5.25 && paused < 8);
  await press(page, '.transcript-line[data-start="1380"] button');
  assert.ok(await page.locator("#player").isVisible());
  await page.waitForFunction(() => {
    const video = document.querySelector("#video");
    return !video.paused && !video.seeking && video.currentTime >= 1380.1 && video.currentTime < 1385;
  });
  await press(page, ".quick-annotation");
  const time = panel.locator("[name=time]");
  const draft = await time.inputValue();
  assert.match(draft, /^23:0/);
  assert.ok(await page.locator("#video").evaluate(video => video.paused));
  await fit(page);
  await time.fill("9999");
  await panel.locator("[name=text]").fill("我的私密摘记 <合成>");
  await press(page, panel.locator("[type=submit]"));
  await panel.locator("[data-note-error]").waitFor();
  assert.match(await panel.locator("[data-note-error]").innerText(), /时间码/);
  await time.fill(draft);
  await press(page, panel.locator("[type=submit]"));
  await panel.locator("li").waitFor();
  await waitForProgress(id, state => state.position >= 1380 && state.position < 1385 && state.annotations.length === 1);
  assert.equal(store.readingFeedback.get(id).read_at, null);
}

async function resume(page, id, path) {
  await page.goto(path);
  await page.locator("[data-resume]").waitFor();
  assert.match(await page.locator("[data-resume]").textContent(), /23:0/);
  await fit(page);
  await press(page, "[data-resume]");
  await page.waitForFunction(() => {
    const video = document.querySelector("#video");
    return !video.paused && video.currentTime >= 1380 && video.currentTime < 1386;
  });
  await press(page, ".quick-annotation");
  await press(page, "#reading-playback [data-cancel]");
  assert.match(await page.locator("#reading-playback li").innerText(), /我的私密摘记 <合成>/);
  await press(page, "#reading-playback li button:first-child");
  await page.waitForFunction(() => !document.querySelector("#video").paused);
  await press(page, ".quick-annotation");
  await press(page, "#reading-playback [data-cancel]");
  await press(page, "#reading-playback li button:last-of-type");
  await waitForProgress(id, state => state.annotations.length === 0);
  await page.close();
}

async function citations(page, id, path, prior) {
  const before = store.readingPlayback.get(id);
  for (const [range, start] of [["5.5", 5.25], ["42.5", null], ["5.25,6.7", 5.25], ["1.25,2.8", 1.25]]) {
    await page.goto(path + "#t=" + range);
    await page.locator(".quick-annotation").waitFor();
    assert.equal(new URL(page.url()).hash, "#t=" + range);
    assert.equal(await page.locator("#reading-playback").getAttribute("data-endpoint"), "/api/notes/" + id + "/playback");
    await page.waitForFunction(seconds => {
      const video = document.querySelector("#video");
      return !video.seeking && video.paused && Math.abs(video.currentTime - seconds) < 0.03;
    }, Number(range.split(",")[0]));
    assert.equal(await page.locator("[data-resume]").isVisible(), false);
    if (start == null) assert.equal(await page.locator("[data-referenced]").count(), 0);
    else await page.locator('[data-referenced][data-start="' + start + '"]').waitFor();
    if (start === 5.25) assert.match(await page.locator("[data-referenced] .reference-original").innerText(), /记录现场的声音/);
    if (start == null) {
      await page.goto(path + "#reading-feedback");
      await page.locator("[data-resume]").waitFor();
    }
  }
  assert.deepEqual(store.readingPlayback.get(id), before);
  await press(page, "[data-personal-start]");
  await page.waitForFunction(() => !document.querySelector("#video").paused);
  await press(page, ".comparison a");
  await page.locator("[data-original-row][data-referenced]").waitFor();
  assert.equal(await page.locator("video").count(), 0);
  assert.match(await page.locator("[data-referenced]").innerText(), /只在原始时间稿里的话/);
  await page.goto("/notes/" + prior + "/#t=5.5");
  await page.locator('[data-referenced][data-start="5.25"]').waitFor();
  assert.match(await page.locator("[data-referenced]").innerText(), /记录现场的声音/);
  await fit(page);
}

function publicCopy(html) {
  assert.match(html, /留下房间里自然的底噪/);
  assert.doesNotMatch(html, /测试私密目标|私密理由|私密参照|私密摘记|私密想法|只在原始时间稿里的话|时间码摘记|阅读反馈|src="\/reading-/);
}

async function sharing(page, guest, links, id, prior, legacy) {
  store.readingFeedback.savePersonalText(id, { text: "个人的私密想法", revision: 0 });
  store.readingPlayback.saveAnnotation(id, "1".repeat(32), { position: 10, text: "仅本人可见的私密摘记" });
  const canonical = links.urlFor(id);
  const active = localPath(canonical);
  const request = guest.request;
  await page.goto(legacy);
  await page.locator("#reading-playback li").waitFor({ state: "attached" });
  assert.match(await page.locator("#reading-playback li").textContent(), /私密摘记/);
  await press(page, ".reading-share summary");
  await fit(page);
  const [preview] = await Promise.all([page.waitForEvent("popup"), press(page, ".reading-share a")]);
  await preview.locator(".lede").waitFor();
  publicCopy(await preview.content());
  await fit(preview);
  await preview.close();
  async function copyLink() {
    await press(page, "[data-get-link]");
    const field = page.locator(".reading-share input");
    await field.waitFor();
    return field.inputValue();
  }
  assert.equal(await copyLink(), canonical);
  const visitor = await guest.newPage();
  const videos = [];
  for (const path of [legacy, active]) {
    await visitor.goto(path + "#t=10,11.5");
    await visitor.locator('[data-referenced][data-start="10"]').waitFor();
    publicCopy(await visitor.content());
    await fit(visitor);
    const source = localPath(await visitor.locator("#video").getAttribute("src"));
    assert.equal((await request.get(source, { headers: { Range: "bytes=0-4" } })).status(), 206);
    videos.push(source);
  }
  assert.notEqual(videos[0], videos[1]);
  assert.equal((await request.get("/api/notes/" + id + "/playback")).status(), 401);
  for (const target of [page, visitor]) {
    const [download] = await Promise.all([target.waitForEvent("download"), press(target, "a[download]")]);
    publicCopy(await readFile(await download.path(), "utf8"));
  }
  await press(page, "[data-revoke]");
  await page.waitForFunction(() => document.querySelector(".reading-share [role=status]").textContent.includes("已撤销"));
  for (const path of [active, legacy, ...videos]) assert.equal((await request.get(path)).status(), 403);
  const replacement = await copyLink();
  assert.notEqual(replacement, canonical);
  assert.equal((await request.get(localPath(replacement))).status(), 200);
  assert.equal((await request.get(localPath(links.urlFor(prior)))).status(), 200);
  const listing = await (await request.get(localPath(links.libraryUrl()))).text();
  assert.ok(listing.includes("失去原片的采访") && !listing.includes(replacement));
  for (const path of [active, legacy, ...videos]) assert.equal((await request.get(path)).status(), 403);
}

async function check(browser, links, width, id, prior) {
  const owner = await device(browser, width);
  const other = await device(browser, width === 360 ? 1280 : 360);
  const guest = await device(browser, width, false);
  const { receipt, legacy } = originalReceipt(id, links);
  const path = "/notes/" + receipt + "/";
  const page = await owner.newPage();
  await playAndAnnotate(page, id);
  await resume(await other.newPage(), id, path);
  console.log(width, "有声精华连播、切回原片、23 分钟摘记与另一设备旧回执续播通过");
  await citations(page, id, path, prior);
  await sharing(page, guest, links, id, prior, legacy);
  await Promise.all([owner.close(), other.close(), guest.close()]);
  assert.deepEqual(problems, []);
  console.log(width, "时间码优先、无源原话、匿名预览、下载、原编号和合并编号的分享撤销与重发通过");
}

let links, server, browser;
try {
  links = await configureReadingLinks(directory.path, {
    WORKBENCH_WECHAT_PUBLIC_BASE_URL: publicOrigin, WORKBENCH_WECHAT_PERMANENT_READING_LINKS: "1",
  });
  server = createWebServer({ dataDirectory: directory.path, workbench, readingLinks: links, readingOnly: true, remoteWorkspace: remote });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  remote.origin = "http://127.0.0.1:" + server.address().port;
  browser = await launchLocalChromium();
  console.log("正在生成 24 分钟合成有声录播…");
  const upload = await recording(browser);
  await mkdir(join(directory.path, "uploads"));
  const prior = await archive("c");
  await check(browser, links, 360, await archive("a", upload, prior), prior);
  await check(browser, links, 1280, await archive("b", upload, prior), prior);
} finally {
  await browser?.close();
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  links?.close();
  await workbench.close();
  await directory.remove();
}
