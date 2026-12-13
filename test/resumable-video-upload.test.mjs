import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { request as openRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { uploadChunkBytes } from "../src/entries/resumable-video-upload.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

test("web video uploads resume from confirmed bytes after disconnect and restart", { timeout: 15_000 }, async () => {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-resume-upload-"));
  const origin = "https://workbench.example";
  const cookie = "test-session=owner";
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const source = Buffer.alloc(2 * uploadChunkBytes + 23, 123);
  Buffer.from("\x00\x00\x00\x18ftyp").copy(source);
  const id = "a".repeat(32);
  const route = "/api/upload-sessions";
  const path = route + "/" + id;
  const owner = { Origin: origin, Cookie: cookie };
  const binary = { ...owner, "Content-Type": "application/octet-stream" };
  let registered = 0;
  const workbench = {
    async submitUpload(video, options) {
      registered++;
      assert.deepEqual(options, { notifyWechat: true });
      assert.equal(video.id, createHash("sha256").update(source).digest("hex"));
      assert.deepEqual(await readFile(video.localPath), source);
      return { task_id: "accepted-task", status: "queued" };
    },
  };
  let shared, local, remote;
  const base = server => `http://127.0.0.1:${server.address().port}`;
  async function start() {
    shared = { active: 0, draining: false };
    const options = { dataDirectory: temporary.path, workbench, uploads: shared, maxBytes: source.length };
    local = createWebServer(options);
    remote = createWebServer({ ...options, remoteWorkspace, readingOnly: true });
    for (const server of [local, remote]) server.listen(0, "127.0.0.1");
    await Promise.all([local, remote].map(server => once(server, "listening")));
  }
  async function stop() {
    await Promise.all([local, remote].filter(server => server?.listening)
      .map(server => new Promise(resolve => server.close(resolve))));
  }
  const status = (headers = owner) => fetch(base(remote) + path, { headers });
  const create = (input, headers = owner) => fetch(base(remote) + route, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  const part = (offset, body) => fetch(base(remote) + path + "?offset=" + offset, { method: "POST", headers: binary, body });
  const finish = () => fetch(base(remote) + path + "/complete", { method: "POST", headers: owner });
  const control = action => fetch(base(local) + "/internal/runtime/uploads/" + action, {
    method: "POST", headers: { "X-Workbench-Release": "1" },
  });
  const input = { id, name: "录播.mp4", size: source.length };
  const first = source.subarray(0, uploadChunkBytes);
  let sending;
  try {
    await start();
    for (const script of ["/compression-screen.js", "/compression-cache.js", "/compression-pipeline.js", "/upload-compression-worker.js"]) {
      assert.equal((await fetch(base(remote) + script)).status, 401);
      const response = await fetch(base(remote) + script, { headers: owner });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("Content-Type"), /javascript/);
    }
    assert.equal((await create(input, { Origin: origin })).status, 401);
    const denied = await create(input, { ...owner, Origin: "https://other.example" });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("X-Workbench-Upload"), "1");
    assert.equal((await create({ ...input, id: "../outside" })).status, 400);
    assert.equal((await create({ ...input, size: source.length + 1 })).status, 413);
    assert.deepEqual(await (await create(input)).json(), { offset: 0, chunk_size: uploadChunkBytes, checksums: [] });
    assert.equal((await status({})).status, 401);
    assert.equal((await part(0, Buffer.alloc(uploadChunkBytes))).status, 415);
    assert.equal((await part(0, first.subarray(0, 500))).status, 400);
    assert.equal((await finish()).status, 409);
    assert.equal((await (await part(0, first)).json()).offset, uploadChunkBytes);
    assert.equal((await part(0, first)).status, 409);

    sending = openRequest(base(remote) + path + "?offset=" + uploadChunkBytes, {
      method: "POST", headers: { ...binary, "Content-Length": uploadChunkBytes },
    });
    sending.on("error", () => {});
    sending.write(source.subarray(uploadChunkBytes, uploadChunkBytes + 1000));
    for (let i = 0; i < 50 && !shared.active; i++) await delay(10);
    assert.deepEqual(await (await control("drain")).json(), { activeUploads: 1, draining: true });
    assert.equal((await part(uploadChunkBytes, source.subarray(uploadChunkBytes, 2 * uploadChunkBytes))).status, 503);
    sending.destroy();
    for (let i = 0; i < 50 && shared.active; i++) await delay(10);
    assert.deepEqual(await (await control("drain")).json(), { activeUploads: 0, draining: true });
    assert.equal((await (await status()).json()).offset, uploadChunkBytes);
    await stop();

    const session = join(temporary.path, "uploads", ".resumable", id);
    await appendFile(join(session, "video.part"), Buffer.alloc(2048, 42));
    await start();
    const resumed = await (await create(input)).json();
    assert.equal(resumed.offset, uploadChunkBytes);
    assert.deepEqual(resumed.checksums, [crc32(first)]);
    assert.equal((await create({ ...input, size: 200 })).status, 409);
    assert.equal((await part(uploadChunkBytes, source.subarray(uploadChunkBytes, 2 * uploadChunkBytes))).status, 200);
    assert.equal((await part(2 * uploadChunkBytes, source.subarray(2 * uploadChunkBytes))).status, 200);
    assert.equal((await (await finish()).json()).task.task_id, "accepted-task");
    assert.equal((await (await finish()).json()).task.task_id, "accepted-task");
    assert.equal((await (await status()).json()).task.task_id, "accepted-task");
    assert.equal(registered, 1);
    await assert.rejects(readFile(join(session, "video.part")), { code: "ENOENT" });
    const stateFile = join(session, "state.json");
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    await writeFile(stateFile, JSON.stringify({ ...state, updatedAt: 0 }));
    assert.equal((await status()).status, 404);
    await shared.resumable.prune();
    await assert.rejects(readFile(stateFile), { code: "ENOENT" });
  } finally {
    sending?.destroy();
    await stop();
    await temporary.remove();
  }
});
