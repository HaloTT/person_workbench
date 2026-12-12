import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishPluginReadingPage } from "../src/entries/plugin-reading.mjs";
import { configureReadingLinks, createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

const taskId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const noteCode = "a".repeat(22);
const pluginCode = "b".repeat(22);
const libraryCode = "c".repeat(22);
const privateCode = "d".repeat(22);
const externalCode = "e".repeat(22);
const uploadCode = "f".repeat(22);

function relative(value) {
  const url = new URL(value);
  return url.pathname + url.search;
}

test("short reading routes serve signed content directly and cannot reach private or external paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-short-reading-"));
  let server;
  try {
    let now = Date.UTC(2026, 11, 2);
    const options = { secret: "a".repeat(64), baseUrl: "https://notes.example", now: () => now };
    const canonical = createReadingLinks(options);
    const permanent = createReadingLinks({ ...options, permanent: true });
    const notePath = join(directory, "example.html");
    const source = { platform: "upload", id: "0".repeat(64) };
    await writeFile(notePath, "<html><head></head><body><main><header></header><h1>录像笔记</h1></main></body></html>");
    const note = relative(canonical.urlFor(taskId));
    const plugin = relative(await publishPluginReadingPage({ dataDirectory: directory, readingLinks: canonical,
      id: "example", pluginId: "test-plugin", html: "<h1>插件阅读页</h1>" }));
    const library = relative(permanent.libraryUrl());
    const records = new Map([
      [noteCode, note],
      [pluginCode, plugin],
      [libraryCode, library],
      [privateCode, "/api/tasks"],
      [externalCode, "//other.example" + note],
      [uploadCode, note.replace("/?", "/video?")],
    ]);
    const readingLinks = { ...permanent, resolveShort: code => records.get(code) ?? null };
    const workbench = {
      readingFeedback: {},
      renderReadingPage(id) {
        assert.equal(id, taskId);
        return readFile(notePath, "utf8");
      },
      listReadingNotes: (_limit, offset) => offset === 0 ? [{ task_id: taskId, title: "录像笔记" }] : [],
    };
    server = createWebServer({ workbench, dataDirectory: directory, readingLinks, readingOnly: true,
      remoteWorkspace: { origin: options.baseUrl, hasSession: () => false } });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const forwarded = { "x-forwarded-host": "notes.example" };
    const request = (path, init) => fetch(base + path, { headers: forwarded, redirect: "manual", ...init });

    const shortPath = "/s/" + noteCode + "?signature=irrelevant&from=singlemessage";
    const response = await request(shortPath);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.url, base + shortPath);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    const html = await response.text();
    assert.match(html, /录像笔记/u);
    assert.doesNotMatch(html, /id="reading-feedback"/u);
    const downloadHref = html.match(/href="([^"]+)" download>下载 HTML/)[1].replaceAll("&amp;", "&");
    assert.equal(downloadHref, note + "&download=html");
    const download = await request(downloadHref);
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition"), /^attachment;.*\.html"/);
    assert.doesNotMatch(await download.text(), /reading-feedback|下载 HTML/);
    assert.equal((await request(downloadHref.replace(/signature=[^&]+/, "signature=wrong"))).status, 403);
    assert.equal((await request(note)).status, 200);
    assert.equal((await request("/api/reading-feedback/" + taskId)).status, 401);

    const pluginResponse = await request("/s/" + pluginCode);
    assert.equal(pluginResponse.status, 200);
    assert.match(pluginResponse.headers.get("content-security-policy"), /sandbox allow-top-navigation-by-user-activation/u);
    assert.match(await pluginResponse.text(), /插件阅读页/u);
    const libraryResponse = await request(library);
    assert.equal(libraryResponse.status, 200);
    assert.match(await libraryResponse.text(), /录像笔记/u);

    for (const code of [privateCode, externalCode, uploadCode, libraryCode, "z".repeat(22)]) {
      const denied = await request("/s/" + code);
      assert.equal(denied.status, 404);
      assert.equal(denied.headers.get("location"), null);
    }
    for (const method of ["HEAD", "POST"]) {
      assert.equal((await request("/s/" + noteCode, { method })).status, 404);
    }

    now += 4 * 24 * 60 * 60 * 1000;
    assert.equal((await request(downloadHref)).status, 403);
    assert.equal((await request("/s/" + noteCode)).status, 403);
    records.delete(noteCode);
    assert.equal((await request("/s/" + noteCode)).status, 404);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("a reading address issued in one process stays short and opens after reopening the store", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-short-reading-store-"));
  const env = { WORKBENCH_WECHAT_PUBLIC_BASE_URL: "https://notes.example", WORKBENCH_WECHAT_PERMANENT_READING_LINKS: "1" };
  let issuer;
  let reader;
  let server;
  try {
    issuer = await configureReadingLinks(directory, env);
    const url = new URL(await publishPluginReadingPage({ dataDirectory: directory, readingLinks: issuer,
      id: "saved", pluginId: "test-plugin", html: "<h1>跨进程阅读</h1>" }));
    assert.equal(url.origin, env.WORKBENCH_WECHAT_PUBLIC_BASE_URL);
    assert.match(url.pathname, /^\/s\/[A-Za-z0-9_-]{22}$/u);
    assert.equal(url.search, "");
    issuer.close();
    issuer = undefined;

    reader = await configureReadingLinks(directory, env);
    server = createWebServer({ workbench: {}, dataDirectory: directory, readingLinks: reader, readingOnly: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const result = await fetch(`http://127.0.0.1:${server.address().port}` + url.pathname, { redirect: "manual" });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "<h1>跨进程阅读</h1>");
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    reader?.close();
    issuer?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
