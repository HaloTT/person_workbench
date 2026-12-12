import { test } from "node:test";
import assert from "node:assert/strict";
import { appendItem, compact, move, preset, rectangles } from "../src/entries/web/home-grid.js";

const catalog = new Map(["quick", "notes", "knowledge", "links", "stats", "chart", "pending", "running", "activity"]
  .map(id => [id, { id }]));
catalog.set("finance/updates", { id: "finance/updates", title: "金融动态", maxWidth: 2 });

function validate(rects, columns) {
  const cells = new Set();
  for (const { x, y, w, h } of rects) {
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= columns);
    for (let i = x; i < x+w; i++) for (let j = y; j < y+h; j++) {
      const key = i + "/" + j;
      assert.ok(!cells.has(key), "overlap at " + key);
      cells.add(key);
    }
  }
}

test("日常首页按使用频率映射到手机，未装金融时保留其它内容", () => {
  const items = preset("daily", catalog);
  assert.deepEqual(items.map(i => i.type), ["quick", "notes", "finance/updates", "knowledge"]);
  assert.deepEqual(rectangles(items, true, catalog).map(r => r.id), items.map(i => i.id));
  const basic = new Map(catalog);
  basic.delete("finance/updates");
  assert.deepEqual(preset("daily", basic).map(i => i.type), ["quick", "notes", "knowledge"]);
  for (const name of ["daily", "tasks", "read"]) for (const phone of [false, true]) {
    validate(rectangles(preset(name, catalog), phone, catalog), phone ? 2 : 4);
  }
});

test("单独调整手机布局、隐藏组件和填补空行，电脑位置保持不变", () => {
  const items = preset("daily", catalog);
  const desktop = rectangles(items, false, catalog);
  move(items, items[1].id, { x: 0, y: 0 }, true, catalog);
  assert.equal(rectangles(items, true, catalog)[0].id, items[1].id);
  items[1].mobile.hidden = true;
  compact(items, true, catalog);
  const shown = rectangles(items, true, catalog);
  assert.equal(shown.length, 3);
  assert.equal(shown[0].y, 0);
  assert.deepEqual(rectangles(items, false, catalog), desktop);
  validate(shown, 2);
});

test("多份组件独立，移动与放大不越界、不重叠，遵循插件最大宽度", () => {
  const items = preset("daily", catalog);
  const second = appendItem(items, catalog.get("notes"), catalog);
  assert.notEqual(second, items.find(i => i.type === "notes").id);
  for (const phone of [false, true]) {
    for (const id of items.map(i => i.id)) {
      move(items, id, { x: 5, y: -1, w: 7, h: 4 }, phone, catalog);
      const rects = rectangles(items, phone, catalog);
      validate(rects, phone ? 2 : 4);
      assert.ok(rects.find(r => r.id === items.find(i => i.type === "finance/updates").id).w <= 2);
    }
  }
});
