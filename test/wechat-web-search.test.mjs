import assert from "node:assert/strict";
import { test } from "node:test";
import { searchWechatWeb } from "../src/entries/wechat/web-search.mjs";

test("WeChat web search cites only public pages observed in completed tool calls", async () => {
  const result = await searchWechatWeb("今天 CCTV-5 有什么节目？", { generate: async (prompt, _schema, signal, { onWebSearch }) => {
    assert.match(prompt, /今天 CCTV-5 有什么节目/u);
    assert.match(prompt, /"timeZone":"Asia\/Shanghai"/u);
    assert.equal(signal.aborted, false);
    onWebSearch({ action: { type: "open_page", url: "https://tv.example.com/schedule?d=20261202#cctv5" } });
    onWebSearch({ results: [{ url: "https://sports.example.com/schedule" }, { url: "http://127.0.0.1/private" }] });
    return { answer: "19:30 女排联赛。", sources: ["https://not-searched.example.com/", "http://127.0.0.1/private",
      "https://tv.example.com/schedule?d=20261202&utm_source=openai", "https://sports.example.com/schedule"] };
  } });
  assert.equal(result, "19:30 女排联赛。\n\n来源\nhttps://tv.example.com/schedule?d=20261202\nhttps://sports.example.com/schedule");
});

test("WeChat web search with no confirmed sources returns a no-result reply", async () => {
  const result = await searchWechatWeb("今天有什么节目？", {
    generate: async () => ({ answer: "这一条内容未经核实。", sources: ["https://tv.example.com/schedule"] })
  });
  assert.match(result, /没有查到能核实的公开资料/u);
  assert.doesNotMatch(result, /这一条内容未经核实|https:/u);
});
