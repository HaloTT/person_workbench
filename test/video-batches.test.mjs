import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createFavoritePreviews } from "../src/entries/favorite-previews.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createVideoDiscovery, openVideoDiscoveryStore } from "../src/submissions/video-discoveries.mjs";
import { parseSubtitles } from "../src/submissions/video-recovery.mjs";
import { event, fixture, finished, item, query, subtitles, syntheticWebm } from "./fixtures/video-batches.mjs";

test("partial searches keep ordered results, preserve completed notes, and retry only failed items across processes", async t => {
  const db = new DatabaseSync(":memory:");
  const calls = [];
  const events = ["101", "102", "103"].map(event);
  let fail = true;
  const options = {
    store: openVideoDiscoveryStore(db), search: async () => ({ events }),
    async submitVideo(url) {
      calls.push(url);
      if (url === events[1].original && fail) throw new Error("无法获取来源 https://example.test/secret");
      return { status: "complete", task_id: "note-" + calls.length };
    }
  };
  const web = createVideoDiscovery(options);
  const worker = createVideoDiscovery(options);
  t.after(async () => { await web.close(); await worker.close(); db.close(); });
  const id = web.submit(query).id;
  const initial = await finished(web, id);
  assert.equal(initial.completed, 2);
  assert.equal(initial.total, 3);
  assert.equal(initial.partial, true);
  assert.deepEqual(initial.notes.map(note => note.original), events.map(event => event.original));
  assert.equal(initial.notes[1].failure_stage, "source");
  assert.doesNotMatch(initial.notes[1].error, /secret/);
  assert.throws(() => web.recover(id, 1), /失败项/);
  assert.throws(() => web.recover(id, 5), /失败项/);
  fail = false;
  assert.equal(web.redo(id, false).id, id);
  assert.throws(() => worker.recover(id, 2), /等待/);
  const final = await finished(web, id);
  assert.equal(final.completed, 3);
  assert.deepEqual(final.notes[0], initial.notes[0]);
  assert.deepEqual(final.notes[2], initial.notes[2]);
  assert.equal(final.notes[1].attempts, 2);
  assert.deepEqual(calls, [...events.map(event => event.original), events[1].original]);
  assert.throws(() => worker.redo(id, false), /没有需要重试/);
});

test("legacy mixed receipts keep stable item numbers", async t => {
  const db = new DatabaseSync(":memory:");
  const store = openVideoDiscoveryStore(db);
  const events = ["301", "302", "303"].map(event);
  const notes = events.map(({ title, original }, i) => ({ title, original, ...(!i ? { note_id: "existing" } : { error: "失败" }) }));
  const row = store.create(query, { events });
  store.finish(row.id, store.claim(row.id), "complete", { notes });
  const calls = [];
  const service = createVideoDiscovery({ store, async submitVideo(url) {
    calls.push(url);
    return { status: "complete", task_id: "new" };
  } });
  t.after(async () => { await service.close(); db.close(); });
  assert.equal(service.get(row.id).completed, 1);
  const result = await finished(service, service.recover(row.id, 3).id);
  assert.equal(result.completed, 2);
  assert.deepEqual(result.notes[1], notes[1]);
  assert.deepEqual(calls, [events[2].original]);
});

test("reclaimed work skips settled items and keeps the previous failure available for repair", async t => {
  const db = new DatabaseSync(":memory:");
  const store = openVideoDiscoveryStore(db);
  const events = ["311", "312", "313"].map(event);
  const row = store.create(query, { events });
  const token = store.claim(row.id);
  const notes = events.map(({ title, original }) => ({ title, original }));
  notes[0].note_id = "saved";
  notes[1].error = "无法转录";
  notes[2].stage = "source";
  store.progress(row.id, token, { notes, stage: "source" });
  db.prepare("UPDATE video_discoveries SET lease_until=0 WHERE id=?").run(row.id);
  const calls = [];
  const service = createVideoDiscovery({ store, async submitVideo(url) {
    calls.push(url);
    return { status: "complete", task_id: "new" };
  } });
  t.after(async () => { await service.close(); db.close(); });
  assert.equal(service.submit(query).id, row.id);
  const result = await finished(service, row.id);
  assert.equal(result.completed, 2);
  assert.deepEqual(result.notes[1], notes[1]);
  assert.deepEqual(calls, [events[2].original]);
});

