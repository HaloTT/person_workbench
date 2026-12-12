import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { link, mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { configureReadingLinks } from "../src/entries/reading-links.mjs";
import { requireStorageOwner } from "../src/entries/storage.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { createBackup, restoreBackup, verifyBackup } from "../src/storage/backup.mjs";
import { confirmCleanup, previewCleanup, storageUsage } from "../src/storage/inventory.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const first = "a".repeat(64);
const second = "b".repeat(64);

async function setup(t) {
  const temp = await mkdtempDisposable(join(tmpdir(), "wb-storage-"));
  const dataDirectory = join(temp.path, "source");
  const destination = join(temp.path, "backup");
  const restored = join(temp.path, "restored");
  const store = openStore(join(dataDirectory, "workbench.sqlite"));
  const workbench = createWorkbench({ store, dataDirectory, makeUploadRendition: async () => assert.fail() });
  const dispose = [];
  t.after(async () => {
    for (const close of dispose) await close();
    await workbench.close();
    await temp.remove();
  });
  const db = new DatabaseSync(join(dataDirectory, "workbench.sqlite"));
  db.exec("PRAGMA journal_mode=WAL");
  dispose.push(() => db.close());
  await mkdir(join(dataDirectory, "uploads"));
  await mkdir(join(dataDirectory, "video-archive"));
  function videoPath(media) { return join(dataDirectory, "video-archive", media + ".mp4"); }
  async function add(media) {
    const source = { platform: "upload", id: media, title: "合成录播 " + media[0] };
    const { id } = store.registerSource("upload:" + media, source, { notifyWechat: true });
    const clip = { start: 0, end: 2, text: "创作方法" };
    store.markTranscriptReady(id, store.claimTranscription(id), [clip]);
    store.saveNote(id, { source, title: source.title, summary: "摘要", highlights: [{ ...clip, title: "开场", summary: "创作方法" }] });
    const feedback = store.readingFeedback;
    feedback.setRead(id, true);
    feedback.savePersonalText(id, { revision: 0, text: "我的观察" });
    feedback.saveQuestions(id, [{ id: "q", prompt: "选择", topic: "剪辑", explanation: "解释",
      options: ["一", "二"], correct_choice: 0, evidence: { start: 0, end: 2, quote: clip.text } }]);
    feedback.answer(id, "q", 0);
    await writeFile(join(dataDirectory, "uploads", media), "original");
    await writeFile(videoPath(media), "video");
    store.uploadMedia.register(media);
    store.uploadMedia.finish(media, store.uploadMedia.claim(media, 100), 100, { size: 5, mode: "full" }, () => {});
    await workbench.getVideoTask(id);
    return id;
  }
  const id = await add(first);
  const wiki = createKnowledgeWiki({ store, dataDirectory });
  const refs = [{ task_id: id, start: 0, end: 2 }];
  wiki.save({ name: "创作", points: [{ text: "创作方法", refs }] });
  return { dispose, dataDirectory, id, store, workbench, destination, restored, add, refs, videoPath, db };
}

async function listen(t, options) {
  const server = createWebServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return "http://127.0.0.1:" + server.address().port;
}

test("consistent WAL snapshot excludes credentials, pending notifications and unselected media; restored references work", async t => {
  const fixture = await setup(t);
  const { dataDirectory, destination, restored, id, add, store, db } = fixture;
  const other = await add(second);
  store.deleteTask(id);
  db.exec("CREATE TABLE browser_sessions(token TEXT); INSERT INTO browser_sessions VALUES ('fixture-secret')");
  await writeFile(join(dataDirectory, "plugins.json"), JSON.stringify({ plugins: [
    { id: "demo", module: "./unavailable.mjs", config: { stateFile: "fixture-secret.sqlite", apiKey: "fixture-secret" } },
  ] }));
  for (const file of ["local.env", "remote-workspace.sqlite", "reading-link-key", "wechat-session.json"]) {
    await writeFile(join(dataDirectory, file), "fixture-secret");
  }
  const summary = await createBackup({ ...fixture, selected: [first] });
  assert.deepEqual(await verifyBackup(destination), summary);
  assert.deepEqual([summary.notes, summary.pages, summary.videos, summary.plugins], [2, 1, 1, 1]);
  for (const entry of await readdir(destination, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.equal((await readFile(join(entry.parentPath, entry.name))).includes("fixture-secret"), false);
  }
  const plugins = JSON.parse(await readFile(join(destination, "plugins-inventory.json")));
  assert.deepEqual(plugins, [{ id: "demo", dataSettings: ["stateFile"], data: [{ key: "stateFile", kind: "external" }], included: false }]);
  await mkdir(restored);
  await restoreBackup({ source: destination, destination: restored });
  const copy = openStore(join(restored, "workbench.sqlite"));
  const wiki = createKnowledgeWiki({ store: copy, dataDirectory: restored });
  const workbench = createWorkbench({ dataDirectory: restored, store: copy, makeUploadRendition: async () => assert.fail() });
  fixture.dispose.push(() => workbench.close());
  const results = createKnowledgeSearch({ wiki, store: copy })("创作方法");
  assert.equal(results.clips.length, 2);
  assert.equal(results.points[0].refs[0].task_id, id);
  assert.equal(wiki.check().ok, true);
  assert.ok(copy.readingFeedback.get(id).read_at);
  assert.equal(copy.readingFeedback.getPersonalText(id).text, "我的观察");
  assert.equal(copy.readingFeedback.get(id).questions[0].answer.correct, true);
  assert.equal(copy.nextWechatUploadResult(), undefined);
  assert.equal(await workbench.getUpload(second), null);
  assert.equal(copy.uploadMedia.get(second), undefined);
  assert.equal(copy.findById(other).status, "complete");
  const html = await readFile(join(restored, "notes", id, "index.html"), "utf8");
  assert.ok(html.includes("../../video-archive/" + first + ".mp4"));
  const base = await listen(t, { workbench, dataDirectory: restored });
  assert.ok((await (await fetch(base + "/notes/" + id + "/")).text()).includes("/uploads/" + first));
  const response = await fetch(base + "/uploads/" + first, { headers: { Range: "bytes=1-3" } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), "ide");
});

test("refuse modified files, extra files, hard links, malicious paths and nonempty destinations", async t => {
  const fixture = await setup(t);
  const { destination, restored, dataDirectory } = fixture;
  await createBackup({ ...fixture, selected: [first] });
  const restore = () => restoreBackup({ source: destination, destination: restored });
  await assert.rejects(restoreBackup({ source: destination, destination: join(destination, "nested") }), /备份目录内/);
  await verifyBackup(destination);
  await mkdir(restored);
  const mark = join(restored, "keep");
  await writeFile(mark, "preserved");
  await assert.rejects(restore, /空目录/);
  assert.equal(await readFile(mark, "utf8"), "preserved");
  await rm(mark);
  const video = join(destination, "video-archive", first + ".mp4");
  await writeFile(video, "Video");
  await assert.rejects(restore, /校验失败/);
  await writeFile(video, "video");
  const extra = join(destination, "local.env");
  await writeFile(extra, "secret");
  await assert.rejects(restore, /校验失败/);
  await rm(extra);
  await link(video, mark);
  await assert.rejects(restore, /硬链接/);
  await rm(mark);
  const manifest = join(destination, "manifest.json");
  const content = JSON.parse(await readFile(manifest));
  content.files[0].path = "../source/workbench.sqlite";
  const edited = JSON.stringify(content);
  await writeFile(manifest, edited);
  await writeFile(join(destination, "manifest.sha256"), createHash("sha256").update(edited).digest("hex"));
  await assert.rejects(restore, /校验失败/);
  assert.deepEqual(await readdir(restored), []);
  await assert.rejects(createBackup({ dataDirectory, destination: restored, selected: ["../bad"] }), /标识/);
  assert.deepEqual(await readdir(restored), []);
});

test("preview is owner-confirmed and bound to metadata and actual references; remove, release and delete have distinct effects", async t => {
  const { dataDirectory, store, workbench, id, add, refs, db, dispose } = await setup(t);
  const links = await configureReadingLinks(dataDirectory, { WORKBENCH_WECHAT_PUBLIC_BASE_URL: "https://fixture.example" });
  dispose.push(() => links.close());
  links.urlFor(id);
  const usage = storageUsage(dataDirectory);
  assert.equal(usage.originalBytes, 8);
  assert.equal(usage.videoBytes, 5);
  assert.ok(usage.noteBytes > 0);
  assert.equal(usage.items[0].expiresAt, 100 + 7 * 86400000);
  const preview = (action, key = id) => previewCleanup(dataDirectory, { id: key, action });
  const apply = result => confirmCleanup(dataDirectory, result, workbench);
  const goalId = store.goals.save({ title: "合成目标" }).id;
  store.mastery.record({ goal_id: goalId, topic: "剪辑", kind: "application", text: "合成证据", refs });
  const blocked = preview("delete");
  assert.equal(blocked.refs.length, 2);
  assert.equal(blocked.shortLinks, 1);
  assert.ok(blocked.links.includes("/results/" + id + "/video"));
  assert.ok(blocked.feedbackCount >= 4);
  assert.throws(() => apply(blocked), /引用/);
  const move = preview("remove");
  assert.equal(move.bytes, 0);
  assert.throws(() => apply({ ...move, confirmation: "" }), /重新预览/);
  assert.throws(() => apply({ ...move, action: "release" }), /重新预览/);
  apply(move);
  assert.equal(store.listRecent().length, 0);
  assert.equal(store.findById(id).status, "complete");
  assert.ok(await workbench.getUpload(first));
  const release = preview("release");
  assert.equal(release.bytes, 13);
  store.readingFeedback.setRead(id, false);
  assert.throws(() => apply(release), /重新预览/);
  apply(preview("release"));
  assert.equal(await workbench.getUpload(first), null);
  assert.equal(store.findById(id).note.title, "合成录播 a");
  assert.ok(store.readingFeedback.get(id));
  assert.equal(storageUsage(dataDirectory).videoBytes, 0);
  const other = await add(second);
  const batch = db.prepare("INSERT INTO video_discoveries(request_key,query,status,result) VALUES('batch','示例','complete',?)")
    .run(JSON.stringify({ completed: 2, total: 2, notes: [{ note_id: id }, { note_id: other }] }));
  const remove = preview("delete", other);
  assert.deepEqual(remove.discoveries, [batch.lastInsertRowid]);
  db.exec("CREATE TABLE protected_ref(id TEXT REFERENCES submissions(id))");
  db.prepare("INSERT INTO protected_ref VALUES(?)").run(other);
  assert.throws(() => apply(remove), /FOREIGN KEY/);
  assert.ok(await workbench.getUpload(second));
  db.exec("DELETE FROM protected_ref");
  apply(preview("delete", other));
  const result = JSON.parse(db.prepare("SELECT result FROM video_discoveries WHERE id=?").get(batch.lastInsertRowid).result);
  assert.equal(result.completed, 1);
  assert.equal(result.partial, true);
  assert.equal(result.notes[0].note_id, id);
  assert.equal(result.notes[1].note_id, undefined);
  assert.equal(store.findById(other), null);
  assert.equal(store.readingFeedback.get(other), null);
  assert.equal(await workbench.getUpload(second), null);
  assert.throws(() => apply(remove), /找不到/);
});

test("storage endpoints reject shared reading, LAN, forged origins and unauthenticated sessions", async t => {
  const fixture = await setup(t);
  const { id } = fixture;
  assert.throws(() => requireStorageOwner({ socket: { remoteAddress: "192.168.1.5" } }), /本机/);
  const path = "/api/storage";
  const reading = await listen(t, { ...fixture, readingOnly: true });
  assert.equal((await fetch(reading + path)).status, 404);
  const origin = "https://owner.example";
  const base = await listen(t, { ...fixture, readingOnly: true, remoteWorkspace: {
    origin, hasSession: req => req.headers.cookie === "session=owner",
  } });
  const post = (suffix, body, site = origin) => fetch(base + path + "/" + suffix, {
    method: "POST", headers: { Origin: site, Cookie: "session=owner", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await fetch(base + path)).status, 401);
  assert.equal((await post("backup", { selected: [] }, "https://other.example")).status, 403);
  assert.equal((await post("cleanup", { id, action: "release", confirmation: "释放视频" })).status, 409);
  const created = await (await post("backup", { selected: [first] })).json();
  assert.equal(created.videos, 1);
  assert.equal((await post("verify", { id: created.id })).status, 200);
  assert.equal((await post("restore", { id: "../other" })).status, 400);
  assert.equal((await post("restore", { id: created.id })).status, 409);
  const restored = await (await post("restore", { id: created.id, confirmation: "恢复到空目录" })).json();
  assert.match(restored.directory, /^storage-restores\//);
  assert.equal(restored.videos, 1);
});

test("shared file aliases block release without hiding all other storage details", async t => {
  const { dataDirectory, workbench, id, videoPath, restored } = await setup(t);
  await link(videoPath(first), restored);
  const item = storageUsage(dataDirectory).items[0];
  assert.equal(item.videoBytes, 5);
  assert.equal(item.videoId, null);
  const plan = previewCleanup(dataDirectory, { action: "release", id });
  assert.equal(plan.files.find(file => file.path.endsWith(".mp4")).copies, 2);
  assert.throws(() => confirmCleanup(dataDirectory, plan, workbench), /共享硬链接/);
  assert.equal(await readFile(videoPath(first), "utf8"), "video");
});

test("snapshot includes added tables, preserves independent practice and deletes note-owned history only", async t => {
  const fixture = await setup(t);
  const { dataDirectory, workbench, id, add, db, destination, restored } = fixture;
  const other = await add(second);
  const goalId = fixture.store.goals.save({ title: "合成目标" }).id;
  const { id: observation } = fixture.store.mastery.record({ goal_id: goalId, kind: "application",
    topic: "实践", text: "尝试转场", refs: fixture.refs });
  const tables = ["reading_playback", "reading_annotations", "library_corrections"];
  db.exec(`CREATE TABLE IF NOT EXISTS reading_playback(task_id TEXT PRIMARY KEY REFERENCES submissions(id),
      position REAL NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reading_annotations(task_id TEXT REFERENCES submissions(id), id TEXT,
      position REAL NOT NULL, text TEXT NOT NULL, PRIMARY KEY(task_id,id));
    CREATE TABLE IF NOT EXISTS library_corrections(task_id TEXT REFERENCES submissions(id), point_key TEXT,
      coverage TEXT, reason TEXT, revision INTEGER, PRIMARY KEY(task_id,point_key));
    CREATE TABLE IF NOT EXISTS note_revisions(task_id TEXT REFERENCES submissions(id), revision INTEGER,
      saved_at INTEGER, restored_from INTEGER, undo TEXT, review TEXT, PRIMARY KEY(task_id,revision));
    CREATE TABLE IF NOT EXISTS goal_practices(observation_id TEXT, plan_key TEXT, stage INTEGER, stage_title TEXT,
      channel TEXT, review TEXT);
    CREATE TABLE IF NOT EXISTS goal_reviews(goal_id TEXT, item TEXT, reviewed_at TEXT);
    CREATE TABLE IF NOT EXISTS task_timeline(kind TEXT, ref TEXT, changed_at INTEGER, event TEXT)`);
  for (const key of [id, other]) {
    db.prepare("INSERT INTO reading_playback VALUES (?,1.2,1)").run(key);
    db.prepare("INSERT INTO reading_annotations VALUES (?,'annotation',0.5,'合成批注')").run(key);
    db.prepare("INSERT INTO library_corrections VALUES (?,'point','unknown','合成记录',1)").run(key);
  }
  db.prepare("INSERT INTO note_revisions VALUES(?,81,1,NULL,'{}','[]')").run(other);
  db.prepare("INSERT INTO goal_practices VALUES(?,'plan',0,'阶段','web','复核')").run(observation);
  db.prepare("INSERT INTO goal_reviews VALUES(?,?,?)").run(goalId, "quiz:" + other + ":q", new Date().toISOString());
  db.prepare("INSERT OR IGNORE INTO task_timeline(kind,ref,changed_at,event) VALUES('video',?,1,'complete')").run(other);
  const plan = key => previewCleanup(dataDirectory, { action: "delete", id: key });
  assert.ok(plan(id).refs.some(name => name.includes("目标实践")));
  assert.throws(() => confirmCleanup(dataDirectory, plan(id), workbench), /引用/);
  await createBackup({ dataDirectory, destination });
  await restoreBackup({ source: destination, destination: restored });
  const copied = new DatabaseSync(join(restored, "workbench.sqlite"), { readOnly: true });
  try {
    confirmCleanup(dataDirectory, plan(other), workbench);
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_timeline WHERE ref=?").get(other).n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM goal_reviews").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM note_revisions WHERE task_id=?").get(other).n, 0);
    assert.equal(copied.prepare("SELECT revision FROM note_revisions WHERE task_id=? AND revision=81").get(other).revision, 81);
    for (const table of tables) {
      assert.equal(db.prepare("SELECT task_id FROM " + table).get().task_id, id);
      assert.equal(copied.prepare("SELECT count(*) AS n FROM " + table).get().n, 2);
    }
    assert.equal(copied.prepare("SELECT observation_id FROM goal_practices").get().observation_id, observation);
    assert.equal(copied.prepare("SELECT count(*) AS n FROM goal_reviews").get().n, 1);
  } finally { copied.close(); }
});

test("Wiki catalog and journal survive recovery; pending writes prevent an inconsistent copy", async t => {
  const fixture = await setup(t);
  const { dataDirectory, destination, restored } = fixture;
  const catalog = "wiki/_catalog/index.md";
  const history = "wiki-state/history/1710000000000-11111111-1111-1111-1111-111111111111.json";
  await mkdir(join(dataDirectory, "wiki/_catalog"), { recursive: true });
  await mkdir(join(dataDirectory, "wiki-state/history"), { recursive: true });
  await writeFile(join(dataDirectory, catalog), "# 合成目录");
  await writeFile(join(dataDirectory, history), '{"changes":[]}');
  const pending = join(dataDirectory, "wiki-state/pending.json");
  await writeFile(pending, "{}");
  await assert.rejects(createBackup(fixture), /更新尚未完成/);
  await rm(pending);
  await createBackup(fixture);
  await restoreBackup({ source: destination, destination: restored });
  for (const path of [catalog, history]) {
    assert.deepEqual(await readFile(join(restored, path)), await readFile(join(dataDirectory, path)));
  }
});

test("existing Wiki links through a merged receipt remain searchable and open after restoring nested Markdown", async t => {
  const { dataDirectory, id, db, destination, restored } = await setup(t);
  const alias = "aaaaaaaa-1111-1111-1111-111111111111";
  db.prepare("INSERT INTO submissions(id,share_url,status,merged_into) VALUES(?,'https://example.test/old','failed',?)")
    .run(alias, id);
  const path = join(dataDirectory, "wiki", "创作.md");
  await writeFile(path, (await readFile(path, "utf8")).replaceAll(id, alias));
  const nested = "wiki/主题/子目录/手写索引.md";
  const older = "wiki-state/history/资料旧版.md";
  await mkdir(join(dataDirectory, "wiki/主题/子目录"), { recursive: true });
  await mkdir(join(dataDirectory, "wiki-state/history"), { recursive: true });
  await writeFile(join(dataDirectory, nested), "[旧版引用](../../../notes/" + alias + "/index.html)");
  await writeFile(join(dataDirectory, older), "# 历史");
  const plan = previewCleanup(dataDirectory, { action: "delete", id });
  assert.ok(plan.refs.some(ref => ref.includes("手写索引")));
  const summary = await createBackup({ dataDirectory, destination, selected: [first] });
  assert.equal(summary.notes, 1);
  await restoreBackup({ source: destination, destination: restored });
  const copy = openStore(join(restored, "workbench.sqlite"));
  try {
    const wiki = createKnowledgeWiki({ dataDirectory: restored, store: copy });
    assert.equal(wiki.check().ok, true);
    assert.equal(createKnowledgeSearch({ store: copy, wiki })("创作方法").points[0].refs[0].task_id, id);
    assert.match(await readFile(join(restored, "notes", alias, "index.html"), "utf8"), /video-archive/);
    assert.ok((await readFile(join(restored, nested), "utf8")).includes(alias));
    assert.ok((await readFile(join(restored, older), "utf8")).includes("历史"));
  } finally { copy.close(); }
});

test("a database commit or same-size Wiki edit during copying prevents publishing a mixed snapshot", async t => {
  const { dataDirectory, db, destination } = await setup(t);
  const nested = join(dataDirectory, "wiki", "资料");
  await mkdir(nested);
  await mkdir(destination);
  for (let n = 0; n < 20; n++) await writeFile(join(nested, n + ".md"), "before");
  for (const action of [
    () => db.exec("UPDATE submissions SET archived_at=archived_at+1"),
    () => writeFileSync(join(nested, "0.md"), "change"),
  ]) {
    let changed = false;
    const timer = setInterval(() => {
      const building = readdirSync(destination).find(name => name.startsWith(".building-"));
      if (!changed && building && existsSync(join(destination, building, "workbench.sqlite"))) {
        changed = true;
        action();
      }
    }, 1);
    try {
      await assert.rejects(createBackup({ dataDirectory, destination }), /备份期间发生变化/);
      assert.ok(changed);
      assert.deepEqual(await readdir(destination), []);
    } finally { clearInterval(timer); }
  }
});
