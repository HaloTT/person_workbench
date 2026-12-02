import assert from "node:assert/strict";
import { once } from "node:events";
import { get } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadingLinks, loadReadingLinkSecret } from "../src/entries/reading-links.mjs";
import { createWebServer, listLanInterfaces, workspaceAccess } from "../src/entries/web-server.mjs";
import { buildResultAttachment } from "../src/entries/wechat/result-attachment.mjs";

const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("plain workspace accepts local Host names without cookies and rejects unrelated names", async t => {
  const server = createWebServer({ workbench: { listTasks: () => [] } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  function request(path, host) {
    return new Promise((resolve, reject) => {
      const req = get({ hostname: "127.0.0.1", port, path, headers: { host } }, res => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      });
      req.once("error", reject);
    });
  }
  assert.equal(await request("/", `localhost:${port}`), 200);
  assert.equal(await request("/api/tasks", `127.0.0.1:${port}`), 200);
  assert.equal(await request("/", `unrelated.example:${port}`), 403);
  assert.equal(await request("/api/tasks", `unrelated.example:${port}`), 403);
});

test("LAN mode allows only the directly connected private IPv4 subnet of the requested interface", () => {
  const interfaces = listLanInterfaces({ lan: [{ family: "IPv4", address: "192.168.40.51", cidr: "192.168.40.51/25" }],
    public: [{ family: "IPv4", address: "203.0.113.8", cidr: "203.0.113.8/24" }] });
  assert.deepEqual(interfaces, [{ address: "192.168.40.51", prefix: 25 }]);
  const local = workspaceAccess();
  const lan = workspaceAccess(interfaces);
  const req = (peer, address = "192.168.40.51", host = address + ":8787", extra = {}) => ({
    socket: { remoteAddress: peer, localAddress: address, localPort: 8787 }, headers: { host, ...extra }
  });
  assert.equal(local(req("192.168.40.52")), false);
  assert.equal(lan(req("192.168.40.52")), true);
  assert.equal(lan(req("192.168.40.180")), false);
  assert.equal(lan(req("203.0.113.3")), false);
  assert.equal(lan(req("192.168.40.52", "10.2.0.4")), false);
  assert.equal(lan(req("192.168.40.52", "192.168.40.51", "unrelated.example:8787")), false);
  assert.equal(lan(req("10.0.0.4", "127.0.0.1")), false);
  assert.equal(lan(req("::ffff:127.0.0.1", "127.0.0.1", "localhost:8787")), true);
  assert.equal(lan(req("127.0.0.1", "127.0.0.1", "localhost:8787", { forwarded: "for=127.0.0.1" })), false);
});

test("a small uploaded video travels inside a standalone HTML file, or uses its signed media URL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-result-file-"));
  try {
    const notePath = join(directory, "note.json");
    const readingPath = join(directory, "index.html");
    const uploadPath = join(directory, "local-video.mp4");
    const source = { platform: "upload", id: "a".repeat(64) };
    const note = { title: "录播", summary: "摘要", source, highlights: [
      { start: 1, end: 2, title: "精华", summary: "有时间码" }
    ] };
    await writeFile(notePath, JSON.stringify(note));
    await writeFile(uploadPath, "example-video-bytes");
    const task = { task_id: taskId, source, note_path: notePath, reading_path: readingPath };
    const upload = { path: uploadPath, type: "video/mp4" };
    const standalone = await buildResultAttachment(task, { upload });
    assert.match(standalone.filename, /\.html$/);
    assert.ok(standalone.bytes.toString().includes(`data:video/mp4;base64,${Buffer.from("example-video-bytes").toString("base64")}`));
    assert.doesNotMatch(standalone.bytes.toString(), /local-video\.mp4|file:\/\//);
    const url = `https://notes.example/results/${taskId}/?expires=1&signature=signature`;
    const signed = await buildResultAttachment(task, { upload, readingUrl: url });
    assert.ok(signed.bytes.toString().includes(`https://notes.example/results/${taskId}/video?expires=1&amp;signature=signature`));
    assert.doesNotMatch(signed.bytes.toString(), /data:video/);
    await writeFile(readingPath, `<video src="https://cdn.example/video.mp4"></video>`);
    const external = await buildResultAttachment({ ...task, source: { platform: "douyin" } });
    assert.equal(external.bytes.toString(), `<video src="https://cdn.example/video.mp4"></video>`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a signed result opens one note and its own upload without a workbench session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-reading-"));
  let server;
  try {
    const [secret, concurrentSecret] = await Promise.all([
      loadReadingLinkSecret(directory), loadReadingLinkSecret(directory)
    ]);
    assert.equal(secret, concurrentSecret);
    let now = Date.UTC(2026, 11, 2);
    const readingLinks = createReadingLinks({ secret, baseUrl: "https://notes.example", now: () => now });
    const notePath = join(directory, "note.json");
    const readingPath = join(directory, "index.html");
    const uploadPath = join(directory, "test-video");
    const source = { platform: "upload", id: "a".repeat(64) };
    await writeFile(notePath, JSON.stringify({
      title: "录播标题", summary: "视频摘要", source,
      highlights: [{ start: 1, end: 2, title: "精华", summary: "片段内容" }]
    }));
    await writeFile(readingPath, "<p>本地阅读页</p>");
    await writeFile(uploadPath, "video-content");
    const refreshes = [];
    const workbench = {
      getVideoTask: async (id, _offset, options) => {
        assert.equal(id, taskId);
        refreshes.push(options?.refreshPlayback);
        return { task_id: id, source, status: "complete", note_path: notePath, reading_path: readingPath };
      },
      getUpload: (id) => {
        assert.equal(id, source.id);
        return { path: uploadPath, type: "video/mp4" };
      }
    };
    server = createWebServer({ workbench, dataDirectory: directory, readingLinks });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(readingLinks.urlFor(taskId));
    const proxyHeaders = { "x-forwarded-host": "notes.example" };
    const shared = await fetch(origin + url.pathname + url.search, { headers: proxyHeaders });
    assert.equal(shared.status, 200);
    const html = await shared.text();
    assert.match(html, /视频摘要/);
    assert.match(html, /https:\/\/notes\.example\/results\/[^/]+\/video\?expires=/);
    assert.doesNotMatch(html, /file:\/\//);

    const clip = await fetch(origin + url.pathname + "video" + url.search, { headers: { ...proxyHeaders, Range: "bytes=0-4" } });
    assert.equal(clip.status, 206);
    assert.equal(await clip.text(), "video");
    assert.equal((await fetch(origin + `/results/${otherId}/` + url.search)).status, 403);
    assert.equal((await fetch(origin + "/api/tasks" + url.search, { headers: proxyHeaders })).status, 403);
    assert.equal((await fetch(origin + `/uploads/${source.id}` + url.search, { headers: proxyHeaders })).status, 403);
    now += 4 * 24 * 60 * 60 * 1000;
    assert.equal((await fetch(origin + url.pathname + url.search)).status, 403);
    assert.deepEqual(refreshes, [true, false]);
  } finally {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("the public listener exposes a signed library and permanent per-note links only", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-public-reading-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = await loadReadingLinkSecret(directory);
  let now = Date.UTC(2026, 11, 2);
  const options = { secret, baseUrl: "https://notes.example", now: () => now };
  const temporaryLinks = createReadingLinks(options);
  const readingLinks = createReadingLinks({ ...options, permanent: true });
  const rangePath = join(directory, "video.mp4");
  const notePath = join(directory, "note.json");
  const source = { platform: "upload", id: "a".repeat(64) };
  await writeFile(rangePath, "video-content");
  await writeFile(notePath, JSON.stringify({
    title: "录播标题", summary: "视频摘要", source,
    highlights: [{ start: 1, end: 2, title: "精华", summary: "片段内容" }]
  }));
  const workbench = {
    listReadingNotes(limit, offset) {
      assert.equal(limit, 51);
      return offset === 0
        ? Array.from({ length: 51 }, () => ({ task_id: taskId, title: "<script>片段</script>" }))
        : [{ task_id: otherId, title: "第二页" }];
    },
    getVideoTask: async id => ({ task_id: id, source, note_path: notePath, reading_path: join(directory, "index.html") }),
    getUpload: () => ({ path: rangePath, type: "video/mp4" })
  };
  const server = createWebServer({ workbench, dataDirectory: directory, readingLinks, readingOnly: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init) => {
    const { pathname, search } = new URL(url, origin);
    return fetch(origin + pathname + search, init);
  };

  const note = new URL(readingLinks.urlFor(taskId));
  const olderLink = temporaryLinks.urlFor(taskId);
  assert.equal((await request(olderLink)).status, 200);
  now += 7 * 24 * 60 * 60 * 1000;
  assert.equal((await request(olderLink)).status, 403);

  const library = new URL(readingLinks.libraryUrl());
  assert.equal(temporaryLinks.verify(taskId, note.searchParams), false);
  assert.equal((await request(library.pathname)).status, 403);
  const listing = await request(library);
  assert.equal(listing.status, 200);
  assert.equal(listing.headers.get("cache-control"), "no-store");
  const html = await listing.text();
  assert.match(html, /&lt;script&gt;片段&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /rel="next"/);
  assert.match(await (await request(readingLinks.libraryUrl(2))).text(), /第二页/);
  assert.equal((await request(note.pathname + library.search)).status, 403);
  assert.equal((await request(library.pathname + note.search)).status, 403);
  assert.equal((await request(`/results/${otherId}/` + note.search)).status, 403);
  assert.equal((await request(note.pathname + "video", { method: "HEAD" })).status, 403);
  const shared = await request(note);
  assert.match(await shared.text(), /视频摘要/);
  const clip = await request(note.pathname + "video" + note.search, { headers: { Range: "bytes=6-12" } });
  assert.equal(clip.status, 206);
  assert.equal(await clip.text(), "content");
  for (const path of ["/", "/api/tasks", "/api/wechat/conversation", `/notes/${taskId}/`, `/uploads/${source.id}`]) {
    assert.equal((await request(path + library.search)).status, 404);
  }
  assert.equal((await request("/api/upload" + library.search, { method: "POST", body: "no" })).status, 404);
});
