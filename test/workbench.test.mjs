import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/entries/mcp.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { extractShareUrl } from "../src/submissions/douyin.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const original = "https://www.douyin.com/video/1234567890123456789";
const share = "https://v.douyin.com/demoLink/";
const media = "https://example.test/video.mp4?signed=temporary";
const source = {
  platform: "douyin", id: "1234567890123456789", url: original,
  title: "示例原作", duration_seconds: 20, mediaUrl: media
};
const transcript = [
  { start: 1, end: 4, text: "第一段说明条件。" },
  { start: 9, end: 12, text: "第二段给出结论。" }
];

async function connect(root, resolveSource, transcribe) {
  const workbench = createWorkbench({
    store: openStore(join(root, "test.sqlite")), dataDirectory: root,
    extractShareUrl, resolveSource, transcribe
  });
  const server = createMcpServer(workbench);
  const client = new Client({ name: "workbench-test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      return result.structuredContent;
    },
    async close() {
      await client.close();
      await server.close();
      await workbench.close();
    }
  };
}

async function waitFor(handshake, id, status) {
  const deadline = Date.now() + 2000;
  let result;
  do {
    result = await handshake.call("get_video_task", { task_id: id });
    if (result.status === status) return result;
    await setTimeout(10);
  } while (Date.now() < deadline);
  assert.fail(`Expected ${status}, got ${result.status}`);
}

test("deleting a video's task cancels processing, preserves archived notes and permits a new submission", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-task-delete-"));
  let transcriptions = 0;
  let cancelled = false;
  const workbench = createWorkbench({
    store: openStore(join(root, "test.sqlite")), dataDirectory: root, extractShareUrl,
    resolveSource: async () => source,
    async transcribe(_, { signal }) {
      if (++transcriptions === 1) {
        try { await setTimeout(5000, undefined, { signal }); }
        catch (error) { cancelled = signal.aborted; throw error; }
      }
      return transcript;
    },
  });
  const server = createWebServer({ workbench, dataDirectory:root });
  await new Promise((resolve, reject) => server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await rm(root,{recursive:true,force:true});
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const { task_id:id } = await workbench.submitVideo(share);
  const remove = id => fetch(base + "/api/tasks/" + id, {method:"DELETE"});
  const foreign = await fetch(base + "/api/tasks/" + id, {
    method:"DELETE", headers:{origin:"https://other.example"},
  });
  assert.equal(foreign.status,403);
  assert.equal((await workbench.listTasks()).length,1);
  assert.equal((await remove(id)).status,200);
  assert.equal((await remove(id)).status,200);
  assert.equal((await fetch(base + "/api/tasks/" + id)).status,404);
  assert.equal((await fetch(base + "/api/tasks/" + id + "/retry",{method:"POST"})).status,404);
  assert.equal(cancelled,true);
  assert.equal((await workbench.getVideoTask(id)).status,"deleted");
  assert.deepEqual(await workbench.listTasks(),[]);

  const { task_id:next } = await workbench.submitVideo(original);
  assert.notEqual(next,id);
  await waitFor({ call:(_, {task_id}) => workbench.getVideoTask(task_id) },next,"ready");
  await workbench.saveVideoNote(next,{summary:"测试摘要",highlights:[{start:1,end:4,title:"第一段",summary:"测试精华"}]});
  assert.equal((await remove(next)).status,200);
  assert.deepEqual(await workbench.listTasks(),[]);
  assert.equal(workbench.listReadingNotes(10,0)[0].task_id,next);
  const page = await fetch(base + "/notes/" + next + "/");
  assert.equal(page.status,200);
  assert.match(await page.text(),/测试摘要/);
  assert.equal((await workbench.submitVideo(share)).task_id,next);
  assert.equal((await workbench.listTasks())[0].task_id,next);
  assert.equal(transcriptions,2);
});

test("MCP prepares, validates, and finds a video note after reconnecting", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "person-workbench-test-"));
  const links = new Set([share, original]);
  let transcriptions = 0;
  let playback = media;
  const resolveSource = async (url) => {
    assert.ok(links.has(url));
    return { ...source, mediaUrl: playback };
  };
  const transcribe = async () => {
    transcriptions++;
    return transcript;
  };
  const connected = [];
  t.after(async () => {
    for (const item of connected) await item.close();
    await rm(root, { recursive: true, force: true });
  });
  const first = await connect(root, resolveSource, transcribe);
  connected.push(first);

  const { task_id } = await first.call("submit_video", { share_text: "复制打开抖音，看看 " + share + " 测试" });
  const ready = await waitFor(first, task_id, "ready");
  assert.deepEqual(ready.transcript, transcript);
  const note = {
    task_id, summary: "由条件推到结论。",
    highlights: [{ start: 1, end: 4, title: "条件", summary: "需要先了解适用范围。" }],
    transcript: [{ heading: "条件和结论", text: "先确认条件，再应用结论。" }]
  };
  const invalid = await first.client.callTool({ name: "save_video_note", arguments: {
    ...note, highlights: [{ ...note.highlights[0], end: 25 }]
  } });
  assert.equal(invalid.isError, true);
  assert.equal((await first.call("get_video_task", { task_id })).status, "ready");

  const saved = await first.call("save_video_note", note);
  assert.equal(saved.status, "complete");
  assert.ok((await readFile(saved.reading_path, "utf8")).includes(media));
  const json = JSON.parse(await readFile(saved.note_path, "utf8"));
  assert.deepEqual(json.source, { platform: "douyin", id: source.id, url: original });
  assert.ok(!JSON.stringify(json).includes("signed=temporary"));
  await first.close();
  connected.pop();

  const second = await connect(root, resolveSource, transcribe);
  connected.push(second);
  const reused = await second.call("submit_video", { share_text: original });
  assert.equal(reused.note_id, saved.note_id);
  assert.equal(transcriptions, 1);

  // The opening path is recoverable from the note even when the media has expired.
  playback = undefined;
  await unlink(saved.reading_path);
  const restored = await second.call("get_video_task", { task_id });
  const html = await readFile(restored.reading_path, "utf8");
  assert.match(html, /00:01–00:04/);
  assert.ok(html.includes(original));
  assert.ok(!html.includes(media));
});

