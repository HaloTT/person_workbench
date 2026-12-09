import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { parseFavoritePage, readOfficialFavorites } from "../src/submissions/douyin-open-favorites.mjs";
import { queueFavorite, reviewFavorites } from "../scripts/workbench-favorites.mjs";

const rows = [
  { ItemInfo: { BaseInfo: { Id: "7900000000000000001", Desc: "第一条" } } },
  { ItemInfo: { BaseInfo: { Id: "7900000000000000002", ItemTitle: "第二条" } } },
  { ItemInfo: { BaseInfo: { Caption: "第三条" }, ShareInfo: { Url: "https://www.douyin.com/video/7900000000000000003?tracking=unused" } } }
];
const output = data => JSON.stringify({ ok: true, data: { err_no: 0, data } });
const page = entries => parseFavoritePage(output({ Items: entries, HasMore: false }));

test("official 1.0.12 uses only visible ItemInfo, including titles and canonical share links", () => {
  const stdout = output({ Cursor: 1764000000000000, HasMore: true, ItemIds: ["7900000000000000009"], Items: [rows[0], rows[2]] });
  const { items, next, skipped } = parseFavoritePage(stdout);
  assert.deepEqual(items.map(({ id, title }) => [id, title]), [["7900000000000000001", "第一条"], ["7900000000000000003", "第三条"]]);
  assert.equal(skipped, 0);
  assert.equal(next, "1764000000000000");
  assert.throws(() => parseFavoritePage('{"ok":true,"data":{"err_no":401,"data":{"Items":[]}}}'), /未能返回/);
});

test("the official CLI adapter uses microsecond cursors and preserves numeric IDs exactly", async () => {
  const result = await readOfficialFavorites({ executable: "douyin-open-cli", count: 7, maxTime: "1765000000000000" },
    async (exe, args) => {
      assert.equal(exe, "douyin-open-cli");
      assert.deepEqual(args, ["user", "favorites", "--count", "7", "--output", "json", "--max-time", "1765000000000000"]);
      return { stdout: output({ Items: rows, Cursor: "1764000000000000", HasMore: true })
        .replace('"7900000000000000001"', "7900000000000000001") };
    });
  assert.equal(result.next, "1764000000000000");
  assert.equal(result.items[0].id, rows[0].ItemInfo.BaseInfo.Id);
  assert.equal(result.items[2].url, "https://www.douyin.com/video/7900000000000000003");
  assert.equal(result.skipped, 0);
  assert.equal(page([{ user_id: "999" }]).skipped, 1);
  assert.throws(() => parseFavoritePage(output({ recommendations: rows })), /无法识别/);
  assert.deepEqual(parseFavoritePage(output({ HasMore: false, ItemIds: [], Items: null })).items, []);
  assert.throws(() => parseFavoritePage('{"ok":false,"error":{"code":"AUTH_REQUIRED"}}'), /AUTH_REQUIRED/);
  await assert.rejects(readOfficialFavorites({ count: 31 }), /1 至 30/);
});

test("preview and cancellation do not submit, and repeated pages keep one entry per work", async () => {
  const firstPage = { ...page(rows.slice(0, 2)), next: "123" };
  const prompts = ["更多", "更多", "99", "2-3,2"];
  const submissions = [];
  const lines = [];
  let fetches = 0;
  const options = { firstPage, print: line => lines.push(line), ask: () => prompts.shift(), submit: item => {
    submissions.push(item.id);
    return submissions.length;
  }, loadMore: async before => {
    assert.equal(before, "123");
    if (!fetches++) throw new Error("分页暂时不可用");
    return { ...page(rows.slice(1)), next: "123" };
  } };
  assert.equal(await reviewFavorites({ ...options, previewOnly: true }), 0);
  assert.equal(await reviewFavorites({ ...options, ask: () => "" }), 0);
  assert.deepEqual(submissions, []);
  assert.equal(await reviewFavorites(options), 0);
  assert.deepEqual(submissions, ["7900000000000000002", "7900000000000000003"]);
  assert.ok(lines.some(line => line.includes("没有向前推进")));
  assert.ok(lines.some(line => line.includes("分页暂时不可用")));
  assert.ok(lines.some(line => line.includes("超出了当前预览")));
});

test("selected works enter the web video-note queue; a failed submission can be retried separately", async t => {
  const submitted = [];
  let unavailable = true;
  const discovery = { submitLink(url) {
    if (url.endsWith("2") && unavailable) throw new Error("synthetic interruption");
    submitted.push(url);
    return { id: submitted.length, status: "running" };
  } };
  const server = createWebServer({ workbench: { videoDiscovery: discovery } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const run = choice => reviewFavorites({ firstPage: page(rows), ask: () => choice,
    submit: item => queueFavorite(item, server.address().port), print: () => {} });
  assert.equal(await run("全部"), 1);
  assert.deepEqual(submitted.map(url => url.at(-1)), ["1", "3"]);
  unavailable = false;
  assert.equal(await run("2"), 0);
  assert.deepEqual(submitted.map(url => url.at(-1)), ["1", "3", "2"]);
});
