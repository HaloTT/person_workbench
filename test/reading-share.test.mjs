import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { configureReadingLinks, createReadingLinks, loadReadingLinkSecret } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const origin = "https://notes.example";
const env = { WORKBENCH_WECHAT_PUBLIC_BASE_URL: origin, WORKBENCH_WECHAT_PERMANENT_READING_LINKS: "1" };
const owner = { Cookie: "synthetic=owner", Origin: origin };
const privateText = /私密目标|私密参照|私密理由|私密标题|私密文字|对你值得看|id="reading-feedback"|reading-share\.js|data-agent-note|\/agent\.js/;

async function sharedUpload(t) {
  const directory = await mkdtempDisposable(join(tmpdir(), "reading-share-"));
  const database = join(directory.path, "workbench.sqlite");
  const store = openStore(database);
  const workbench = createWorkbench({ store, readingFeedback: store.readingFeedback, dataDirectory: directory.path });
  const links = await configureReadingLinks(directory.path, env);
  const issuer = await configureReadingLinks(directory.path, env);
  const remoteWorkspace = { origin, hasSession: request => request.headers.cookie === owner.Cookie };
  const server = createWebServer({ workbench, agentChat: {}, readingLinks: links, dataDirectory: directory.path, readingOnly: true, remoteWorkspace });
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
  const request = (url, headers = {}, method = "GET", input) =>
    fetch(new URL(url, origin).href.replace(origin, base), { headers, method, body: input && JSON.stringify(input) });
  const page = async (...args) => {
    const response = await request(...args);
    assert.equal(response.status, 200);
    return response.text();
  };
  return { id, other, goal, store, database, directory, links, issuer, request, page, workbench };
}

test("the LAN workspace keeps direct reading but shared links get the visitor view without private tools", async t => {
  const { id, links, issuer, workbench, directory } = await sharedUpload(t);
  const server = createWebServer({ workbench: { ...workbench, topics: {}, library: {} },
    readingLinks: links, dataDirectory: directory.path, lanInterfaces: [{ address: "192.168.7.1", prefix: 24 }] });
  const [handle] = server.listeners("request");
  const request = async url => {
    const req = { method: "GET", url, complete: true, headers: { host: "192.168.7.1:8787" },
      socket: { localAddress: "192.168.7.1", localPort: 8787, remoteAddress: "192.168.7.2" } };
    const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(body) { this.body = body; } };
    await handle(req, res);
    assert.equal(res.status, 200);
    return res.body;
  };
  const url = new URL(issuer.urlFor(id));
  const visitor = await request(url.pathname + url.search);
  assert.match(visitor, /普通摘要/);
  assert.doesNotMatch(visitor, privateText);
  const direct = await request("/notes/" + id + "/");
  assert.match(direct, /id="reading-feedback"/);
  for (const html of [direct, visitor]) {
    assert.doesNotMatch(html, /reading-topics\.js|reading-revision\.js|library-comparisons\.js/);
  }
});

test("owner preview, downloads and signed links stay public-only, and rotating one note invalidates every old route", async t => {
  const { id, other, goal, directory, links, issuer, request, page } = await sharedUpload(t);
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
    assert.ok(header.includes(`data-agent-note="${id}"`));
    assert.match(html, /src="\/agent\.js"/);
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

test("merged receipts share progress and one revocation, while old signatures still bind to their original video path", async t => {
  const { id, other, store, database, directory, links, issuer, request, page } = await sharedUpload(t);
  // Reopen the same on-disk layout as failed receipts merged into a recovered upload.
  const receipts = ["one", "two"].map(key => store.recordResolutionFailure("https://example.invalid/" + key, {
    stage: "resolution", message: "合成失败回执",
  }).id);
  const db = new DatabaseSync(database);
  try {
    const merge = db.prepare("UPDATE submissions SET merged_into = ? WHERE id = ?");
    for (const receipt of receipts) merge.run(id, receipt);
  } finally { db.close(); }
  const [alias, sibling] = receipts;
  const share = key => "/api/notes/" + key + "/share";
  const playback = key => "/api/notes/" + key + "/playback";
  const issue = async key => (await (await request(share(key), owner, "POST")).json()).url;
  const signedPath = short => links.resolveShort(new URL(short).pathname.slice(3));
  const asVideo = path => path.replace("/?", "/video?");
  const original = issuer.urlFor(id);
  const before = issuer.urlFor(alias);
  const oldPath = signedPath(before);
  const legacy = createReadingLinks({ baseUrl: origin, secret: await loadReadingLinkSecret(directory.path) }).urlFor(sibling);
  assert.equal(await issue(alias), original);
  for (const path of ["/notes/" + alias + "/#t=1.25,3.5", before]) {
    const html = await page(path, owner);
    assert.ok(html.includes('data-endpoint="' + playback(id) + '"'));
    assert.ok(html.includes('data-reading-share="' + share(id) + '"'));
  }
  assert.equal((await request(playback(alias))).status, 401);
  assert.equal((await request(share(alias), { Origin: origin }, "DELETE")).status, 401);
  const json = { ...owner, "Content-Type": "application/json" };
  assert.equal((await request(playback(alias), json, "PUT", { position: 1.75, revision: 0 })).status, 200);
  const annotation = "/annotations/" + "1".repeat(32);
  assert.equal((await request(playback(id) + annotation, json, "PUT", { position: 2, text: "私密摘记" })).status, 200);
  for (const key of [id, alias, sibling]) {
    const state = await (await request(playback(key), owner)).json();
    assert.equal(state.position, 1.75);
    assert.equal(state.annotations[0].text, "私密摘记");
  }
  assert.equal((await request(playback(sibling) + annotation, owner, "DELETE")).status, 200);
  assert.deepEqual(store.readingPlayback.get(id).annotations, []);
  assert.equal(store.readingPlayback.get(other).position, null);
  for (const path of [oldPath, legacy]) {
    const html = await page(path);
    assert.ok(html.includes(new URL(asVideo(path), origin).pathname));
    assert.doesNotMatch(html, privateText);
    assert.doesNotMatch(await page(path + "&download=html"), privateText);
    assert.equal((await request(asVideo(path), { Range: "bytes=1-3" })).status, 206);
    assert.equal((await request(asVideo(path), {}, "HEAD")).status, 200);
  }
  assert.equal((await request(oldPath.replace(alias, id))).status, 403);
  assert.equal((await request(asVideo(oldPath).replace(alias, sibling))).status, 403);
  assert.equal((await request(share(id), owner, "DELETE")).status, 200);
  const fresh = await issue(alias);
  assert.notEqual(fresh, original);
  assert.equal(fresh, await issue(sibling));
  assert.equal(fresh, issuer.urlFor(id));
  assert.doesNotMatch(await page(fresh), privateText);
  for (const path of [original, before, oldPath, legacy, oldPath + "&download=html", asVideo(oldPath), asVideo(legacy)]) {
    assert.equal((await request(path)).status, 403);
  }
  assert.equal((await request(asVideo(oldPath), {}, "HEAD")).status, 403);
  assert.equal((await request(share(sibling), owner, "DELETE")).status, 200);
  assert.equal((await request(fresh)).status, 403);
  assert.equal((await request(asVideo(signedPath(fresh)), { Range: "bytes=1-3" })).status, 403);
  const again = await issue(id);
  assert.equal(again, await issue(alias));
  assert.equal((await request(asVideo(signedPath(again)), { Range: "bytes=1-3" })).status, 206);
  assert.match(await page(issuer.urlFor(other)), /保留的笔记/);
});
