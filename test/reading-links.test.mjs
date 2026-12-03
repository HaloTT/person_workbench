import assert from "node:assert/strict";
import { once } from "node:events";
import { get } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadingLinks, loadReadingLinkSecret } from "../src/entries/reading-links.mjs";
import { createWebServer, listLanInterfaces, workspaceAccess } from "../src/entries/web-server.mjs";
import { buildResultAttachment } from "../src/entries/wechat/result-attachment.mjs";
import { renderVideoNote } from "../src/video-notes/render.mjs";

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

test("a WeChat attachment contains the same text-only upload note", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-result-file-"));
  try {
    const readingPath = join(directory, "index.html");
    const source = { platform: "upload", id: "a".repeat(64) };
    const note = { title: "录播", summary: "摘要", source, highlights: [
      { start: 1, end: 2, title: "精华", summary: "有时间码" }
    ] };
    const html = await renderVideoNote(note, { output: readingPath });
    await writeFile(readingPath, html);
    const standalone = await buildResultAttachment({ task_id: taskId }, async () => html);
    assert.match(standalone.filename, /\.html$/);
    assert.equal(standalone.bytes.toString(), html);
    assert.match(html, /class="reading-only"/);
    assert.doesNotMatch(html, /<video\b|\/uploads\//);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a signed result opens the upload note without a player or workbench session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-reading-"));
  let server;
  try {
    const [secret, concurrentSecret] = await Promise.all([
      loadReadingLinkSecret(directory), loadReadingLinkSecret(directory)
    ]);
    assert.equal(secret, concurrentSecret);
    let now = Date.UTC(2026, 11, 2);
    const readingLinks = createReadingLinks({ secret, baseUrl: "https://notes.example", now: () => now });
    const readingPath = join(directory, "index.html");
    const uploadPath = join(directory, "test-video");
    const source = { platform: "upload", id: "a".repeat(64) };
    await writeFile(readingPath, await renderVideoNote({
      title: "录播标题", summary: "视频摘要", source,
      highlights: [{ start: 1, end: 2, title: "精华", summary: "片段内容" }]
    }, { output: readingPath }));
    await writeFile(uploadPath, "video-content");
    const refreshes = [];
    const workbench = {
      renderReadingPage: async (id, options) => {
        assert.equal(id, taskId);
        refreshes.push(options.refreshPlayback);
        return readFile(readingPath, "utf8");
      },
      getVideoTask: async id => ({ task_id: id, source, status: "complete" }),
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
    assert.match(html, /class="reading-only"/);
    assert.doesNotMatch(html, /<video\b|\/uploads\/|file:\/\//);

    const clip = await fetch(origin + url.pathname + "video" + url.search, { headers: { ...proxyHeaders, Range: "bytes=0-4" } });
    assert.equal(clip.status, 206);
    assert.equal(await clip.text(), "video");
    assert.equal((await fetch(origin + `/results/${otherId}/` + url.search)).status, 403);
    assert.equal((await fetch(origin + "/api/tasks" + url.search, { headers: proxyHeaders })).status, 403);
    assert.equal((await fetch(origin + `/uploads/${source.id}` + url.search, { headers: proxyHeaders })).status, 403);
    now += 4 * 24 * 60 * 60 * 1000;
    assert.equal((await fetch(origin + url.pathname + url.search)).status, 403);
    assert.deepEqual(refreshes, [true]);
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
  const readingPath = join(directory, "index.html");
  const source = { platform: "upload", id: "a".repeat(64) };
  await writeFile(rangePath, "video-content");
  await writeFile(readingPath, await renderVideoNote({
    title: "录播标题", summary: "视频摘要", source,
    highlights: [{ start: 1, end: 2, title: "精华", summary: "片段内容" }]
  }, { output: readingPath }));
  const workbench = {
    listReadingNotes(limit, offset) {
      assert.equal(limit, 51);
      return offset === 0
        ? Array.from({ length: 51 }, () => ({ task_id: taskId, title: "<script>片段</script>" }))
        : [{ task_id: otherId, title: "第二页" }];
    },
    renderReadingPage: () => readFile(readingPath, "utf8"),
    getVideoTask: async id => ({ task_id: id, source, status: "complete" }),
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
