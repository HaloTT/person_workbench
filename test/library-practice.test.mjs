import assert from "node:assert/strict";
import { test } from "node:test";
import { libraryFixture } from "./library-fixture.mjs";

test("library preserves practice attribution and original review questions alongside ordinary observations", async t => {
  const { library, store, ref, goal } = await libraryFixture(t);
  const observed_at = "2026-11-30T16:05:00.000Z";
  const practice = { channel: "wechat", stage: 1, stage_title: "对比降噪", review: "改成侧面收音呢？" };
  const entry = store.mastery.record({ goal_id: goal.id, kind: "application", observed_at,
    text: "暗棚手记\n试录对白", topic: "暗棚", refs: [ref] });
  store.mastery.list = () => [
    { ...entry, practice: { ...practice, internal: "private metadata" } },
    { ...entry, refs: [], practice: { ...practice, channel: "web", review: "" } },
    { ...entry, refs: [] }
  ];
  const rows = library.search({ kind: "observations", goal: goal.id }).groups.observations;
  assert.deepEqual(rows[0].practice, practice);
  assert.equal(rows[0].observed_at, observed_at);
  assert.equal(rows[0].text, entry.text);
  assert.deepEqual(rows[0].refs, [{ ...ref, title: "录音课" }]);
  assert.equal(rows[1].practice.channel, "web");
  assert.equal(rows[1].practice.review, "");
  assert.equal(Object.hasOwn(rows[2], "practice"), false);
  assert.deepEqual(library.search({ kind: "observations", goal: goal.id, source: "upload" }).groups.observations, [rows[0]]);
});
