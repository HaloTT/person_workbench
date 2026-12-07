import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

test("renaming an archived note updates its title through the existing reading links and exports", async (t) => {
  const temporary = await mkdtempDisposable(tmpdir() + "/workbench-reading-title-");
  const store = openStore(temporary.path + "/store.sqlite");
  const source = { platform: "upload", id: "a".repeat(64), title: "原文件名" };
  const task = store.registerSource("upload:" + source.id, source);
  const pending = store.registerSource("upload:" + "b".repeat(64), { ...source, id: "b".repeat(64) });
  const transcript = [{ start: 1, end: 3, text: "这里是合成片段。" }];
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), transcript);
  const note = { title: "旧笔记标题", summary: "旧笔记正文。", source,
    highlights: [{ ...transcript[0], title: "片段标题", summary: "片段正文。" }] };
  store.saveNote(task.id, note);
  const workbench = createWorkbench({ store, dataDirectory: temporary.path });
  const initial = await workbench.getVideoTask(task.id);
  const origin = "https://notes.example";
  const readingLinks = createReadingLinks({ baseUrl: origin, secret: "a".repeat(64), permanent: true });
  const owner = { Origin: origin, Cookie: "session=owner" };
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === owner.Cookie };
  const server = createWebServer({ workbench, dataDirectory: temporary.path, readingOnly: true, remoteWorkspace, readingLinks });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await temporary.remove();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const local = url => new URL(url).href.replace(origin, base);
  const signedNote = local(readingLinks.urlFor(task.id));
  const patch = (id, title, headers = owner) => fetch(`${base}/api/notes/${id}/title`, {
    method: "PATCH", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ title }),
  });

  assert.doesNotMatch(await (await fetch(signedNote)).text(), /data-reading-title-endpoint/);
  assert.match(await (await fetch(signedNote, { headers: owner })).text(), /data-reading-title-endpoint/);
  assert.equal((await patch(task.id, "访客标题", { Origin: origin })).status, 401);
  assert.equal((await patch(task.id, "外站标题", { ...owner, Origin: "https://other.example" })).status, 403);
  assert.equal((await patch(pending.id, "未就绪")).status, 404);
  assert.equal((await patch(task.id, "  ")).status, 400);
  assert.equal((await patch(task.id, "长".repeat(201))).status, 400);
  assert.equal((await patch(task.id, "第一行\n第二行")).status, 400);
  assert.equal(workbench.readArchivedNote(task.id).title, note.title);

  const title = "新标题 <一> & 二";
  const updated = await patch(task.id, "  " + title + "  ");
  assert.equal(updated.status, 200);
  assert.deepEqual(await updated.json(), { title });
  const taskList = await (await fetch(base + "/api/tasks", { headers: owner })).json();
  const updatedTask = taskList.tasks.find(item => item.task_id === task.id);
  assert.equal(updatedTask.note_title, title);
  assert.equal(updatedTask.source.title, source.title);
  for (const url of [signedNote, signedNote + "&download=html", local(readingLinks.libraryUrl())]) {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /新标题 &lt;一&gt; &amp; 二/);
    assert.doesNotMatch(html, /旧笔记标题|data-reading-title-endpoint/);
  }
  const rendered = await (await fetch(signedNote)).text();
  assert.match(rendered, /旧笔记正文/);
  assert.match(rendered, /片段标题/);
  assert.deepEqual(workbench.readArchivedNote(task.id).highlights,
    [{ title: "片段标题", startSeconds: 1, endSeconds: 3 }]);
  const refreshed = await workbench.getVideoTask(task.id);
  assert.equal(refreshed.note_path, initial.note_path);
  assert.equal(JSON.parse(await readFile(refreshed.note_path, "utf8")).title, title);
});
