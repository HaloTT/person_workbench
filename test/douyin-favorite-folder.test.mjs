import assert from "node:assert/strict";
import { test } from "node:test";
import { createFolderCapture } from "../src/submissions/douyin-favorite-folder.mjs";

const catalog = "https://www.douyin.com/aweme/v1/web/collects/list/";
const details = (folder, cursor) => `https://www.douyin.com/aweme/v1/web/collects/video/list/?collects_id=${folder}&cursor=${cursor}`;
const work = (id, fields) => ({ aweme_id: id, desc: "合成片段", video: {}, ...fields });
const page = (items, has_more = 0, cursor = 0) => JSON.stringify({ status_code: 0, has_more, cursor, aweme_list: items });
const folders = names => JSON.stringify({ status_code: 0, collects_list: names.map((name, i) => ({ collects_name: name, collects_id_str: String(i + 1) })) });

test("named collection imports only its public videos from a continuous, deduplicated page chain", () => {
  const capture = createFolderCapture("剪辑");
  capture.accept(catalog, folders(["其他", "剪辑"]));
  capture.accept(details("1", "0"), page([work("111")]));
  assert.equal(capture.wants("https://www.douyin.com/aweme/v1/web/aweme/listcollection/"), false);
  assert.equal(capture.wants(details("2", "0").replace("www.douyin.com", "example.org")), false);
  capture.accept(details("2", "0"), page([work("1234567890123456789"), work("321")], 1, 15)
    .replace('"aweme_id":"1234567890123456789"', '"aweme_id":1234567890123456789'));
  assert.throws(capture.result, /分页/);
  capture.accept(details("2", "15"), page([work("321"), work("333", { images: [{}] }),
    work("444", { status: { private_status: 1 } }), work("555", { status: { is_delete: true } }), work("777")]));
  assert.deepEqual(capture.result().items.map(v => v.id), ["1234567890123456789", "321", "777"]);
  assert.equal(capture.result().items[0].url, "https://www.douyin.com/video/1234567890123456789");
});

test("unknown and ambiguous names, unavailable pages and cursor cycles cannot import a partial folder", () => {
  const capture = createFolderCapture("剪辑");
  assert.throws(capture.result, /没有.*名称/);
  capture.accept(catalog, folders(["剪辑"]));
  capture.accept(details("1", "0"), JSON.stringify({ status_code: 9, aweme_list: [] }));
  assert.throws(capture.result, /分页/);
  capture.accept(details("1", "0"), page([], 1, 0));
  assert.throws(capture.result, /分页/);
  capture.accept(details("1", "0"), page([]));
  assert.deepEqual(capture.result(), { title: "剪辑", items: [] });
  capture.accept(catalog, folders(["剪辑", "剪辑"]));
  assert.throws(capture.result, /同名/);
});
