import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { receiveVideo } from "../src/entries/video-upload.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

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