test("batch pagination is stable, and an empty preview never submits a task", async t => {
  const db = new DatabaseSync(":memory:");
  const store = openVideoDiscoveryStore(db);
  const service = createVideoDiscovery({ store });
  t.after(async () => { await service.close(); db.close(); });
  assert.throws(() => service.submitBatch("empty", "测试", []), /选择/);
  for (let n = 1; n <= 11; n++) {
    const row = store.createBatch(String(n), "合成批次", { events: [] }, {});
    store.finish(row.id, store.claim(row.id), "complete", { notes: [{ note_id: String(n) }] });
  }
  const first = service.listBatches();
  assert.equal(first.batches.length, 10);
  assert.equal(first.next, 2);
  const last = service.listBatches(first.next);
  assert.deepEqual(last.batches.map(batch => batch.id), [1]);
  assert.equal(last.next, null);
});

test("SRT and WebVTT require timed, nonempty and ordered cues within the confirmed original", () => {
  assert.deepEqual(parseSubtitles(subtitles, 2), [{ start: 0.1, end: 1.2, text: "测试字幕。" }]);
  assert.equal(parseSubtitles("WEBVTT\n\n00:00.100 --> 00:01.400 align:start\n示例\n第二行", 2)[0].text, "示例 第二行");
  for (const text of ["", "只有文字", subtitles.repeat(2), subtitles + "\n00:00.000 --> 00:00.500\n提前",
    "00:02.000 --> 00:01.000\n倒序", "00:00.000 --> 00:03.000\n越界"]) {
    assert.throws(() => parseSubtitles(text, 2), /字幕|时间/);
  }
});

test("web recovery verifies the original and clock before accepting subtitles, without reprocessing successes", async t => {
  const { discovery, post, calls, workbench } = await fixture(t);
  const { discovery: task } = await (await post("/api/submissions", { share_text: query })).json();
  const initial = await finished(discovery, task.id);
  const failed = initial.notes[1];
  assert.equal(failed.failure_stage, "transcript");
  assert.equal(failed.duration_seconds, 2);
  assert.deepEqual(calls.summaries, ["101", "103"]);
  const base = "/api/video-discoveries/" + task.id + "/items/";
  const input = { original: failed.original, confirmed: true, duration_seconds: 2, subtitles };
  for (const change of [{ original: item("101").url }, { confirmed: false }, { duration_seconds: 4 },
    { subtitles: "00:01.000 --> 00:09.000\n超时" }, { recording: { id: "forged" }, subtitles: "" }]) {
    assert.equal((await post(base + "2/subtitles", { ...input, ...change })).status, 400);
  }
  assert.equal((await post(base + "1/retry", {})).status, 400);
  assert.equal((await post(base + "2/subtitles", input)).status, 202);
  const final = await finished(discovery, task.id);
  assert.equal(final.completed, 3);
  assert.equal(final.notes[1].supplied, "subtitles");
  assert.equal(workbench.getTranscript(final.notes[1].note_id).transcript[0].text, "测试字幕。");
  assert.deepEqual(calls.summaries, ["101", "103", "102"]);
  assert.deepEqual(calls.transcripts, ["101", "102", "103"]);
  assert.equal((await post(base + "2/subtitles", input)).status, 400);
});

test("previews are explicit, paged, deduplicated, bound to checked IDs, and submitted once with a persistent batch", async t => {
  const { discovery, calls, origin, post, root } = await fixture(t);
  const base = "/api/favorite-batches";
  const list = async () => (await fetch(origin + base)).json();
  assert.deepEqual(await list(), { batches: [], next: null });
  assert.deepEqual(calls.pages, []);
  assert.equal((await post(base + "/preview", {}, { origin: "https://elsewhere.test" })).status, 403);
  const first = await (await post(base + "/preview", {})).json();
  assert.equal(first.more, true);
  const { preview } = first;
  const more = await (await post(base + "/more", { preview })).json();
  assert.deepEqual(more.items.map(item => item.id), ["203"]);
  assert.deepEqual(calls.pages, [undefined, "99"]);
  for (const ids of [[], ["999"], ["201", "201"]]) {
    assert.equal((await post(base + "/submit", { preview, ids })).status, 400);
  }
  assert.deepEqual(discovery.list(), []);
  const select = () => post(base + "/submit", { preview, ids: ["201", "203"] }).then(response => response.json());
  const [one, two] = await Promise.all([select(), select()]);
  assert.equal(one.id, two.id);
  assert.equal((await finished(discovery, one.id)).completed, 2);
  assert.deepEqual(calls.sources, ["201", "203"]);
  assert.equal((await list()).batches[0].title, "最近收藏");
  const db = new DatabaseSync(join(root, "synthetic.sqlite"));
  try {
    const stored = openVideoDiscoveryStore(db).batches(Number.MAX_SAFE_INTEGER);
    assert.equal(stored.length, 1);
    assert.equal(JSON.parse(stored[0].result).completed, 2);
    assert.doesNotMatch(stored[0].result, /合成课程 202/);
  } finally { db.close(); }
});