test("failed submissions return a retryable stage and reuse the task ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "person-workbench-test-"));
  let attempt = 0;
  const connection = await connect(root, async () => {
    if (++attempt === 1) throw new Error("公开原作暂不可用");
    return source;
  }, async () => {
    if (attempt === 2) throw new Error("本机转录出错");
    return transcript;
  });
  t.after(async () => {
    await connection.close();
    await rm(root, { recursive: true, force: true });
  });

  const unavailable = await connection.call("submit_video", { share_text: share });
  assert.equal(unavailable.error.stage, "resolution");
  const { task_id } = await connection.call("submit_video", { share_text: share });
  assert.equal(task_id, unavailable.task_id);
  const failed = await waitFor(connection, task_id, "failed");
  assert.equal(failed.error.stage, "transcription");
  await connection.call("submit_video", { share_text: share });
  await waitFor(connection, task_id, "ready");
});

test("redelivering a completed note replaces a stale direct playback URL without rerunning transcription", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-refresh-test-"));
  const store = openStore(":memory:");
  const task = store.registerSource(share, source);
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
  let playback = source;
  let resolves = 0;
  const workbench = createWorkbench({ store, dataDirectory: root, extractShareUrl,
    async resolveSource(url) {
      assert.equal(url, original);
      resolves++;
      return playback;
    },
    transcribe: () => assert.fail("a completed note must not be transcribed again")
  });
  t.after(async () => {
    await workbench.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(workbench.readArchivedNote("missing-task"), null);
  assert.equal(workbench.readArchivedNote(task.id), null);
  const note = await workbench.saveVideoNote(task.id, { summary: "保留的摘要。",
    highlights: [{ start: 1, end: 4, title: "条件", summary: "确认适用范围。" }]
  });
  assert.equal(note.reading_path, undefined);
  assert.ok((await workbench.renderReadingPage(task.id)).includes(media));
  assert.equal(resolves, 1);

  const fresh = "https://example.test/video.mp4?signed=renewed";
  playback = { ...source, mediaUrl: fresh };
  const archived = await readFile(note.note_path, "utf8");
  await unlink(note.note_path);
  assert.deepEqual(workbench.readArchivedNote(task.id), {
    taskId: task.id, title: source.title, summary: "保留的摘要。", sourceUrl: original,
    highlights: [{ title: "条件", startSeconds: 1, endSeconds: 4 }],
  });
  await assert.rejects(readFile(note.note_path), { code: "ENOENT" });
  assert.equal(resolves, 1);
  await workbench.getVideoTask(task.id);
  assert.equal(resolves, 1);
  const renewed = await workbench.renderReadingPage(task.id, { refreshPlayback: true });
  assert.ok(renewed.includes(fresh));
  assert.ok(!renewed.includes(media));
  assert.equal(await readFile(note.note_path, "utf8"), archived);

  playback = { ...source, id: "100", mediaUrl: fresh };
  const unavailable = await workbench.renderReadingPage(task.id, { refreshPlayback: true });
  assert.match(unavailable, /保留的摘要/);
  assert.ok(unavailable.includes(original));
  assert.ok(!unavailable.includes(fresh));
  assert.equal(resolves, 3);
});

test("a live transcription can renew its lease and a stopped worker can be replaced", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const store = openStore(":memory:");
  t.after(() => store.close());
  const task = store.registerSource(share, source);
  const first = store.claimTranscription(task.id);
  assert.ok(first);

  now += 40_000;
  assert.ok(store.renewTranscription(task.id, first));
  now += 40_000;
  assert.equal(store.claimTranscription(task.id), null);

  now += 20_001;
  const replacement = store.claimTranscription(task.id);
  assert.ok(replacement);
  assert.equal(store.renewTranscription(task.id, first), false);
  assert.throws(() => store.markTranscriptReady(task.id, first, transcript));
  assert.equal(store.markTranscriptReady(task.id, replacement, transcript).status, "ready");
});
