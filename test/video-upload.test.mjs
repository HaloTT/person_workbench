import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { receiveVideo } from "../src/entries/video-upload.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

function request(chunks, declaredLength) {
  const stream = Readable.from(chunks);
  stream.headers = { "content-type": "application/octet-stream" };
  if (declaredLength !== undefined) stream.headers["content-length"] = String(declaredLength);
  return stream;
}

// Only the QuickTime container signature is needed to exercise the ingest path.
const video = Buffer.from("\x00\x00\x00\x18ftypqt  000000000000");

test("concurrent uploads publish a single original without storing request chunks separately", async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-test-"));
  try {
    const upload = (name) => receiveVideo(request([video.subarray(0, 4), video.subarray(4)]), {
      name, directory: temporary.path
    });
    const [first, duplicate] = await Promise.all([upload("录播.mov"), upload("copy.MOV")]);
    assert.equal(first.id, duplicate.id);
    assert.equal(first.media_type, "video/quicktime");
    assert.deepEqual(await readFile(first.localPath), video);
    assert.deepEqual(await readdir(temporary.path), [first.id]);
  } finally { await temporary.remove(); }
});

test("oversize and incomplete uploads leave no temporary files", async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-test-"));
  try {
    const opts = { name: "录播.mov", directory: temporary.path };
    await assert.rejects(receiveVideo(request([video]), { ...opts, maxBytes: 16 }), { statusCode: 413 });
    await assert.rejects(receiveVideo(request([video], video.length + 5), opts), { statusCode: 400 });
    assert.deepEqual(await readdir(temporary.path), []);
  } finally { await temporary.remove(); }
});

test("release draining waits for an accepted public upload and gates both workspace listeners", { timeout: 6000 }, async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-drain-"));
  const uploads = { active: 0, draining: false };
  const registered = Promise.withResolvers();
  const continueRegistration = Promise.withResolvers();
  const workbench = {
    async submitUpload() {
      registered.resolve();
      await continueRegistration.promise;
      return { task_id: "test-upload", status: "queued" };
    },
  };
  const options = { dataDirectory: temporary.path, workbench, uploads };
  const local = createWebServer(options);
  const origin = "https://workbench.example";
  const remote = createWebServer({ ...options, readingOnly: true, remoteWorkspace: { origin, hasSession: () => true } });
  const url = server => `http://127.0.0.1:${server.address().port}`;
  const drainPath = "/internal/runtime/uploads/drain";
  const resumePath = "/internal/runtime/uploads/resume";
  const releaseHeaders = { "X-Workbench-Release": "1" };
  const uploadPath = "/api/upload?name=sample.mov";
  const mime = { "Content-Type": "application/octet-stream" };
  let sending;
  try {
    local.listen(0, "127.0.0.1");
    remote.listen(0, "127.0.0.1");
    await Promise.all([once(local, "listening"), once(remote, "listening")]);
    const control = (server, path, headers = releaseHeaders) => fetch(url(server) + path, { method: "POST", headers });
    assert.equal((await control(remote, drainPath)).status, 404);
    assert.equal((await control(local, drainPath, {})).status, 404);
    assert.equal((await control(local, drainPath, { ...releaseHeaders, Origin: origin })).status, 404);
    assert.equal((await control(local, drainPath, { ...releaseHeaders, "X-Forwarded-For": "127.0.0.1" })).status, 404);

    const accepted = new Promise((resolve, reject) => {
      sending = httpRequest(url(remote) + uploadPath, {
        method: "POST", headers: { ...mime, Origin: origin, "Content-Length": video.length },
      }, response => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
        response.once("error", reject);
      });
      sending.once("error", reject);
    });
    accepted.catch(() => {});
    sending.write(video.subarray(0, 16));
    for (let attempt = 0; attempt < 50 && !uploads.active; attempt++) await sleep(10);
    assert.deepEqual(await (await control(local, drainPath)).json(), { activeUploads: 1, draining: true });
    for (const server of [local, remote]) {
      const blocked = await fetch(url(server) + uploadPath, {
        method: "POST", headers: server === remote ? { ...mime, Origin: origin } : mime, body: video,
      });
      assert.equal(blocked.status, 503);
    }
    sending.end(video.subarray(16));
    await registered.promise;
    assert.deepEqual(await (await control(local, drainPath)).json(), { activeUploads: 1, draining: true });
    continueRegistration.resolve();
    assert.equal(await accepted, 202);
    assert.deepEqual(await (await control(local, drainPath)).json(), { activeUploads: 0, draining: true });
    assert.deepEqual(await (await control(local, resumePath)).json(), { activeUploads: 0, draining: false });
    assert.equal((await fetch(url(local) + uploadPath, { method: "POST", headers: mime, body: video })).status, 202);
  } finally {
    continueRegistration.resolve();
    sending?.destroy();
    await Promise.all([local, remote].filter(server => server.listening).map(server => new Promise(resolve => server.close(resolve))));
    await temporary.remove();
  }
});