test("named previews wait for confirmation and can cancel without queuing", async () => {
  const previews = createFavoritePreviews({}, {
    async readFolder(title, { waitForSelection }) {
      await waitForSelection();
      return { title, items: [item("201")] };
    }
  });
  try {
    const first = await previews.preview({ folder: "示例收藏" });
    assert.equal(first.waiting, true);
    assert.throws(() => previews.submit(first.preview, ["201"]), /勾选/);
    const result = await previews.confirm(first.preview);
    assert.deepEqual(result.items, [item("201")]);
    const next = await previews.preview({ folder: "另一个收藏" });
    previews.cancel(next.preview);
    await assert.rejects(previews.confirm(next.preview), /失效/);
  } finally { previews.close(); }
});

test("shared reading pages and anonymous external requests cannot launch previews or supply files", async t => {
  const { workbench, favorites, root, calls } = await fixture(t);
  const origin = "https://workbench.example";
  const signed = { origin, hasSession: req => req.headers.cookie === "test=signed" };
  for (const remoteWorkspace of [undefined, signed]) {
    const server = createWebServer({ workbench, favorites, dataDirectory: root, readingOnly: true, remoteWorkspace });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    try {
      const base = "http://127.0.0.1:" + server.address().port;
      const headers = { origin, "content-type": "application/json" };
      for (const path of ["/api/favorite-batches/preview", "/api/video-discoveries/1/items/1/recording"]) {
        const response = await fetch(base + path, { method: "POST", headers, body: "{}" });
        assert.equal(response.status, remoteWorkspace ? 401 : 404);
      }
      assert.deepEqual(calls.pages, []);
      if (remoteWorkspace) {
        const response = await fetch(base + "/api/favorite-batches/preview", {
          method: "POST", headers: { ...headers, cookie: "test=signed" }, body: "{}"
        });
        assert.equal(response.status, 200);
        assert.equal(calls.pages.length, 1);
      }
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});

test("recording checks the actual video track before publishing and links the upload to the failed original", async t => {
  const { discovery, origin, store, root, workbench, calls } = await fixture(t);
  const original = item("102").url;
  const { id } = discovery.submitLink(original);
  await finished(discovery, id);
  const receipt = store.findByShareUrl(original);
  assert.equal(receipt.status, "failed");
  const timeline = { original, confirmed: true, duration_seconds: 2 };
  const send = async duration => fetch(origin + "/api/video-discoveries/" + id + "/items/1/recording?name=sample.webm", {
    method: "POST", headers: { "content-type": "application/octet-stream",
      "x-workbench-timeline": encodeURIComponent(JSON.stringify(timeline)) }, body: await syntheticWebm(duration)
  });
  const mismatch = await send(5);
  assert.equal(mismatch.status, 400);
  assert.match((await mismatch.json()).error.message, /时长不一致/);
  assert.deepEqual(await readdir(join(root, "uploads")), []);
  assert.equal((await send(2)).status, 202);
  const result = await finished(discovery, id);
  assert.equal(result.completed, 1, JSON.stringify(result));
  const note = store.findById(result.notes[0].note_id).note;
  assert.equal(note.discovery.original, original);
  assert.equal(note.source.platform, "upload");
  assert.equal(store.findById(receipt.id).id, result.notes[0].note_id);
  assert.equal(store.findBySource("douyin", "102").status, "complete");
  assert.equal((await workbench.submitVideo(original)).task_id, result.notes[0].note_id);
  assert.equal(store.listRecent().length, 1);
  assert.equal(calls.transcripts.length, 2);
  assert.equal(store.nextWechatUploadResult(), undefined);
  assert.equal((await finished(discovery, discovery.submitLink(original).id)).notes[0].reused, true);
});
