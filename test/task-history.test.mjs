import assert from "node:assert/strict";
import test from "node:test";
import { buildTaskHistory } from "../src/entries/web/task-history.js";

test("repeated search receipts for one note leave one history row and one upgrade action", () => {
  const note = { task_id: "note" };
  const other = { task_id: "other" };
  const receipts = [
    { id: 4, status: "complete", notes: [{ note_id: "note", upgrade_available: true }] },
    { id: 3, status: "complete", notes: [{ note_id: "note", upgrade_available: true }] },
    { id: 2, status: "complete", notes: [{ note_id: "other" }, { title: "未完成的来源", error: "缺少字幕" }] },
    { id: 1, status: "clarification", question: "哪一位？" },
  ];

  const { rows, upgrades } = buildTaskHistory([note, other], receipts);
  assert.deepEqual(rows, [
    { discovery: { ...receipts[2], notes: [receipts[2].notes[1]] } },
    { discovery: receipts[3] },
    note,
    other,
  ]);
  assert.deepEqual([...upgrades], [["note", 4]]);
});
