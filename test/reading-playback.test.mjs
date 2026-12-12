import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

function archive(store, key) {
  const source = { platform: "upload", id: key.repeat(64), title: "合成录播", duration_seconds: 2700 };
  const task = store.registerSource("upload:" + source.id, source);
  const transcript = [{ start: 1378, end: 1385, text: "采访时检查背景噪声。" }];
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
  store.saveNote(task.id, { title: source.title, source, summary: "录音要点", cleaned_transcript: transcript,
    highlights: [{ start: 1378, end: 1385, title: "噪声", summary: "检查背景噪声" }] });
  return task.id;
}

test("playback and timestamped notes survive reopen, without changing read state, quiz, archive or personal text", async t => {
  const folder = await mkdtempDisposable(join(tmpdir(), "playback-store-"));
  const database = join(folder.path, "data.sqlite");
  const mobile = openStore(database);
  const desktop = openStore(database);
  t.after(async () => { mobile.close(); desktop.close(); await folder.remove(); });
  const id = archive(mobile, "a");
  const other = archive(mobile, "b");
  const before = mobile.findById(id);
  const first = mobile.readingPlayback;
  const second = desktop.readingPlayback;
  const empty = { position: null, revision: 0, annotations: [] };
  assert.deepEqual(first.get(id), empty);
  assert.throws(() => first.get("missing"), { statusCode: 404 });
  for (const position of [-1, 2701, Infinity, "23:00", null]) {
    assert.throws(() => first.savePosition(id, { position, revision: 0 }), { statusCode: 400 });
  }
  const saved = first.savePosition(id, { position: 1380.25, revision: 0 });
  assert.deepEqual(second.get(id), { ...saved, annotations: [] });
  assert.throws(() => second.savePosition(id, { position: 18, revision: 0 }), { statusCode: 409 });
  assert.equal(second.savePosition(id, { position: 1380.25, revision: 0 }).revision, 1);
  assert.equal(second.savePosition(id, { position: 1382, revision: 1 }).revision, 2);
  const item = { position: 1381.25, text: "尝试保留门外的环境声。" };
  const key = "1".repeat(32);
  first.saveAnnotation(id, key, item);
  second.saveAnnotation(id, key, item);
  assert.throws(() => second.saveAnnotation(id, key, { ...item, text: "换一条" }), { statusCode: 409 });
  for (const text of ["", " ", "a".repeat(4097)]) {
    assert.throws(() => first.saveAnnotation(id, key, { ...item, text }), { statusCode: 400 });
  }
  const earlier = { position: 120, text: "早期设置" };
  const next = "2".repeat(32);
  second.saveAnnotation(id, next, earlier);
  assert.deepEqual(first.get(other), empty);
  const reopened = openStore(database);
  try {
    assert.deepEqual(reopened.readingPlayback.get(id), { position: 1382, revision: 2,
      annotations: [{ ...earlier, id: next }, { ...item, id: key }] });
    reopened.readingPlayback.removeAnnotation(other, key);
    reopened.readingPlayback.removeAnnotation(id, next);
    assert.deepEqual(first.get(id).annotations, [{ ...item, id: key }]);
    assert.deepEqual(reopened.readingFeedback.get(id), { read_at: null, prepared: false, questions: [] });
    assert.deepEqual(reopened.readingFeedback.getPersonalText(id), { text: "", revision: 0 });
    assert.deepEqual(reopened.findById(id), before);
  } finally { reopened.close(); }
});

test("only the signed-in owner can read or change a note's position and annotations", async t => {
  const folder = await mkdtempDisposable(join(tmpdir(), "playback-http-"));
  const store = openStore(":memory:");
  const id = archive(store, "f");
  const workbench = createWorkbench({ store, dataDirectory: folder.path });
  const origin = "https://notes.example";
  const owner = { Origin: origin, Cookie: "synthetic=owner" };
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64) });
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === owner.Cookie };
  const server = createWebServer({ dataDirectory: folder.path, readingOnly: true, workbench, remoteWorkspace, readingLinks });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await folder.remove();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, headers = owner, input, method = input ? "PUT" : "GET") => fetch(base + path, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: input && JSON.stringify(input),
  });
  const api = `/api/notes/${id}/playback`;
  const signed = new URL(readingLinks.urlFor(id));
  const shared = signed.pathname + signed.search;
  const annotation = api + "/annotations/" + "1".repeat(32);
  const progress = { position: 1380.987, revision: 0 };
  const thought = { position: 1380.987, text: "仅本人可见的摘记" };
  assert.equal((await request(api + signed.search, {})).status, 401);
  assert.equal((await request(api, { Origin: origin }, progress)).status, 401);
  assert.equal((await request(api, { ...owner, Origin: "https://other.example" }, progress)).status, 403);
  assert.equal((await request(annotation, { Origin: origin }, thought)).status, 401);
  assert.equal((await request(api, owner, progress)).status, 200);
  assert.equal((await request(annotation, owner, thought)).status, 200);
  assert.equal((await request(annotation, { Origin: origin }, undefined, "DELETE")).status, 401);
  const state = await (await request(api)).json();
  assert.equal(state.position, thought.position);
  assert.equal(state.annotations[0].text, thought.text);
  assert.match(await (await request(shared)).text(), /reading-playback\.js/);
  for (const response of [await request(shared, {}), await request(shared + "&download=html"),
    await request("/notes/" + id + "/?preview=share")]) {
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /仅本人可见的摘记|1380\.987|reading-playback\.js|时间码摘记/);
  }
  assert.equal((await request(annotation, owner, undefined, "DELETE")).status, 200);
  assert.deepEqual((await (await request(api)).json()).annotations, []);
});
