import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import test from "node:test";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

function complete(store, i, upload = false) {
  const url = "https://example.test/video/" + i;
  const source = upload ? { platform: "upload", id: i.toString(16).padStart(64, "0"), title: "录播" + i }
    : { platform: "douyin", url, id: String(i), title: "示例" + i };
  const { id } = store.registerSource(upload ? "upload:" + source.id : url, source);
  store.markTranscriptReady(id, store.claimTranscription(id), [{ start: 0, end: 1, text: "合成时间稿" }]);
  store.saveNote(id, { source, title: "笔记" + i, summary: "正文不得进入列表", highlights: [] });
  return id;
}

async function fixture(t, { store = openStore(":memory:"), tasks } = {}) {
  const workbench = createWorkbench({ store, enableDiscovery: true, summarize: async () => {} });
  const server = createWebServer({ workbench, wechatConversation: { tasks } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
  });
  const request = suffix => fetch(`http://127.0.0.1:${server.address().port}/api/task-board${suffix}`);
  async function page(suffix = "") {
    const response = await request(suffix);
    assert.equal(response.status, 200);
    return response.json();
  }
  return { store, page, request };
}

test("a failed submission survives 50 later results, the dashboard counts each video once, and history pages don't overlap", async t => {
  const { store, page, request } = await fixture(t);
  const failure = store.recordResolutionFailure("https://example.test/error", { stage: "source", message: "失败" });
  for (let i = 1; i <= 50; i++) complete(store, i);
  const first = await page();
  assert.equal(first.pendingCount, 1);
  assert.equal(first.pending[0].task_id, failure.id);
  assert.equal(first.stats.total, 51);
  assert.equal(first.stats.complete, 50);
  assert.equal(first.pages, 3);
  assert.equal(first.activity.length, 6);
  assert.doesNotMatch(JSON.stringify(first), /正文不得进入列表|合成时间稿|example.test\/error/);
  const all = [...first.history, ...(await page("?page=2")).history, ...(await page("?page=3")).history];
  assert.equal(new Set(all.map(row => row.task_id)).size, 51);
  assert.equal((await page("?filter=pending")).history[0].task_id, failure.id);
  assert.equal((await page("?filter=complete&page=20")).page, 2);
  for (const suffix of ["?filter=unsupported", "?page=0", "?page=2.5", "?search=bad"]) {
    assert.equal((await request(suffix)).status, 400);
  }
  store.deleteTask(failure.id);
  assert.equal((await page()).pendingCount, 0);
});

test("a completed video with a failed or pending rendition stays actionable without double counting", async t => {
  const { store, page } = await fixture(t);
  const id = complete(store, 1, true);
  const source = store.findById(id).source.id;
  store.uploadMedia.register(source);
  const token = store.uploadMedia.claim(source, Date.now());
  const before = await page();
  assert.equal(before.running[0].task_id, id);
  assert.equal(before.stats.archiveRunning, 1);
  store.uploadMedia.fail(source, token, "失败");
  const after = await page();
  assert.equal(after.pending[0].task_id, id);
  assert.equal(after.stats.archiveFailed, 1);
  for (const { stats } of [before, after]) {
    assert.equal(stats.complete, 1);
    assert.equal(stats.total, stats.complete + stats.pending + stats.running);
  }
});

test("a clarification older than 50 searches and WeChat tasks remain accessible on another device", async t => {
  const items = [{ kind: "plan", id: "12", title: "确认方案", time: Date.now() }];
  const { store, page } = await fixture(t, { tasks: async () => ({ items, available: true }) });
  for (let i = 0; i < 52; i++) {
    const { id } = store.discovery.create("问题 " + i);
    store.discovery.finish(id, store.discovery.claim(id), "clarification", { question: "选择谁？" });
  }
  const result = await page("?filter=pending&search=1");
  assert.equal(result.pendingCount, 53);
  assert.equal(result.page, 3);
  assert.ok(result.history.some(row => row.discovery?.id === 1));
  assert.ok(result.history.some(row => row.wechat?.id === "12"));
  assert.equal(result.stats.total, 0);
  items.pop();
  store.discovery.answer(1, "甲");
  const next = await page("?filter=running");
  assert.equal(next.pendingCount, 51);
  assert.equal(next.runningCount, 1);
  assert.equal(next.history[0].discovery.id, 1);
  const changed = await page("?filter=pending&search=1");
  assert.equal(changed.filter, "all");
  assert.equal(changed.page, 3);
  assert.equal(changed.current.id, 1);
  assert.ok(changed.history.some(row => row.discovery?.id === 1));
});

test("a search completed while opening the queue focuses its existing note without duplicating it", async t => {
  const { store, page } = await fixture(t);
  const { id } = store.discovery.create("找到采访原片");
  const note = complete(store, 1);
  store.discovery.finish(id, store.discovery.claim(id), "complete", { notes: [{ note_id: note }] });
  for (let i = 2; i <= 52; i++) complete(store, i);
  const changed = await page("?filter=running&search=" + id);
  assert.equal(changed.filter, "all");
  assert.equal(changed.total, 52);
  assert.equal(changed.current.completed, 1);
  assert.equal(changed.page, 3);
  assert.ok(changed.history.some(row => row.task_id === note));
});

test("activity persists after reopen and a failing WeChat query cannot hide video work", async t => {
  const dir = mkdtempSync(join(tmpdir(), "task-board-"));
  const db = join(dir, "demo.sqlite");
  const store = openStore(db);
  complete(store, 2);
  store.close();
  const reopened = openStore(db);
  const { page } = await fixture(t, { store: reopened, tasks() { throw new Error("private details"); } });
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const result = await page();
  assert.equal(result.wechatError, true);
  assert.equal(result.activity[0].detail, "笔记2");
  assert.equal(result.activity[0].title, "笔记已完成");
  assert.equal(result.history.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private details/);
});

test("upgrading old submissions does not invent dates or lose earlier video failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-board-legacy-"));
  const path = join(dir, "legacy.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE submissions (
    id TEXT PRIMARY KEY,share_url TEXT NOT NULL,status TEXT NOT NULL,
    platform TEXT,source_id TEXT,source TEXT,transcript TEXT,note TEXT,error TEXT,
    lease_token TEXT,lease_until INTEGER,merged_into TEXT,UNIQUE(platform, source_id)
  );
  INSERT INTO submissions(id,share_url,status) VALUES('old','https://example.test/old','failed')`);
  legacy.close();
  const store = openStore(path);
  try {
    const [task] = store.taskBoard.heads();
    assert.equal(task.state, "pending");
    assert.equal(task.created_at, null);
    assert.deepEqual(store.taskBoard.recent(Date.now()), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
