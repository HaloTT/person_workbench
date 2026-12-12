import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

test("storage notice groups identical warnings only and counts every reference", async () => {
  const source = await readFile(new URL("../src/entries/web/storage.js", import.meta.url), "utf8");
  const nodes = new Map();
  const element = () => ({
    addEventListener(event, handler) { this[event] = handler; },
    hidden: true, value: "", children: [], append() {}, replaceChildren() {}, querySelector: () => null,
  });
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }
  $("storage").querySelector = element;
  const first = "Wiki 待复核《构图》 · 外部资料缺失 · 2–5 字符";
  const second = "Wiki 待复核《构图》 · 外部资料缺失 · 2–6 字符";
  const other = "Wiki《构图》知识点 1 · 外部资料缺失 · 2–5 字符";
  const warnings = Object.freeze([first, second, first, other, second]);
  const summary = { notes: 1, pages: 1, videos: 0, plugins: 0, bytes: 200, directory: "backup", warnings };
  const usage = { items: [], backups: [], originalBytes: 0, videoBytes: 0, noteBytes: 0 };
  runInNewContext(source.replace(/^import .*;$/m, ""), {
    $, element, document: element(), location: { pathname: "/", hash: "" },
    api: async path => path === "/api/storage/backup" ? summary : usage,
    message(node, value) { node.textContent = value; },
  });
  const create = $("storage-create").click;
  const notice = $("storage-notice");
  await create();
  assert.deepEqual(notice.textContent.split("\n").slice(1), [
    "警告 · 备份前已有 5 处引用需要复核。", first + "（共 2 处）", second + "（共 2 处）", other + "。 backup",
  ]);
  summary.warnings = [];
  await create();
  assert.match(notice.textContent, /已备份并校验/);
  assert.doesNotMatch(notice.textContent, /警告|共 \d+ 处/);
});
