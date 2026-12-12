import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configureReadingLinks, createReadingLinks, loadReadingLinkSecret } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const origin = "https://notes.example";
const env = { WORKBENCH_WECHAT_PUBLIC_BASE_URL: origin, WORKBENCH_WECHAT_PERMANENT_READING_LINKS: "1" };
const owner = { Cookie: "synthetic=owner", Origin: origin };
const privateText = /私密目标|私密参照|私密理由|私密标题|私密文字|对你值得看|id="reading-feedback"|reading-share\.js/;

test("owner preview, downloads and signed links stay public-only, and rotating one note invalidates every old route", async t => {
  const directory = await mkdtempDisposable(join(tmpdir(), "reading-share-"));
  const store = openStore(":memory:");
  const workbench = createWorkbench({ store, readingFeedback: store.readingFeedback, dataDirectory: directory.path });
  const links = await configureReadingLinks(directory.path, env);
  const issuer = await configureReadingLinks(directory.path, env);
  const remoteWorkspace = { origin, hasSession: request => request.headers.cookie === owner.Cookie };
  const server = createWebServer({ workbench, readingLinks: links, dataDirectory: directory.path, readingOnly: true, remoteWorkspace });
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    links.close();
    issuer.close();
    await workbench.close();
    await directory.remove();
  });

  const range = { start: 1.25, end: 3.5 };
  const goal = store.goals.save({ title: "私密目标" });
  function saveNote(key, title, ref) {
    const source = { id: key.repeat(64), platform: "upload", media_type: "video/mp4", title };
    const task = store.registerSource("upload:" + source.id, source);
    const transcript = [{ ...range, text: "普通逐字稿" }];
    store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
    store.saveNote(task.id, { source, title, summary: "普通摘要", cleaned_transcript: transcript,
      highlights: [{ ...range, title: "普通精华", summary: "普通片段" }],
      personal_points: ref ? [{ ...range, title: "私密标题", reason: "私密理由", goal_id: goal.id, goal_title: goal.title,
        coverage: "additional", comparison: { ...range, type: "wiki", title: "私密参照", task_id: ref } }] : [] });
    return task.id;
  }
  const other = saveNote("a", "保留的笔记");
  const id = saveNote("b", "撤销的笔记", other);
  store.readingFeedback.savePersonalText(id, { text: "私密文字", revision: 0 });
  await mkdir(join(directory.path, "uploads"));
  await writeFile(join(directory.path, "uploads", "b".repeat(64)), "synthetic-content");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (url, headers = {}, method = "GET") =>
    fetch(new URL(url, origin).href.replace(origin, base), { headers, method });
  const page = async (...args) => {
    const response = await request(...args);
    assert.equal(response.status, 200);
    return response.text();
  };
  const home = "/notes/" + id + "/";
  const api = "/api/notes/" + id + "/share";
  const short = issuer.urlFor(id);
  const second = issuer.urlFor(other);
  const signed = links.resolveShort(new URL(short).pathname.slice(3));
  const video = signed.replace("/?", "/video?");
  const legacy = createReadingLinks({ baseUrl: origin, secret: await loadReadingLinkSecret(directory.path) }).urlFor(id);
  const library = issuer.libraryUrl();
  for (const path of [home, short]) {
    const html = await page(path, owner);
    assert.match(html, /私密目标/);
    assert.match(html, /私密理由/);
    assert.match(html, /私密参照/);
    assert.match(html, /预览别人看到的内容/);
    assert.match(html, /已下载的文件无法收回/);
    const header = html.slice(html.indexOf("<body>")).match(/<header>.*?<\/header>/)[0];
    assert.match(header, /下载 HTML/);
    assert.match(header, /阅读反馈/);
    assert.match(header, /我的笔记/);
  }
  assert.equal((await request(home + "?preview=share")).status, 401);
  for (const script of ["reading-feedback", "reading-playback", "reading-share", "reading-title", "reading-personal-text"]) {
    assert.equal((await request("/" + script + ".js")).status, 401);
    assert.equal((await request("/" + script + ".js", owner)).status, 200);
  }
  for (const html of [await page(short), await page(signed), await page(legacy), await page(home + "?preview=share", owner),
    await page(home + "?download=html", owner), await page(signed + "&download=html"), await page(signed + "&download=html", owner)]) {
    assert.match(html, /普通摘要/);
    assert.match(html.replace(/<[^>]+>/gu, ""), /普通逐字稿/);
    assert.doesNotMatch(html, privateText);
    assert.doesNotMatch(html, /<script[^>]+src="\/reading-/);
    assert.ok(!html.includes(other) && !html.includes(goal.id));
  }
  assert.match(await page(library), /撤销的笔记/);
  assert.equal((await request(video, { Range: "bytes=1-3" })).status, 206);
  assert.equal((await request(api, { Origin: origin }, "DELETE")).status, 401);
  assert.equal((await request(api, { ...owner, Origin: "https://other.example" }, "DELETE")).status, 403);
  assert.equal((await request(api, owner, "DELETE")).status, 200);
  for (const path of [short, signed, legacy, video, signed + "&download=html"]) {
    assert.equal((await request(path)).status, 403);
  }
  assert.equal((await request(video, {}, "HEAD")).status, 403);
  assert.match(await page(home, owner), /私密目标/);
  assert.doesNotMatch(await page(library), /撤销的笔记/);
  assert.match(await page(library), /保留的笔记/);
  assert.match(await page(second), /保留的笔记/);
  const fresh = (await (await request(api, owner, "POST")).json()).url;
  assert.notEqual(fresh, short);
  assert.equal(issuer.urlFor(id), fresh);
  assert.doesNotMatch(await page(fresh), privateText);
  const reopened = await configureReadingLinks(directory.path, env);
  try {
    assert.equal(reopened.urlFor(id), fresh);
    assert.equal(reopened.verify(id, new URL(signed, origin).searchParams), false);
  } finally { reopened.close(); }
});
