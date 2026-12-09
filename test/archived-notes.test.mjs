import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore } from "../src/submissions/store.mjs";

function save(store, number, tags) {
  const url = "https://www.douyin.com/video/" + number;
  const source = { platform: "douyin", id: String(number), url };
  const { id } = store.registerSource(url, source);
  const token = store.claimTranscription(id);
  store.markTranscriptReady(id, token, [{ start: 1, end: 2, text: "合成原文" }]);
  store.saveNote(id, { source, tags, title: "示例", summary: "摘要",
    highlights: [{ title: "片段", start: 1, end: 2, summary: "片段说明" }] });
  return id;
}

test("archive query uses the first successful save, exact tags and stable pages across restart", t => {
  const dir = mkdtempSync(join(tmpdir(), "workbench-archive-time-"));
  const path = join(dir, "store.sqlite");
  let store = openStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const after = "2026-12-01T08:00:00+08:00";
  const through = "2026-12-02T08:00:00+08:00";
  t.mock.method(Date, "now", () => Date.parse(after));
  save(store, 1, ["示例主题"]);
  t.mock.method(Date, "now", () => Date.parse(through));
  const ids = [save(store, 2, ["示例主题"]), save(store, 3, ["示例主题"])];
  save(store, 4, ["其他示例主题"]);
  t.mock.method(Date, "now", () => Date.parse(through) + 1);
  save(store, 5, ["示例主题"]);
  store.saveNote(ids[0], {});
  store.renameNote(ids[0], "更名后的示例");
  store.close();
  store = openStore(path);
  const query = { tag: "示例主题", after, through, limit: 1 };
  for (const invalid of ["2026-02-30T08:00:00+08:00", "2026-03-01T24:01:00Z", "2026-03-01T08:00:00",
    "2026-03-01T08:00:00+08:61"]) {
    assert.throws(() => store.listArchivedNotes({ ...query, after: invalid }), /日期和时区/u);
  }
  assert.deepEqual(store.listArchivedNotes({ ...query, through: "2026-12-01T19:00:00-05:00" }),
    store.listArchivedNotes(query));
  const first = store.listArchivedNotes(query);
  const second = store.listArchivedNotes({ ...query, cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  const results = [...first.notes, ...second.notes];
  assert.deepEqual(results.map(row => row.taskId), [...ids].sort().reverse());
  assert.equal(results.find(row => row.taskId === ids[0]).title, "更名后的示例");
  assert.deepEqual(results[0].highlights, [{ title: "片段", startSeconds: 1, endSeconds: 2 }]);
  assert.ok(results.every(row => row.archivedAt === new Date(through).toISOString()));
  assert.throws(() => store.listArchivedNotes({ ...query, cursor: "broken" }), /游标/);
  assert.throws(() => store.listArchivedNotes({ ...query, limit: 101 }), /条数/);
  // Re-open an earlier schema in which completed notes have no first-save timestamp.
  store.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP INDEX submissions_archive_time; ALTER TABLE submissions DROP COLUMN archived_at");
  legacy.close();
  store = openStore(path);
  assert.deepEqual(store.listArchivedNotes(query), { notes: [], nextCursor: null });
  assert.equal(store.findById(ids[0]).note.title, "更名后的示例");
  store.saveNote(ids[0], {});
  assert.equal(store.listArchivedNotes(query).notes.length, 0);
});