test("upload notes play available originals and keep text after expiry", { timeout: 10_000 }, async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-upload-note-"));
  const storePath = join(temporary.path, "workbench.sqlite");
  const store = openStore(storePath);
  const existing = store.registerSource("upload:" + "a".repeat(64), {
    platform: "upload", id: "a".repeat(64), title: "以前的录播",
  });
  const transcript = [{ start: 1, end: 4, text: "这里有一条原文。" }];
  store.markTranscriptReady(existing.id, store.claimTranscription(existing.id), transcript);
  let transcriptions = 0;
  const attempts = [];
  const workbench = createWorkbench({
    store, dataDirectory: temporary.path, autoSummarizeUploads: true,
    transcribe: async source => {
      transcriptions++;
      assert.deepEqual(await readFile(source.localPath), video);
      return transcript;
    },
    summarize: async ({ source, transcript: input }) => {
      assert.deepEqual(input, transcript);
      attempts.push(source.id);
      if (source.id !== existing.source.id && attempts.length === 2) throw new Error("模型暂时无法整理。");
      return { summary: "这是阅读笔记。", highlights: [{ start: 1, end: 4, title: "片段", summary: "要点。" }],
        cleaned_transcript: input };
    },
  });
  const readingLinks = createReadingLinks({ secret: "b".repeat(64), baseUrl: "https://notes.example" });
  const wechatDb = new DatabaseSync(":memory:");
  const receivingWorkbench = createWorkbench({ store: openStore(storePath), dataDirectory: temporary.path });
  const sent = [];
  const openReceiver = () => createReceiver({ db: wechatDb, workbench: receivingWorkbench,
    dataDirectory: temporary.path, account: { bot: "bot", owner: "owner" }, urlFor: readingLinks.urlFor,
    transport: { async send(text, context) { sent.push({ text, context }); } } });
  const receiver = openReceiver();
  const resultPath = id => {
    const url = new URL(readingLinks.urlFor(id));
    return url.pathname + url.search;
  };
  const code = "z".repeat(22);
  const server = createWebServer({ workbench, dataDirectory: temporary.path, readingLinks: {
    ...readingLinks, resolveShort: value => value === code ? shortTarget : null,
  } });
  let shortTarget;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    async function waitFor(id, matches) {
      for (let attempt = 0; attempt < 160; attempt++) {
        const task = await (await fetch(base + "/api/tasks/" + id)).json();
        if (matches(task)) return task;
        await sleep(30);
      }
      assert.fail("上传任务没有进入预期状态");
    }
    const upload = () => fetch(base + "/api/upload?name=sample.mov", {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: video,
    });

    await waitFor(existing.id, task => task.status === "complete");
    wechatDb.prepare("INSERT INTO meta VALUES('context', 'owner-conversation')").run();
    assert.equal(await receiver.deliverOne(), false);
    const legacyExport = await workbench.exportReadingPage(await workbench.getVideoTask(existing.id));
    await writeFile(legacyExport.reading_path, '<video src="../../uploads/old"></video>');
    const migrated = await (await fetch(base + `/notes/${existing.id}/`)).text();
    assert.match(migrated, /class="reading-only"/);
    assert.doesNotMatch(migrated, /<video\b/);
    assert.match(await readFile(legacyExport.reading_path, "utf8"), /uploads\/old/);

    const response = await upload();
    assert.equal(response.status, 202);
    const { task_id: id } = await response.json();
    assert.equal((await (await upload()).json()).task_id, id);
    const failed = await waitFor(id, task => task.error?.stage === "summary");
    assert.equal(failed.status, "ready");
    assert.equal(await receiver.deliverOne(), false);
    assert.match(await (await fetch(base + failed.transcript_url)).text(), /这里有一条原文/);
    const retry = await fetch(base + `/api/tasks/${id}/summarize`, { method: "POST" });
    assert.equal(retry.status, 202);
    const finished = await waitFor(id, task => task.status === "complete");
    const receiverAfterRestart = openReceiver();
    assert.equal(await receiverAfterRestart.deliverOne(), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].context, "owner-conversation");
    const sentUrl = new URL(sent[0].text.split(/\s+/u).at(-1));
    assert.equal(sentUrl.pathname, `/results/${id}/`);
    assert.equal(readingLinks.verify(id, sentUrl.searchParams), true);
    assert.equal(await receiverAfterRestart.deliverOne(), false);
    const reading = await (await fetch(base + finished.reading_url)).text();
    assert.match(reading, /这是阅读笔记/);
    assert.match(reading, /00:01–00:04/);
    assert.match(reading, /这里有一条原文/);
    const uploadUrl = `/uploads/${finished.source.id}`;
    assert.match(reading, new RegExp(`<video id="video" data-src="${uploadUrl}"`));
    assert.ok(reading.includes(`<noscript><video src="${uploadUrl}" controls`));
    assert.match(await (await fetch(base + finished.transcript_url)).text(), /<video controls/);
    const forwarded = { "x-forwarded-host": "notes.example" };
    shortTarget = resultPath(id);
    const signedVideo = shortTarget.replace("/?", "/video?");
    const publicNote = await fetch(base + `/s/${code}`, { headers: forwarded });
    assert.equal(publicNote.status, 200);
    assert.ok((await publicNote.text()).includes(`src="${signedVideo.replaceAll("&", "&amp;")}"`));
    assert.equal((await fetch(base + signedVideo.split("?")[0], { headers: forwarded })).status, 403);
    assert.equal((await fetch(base + uploadUrl, { headers: forwarded })).status, 403);
    const range = await fetch(base + signedVideo, { headers: { ...forwarded, Range: "bytes=4-7" } });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), "ftyp");
    const offline = await fetch(base + signedVideo.replace("/video?", "/?") + "&download=html", { headers: forwarded });
    assert.doesNotMatch(await offline.text(), /<video\b|\/uploads\//);

    const uploadPath = join(temporary.path, "uploads", finished.source.id);
    const week = 7 * 24 * 60 * 60 * 1000;
    const justBeforeExpiry = new Date(Date.now() - week + 10_000);
    await utimes(uploadPath, justBeforeExpiry, justBeforeExpiry);
    await workbench.pruneExpiredUploads();
    assert.equal((await fetch(base + signedVideo, { method: "HEAD", headers: forwarded })).status, 200);
    const expired = new Date(Date.now() - week - 1000);
    await utimes(uploadPath, expired, expired);
    assert.equal((await fetch(base + uploadUrl)).status, 404);
    assert.equal((await fetch(base + signedVideo, { headers: forwarded })).status, 404);
    const expiredReading = await (await fetch(base + finished.reading_url)).text();
    assert.match(expiredReading, /class="reading-only"/);
    assert.match(expiredReading, /这是阅读笔记/);
    assert.match(expiredReading, /00:01–00:04/);
    assert.doesNotMatch(expiredReading, /<video\b/);
    assert.doesNotMatch(await (await fetch(base + finished.transcript_url)).text(), /<video\b|data-time="/);
    const partial = join(temporary.path, "uploads", ".upload-test.part");
    await writeFile(partial, "partial");
    await utimes(partial, expired, expired);
    await workbench.pruneExpiredUploads();
    await assert.rejects(readFile(uploadPath), { code: "ENOENT" });
    assert.equal(await readFile(partial, "utf8"), "partial");
    const restored = await upload();
    assert.equal(restored.status, 202);
    assert.equal((await restored.json()).task_id, id);
    assert.equal(await receiverAfterRestart.deliverOne(), false);
    assert.equal((await fetch(base + signedVideo, { method: "HEAD", headers: forwarded })).status, 200);
    await assert.rejects(readFile(join(temporary.path, "notes", id, "index.html")), { code: "ENOENT" });
    assert.equal(transcriptions, 1);
    assert.deepEqual(attempts, [existing.source.id, finished.source.id, finished.source.id]);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    wechatDb.close();
    await receivingWorkbench.close();
    await workbench.close();
    await temporary.remove();
  }
});
