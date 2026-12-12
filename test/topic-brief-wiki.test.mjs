import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { createWebWorkspace } from "../plugins/topic-brief/index.mjs";

const now = Date.parse("2026-12-05T08:00:00+08:00");
const signal = new AbortController().signal;
const source = { name: "合成周刊", url: "https://news.example.org/feed.xml" };
const config = { topic: "视频制作", keywords: ["剪辑", "采访"], sources: [source], limit: 5, time: "08:00",
  stateFile: ":memory:", useWiki: true };
const form = { topic: config.topic, keywords: config.keywords.join("、"), sourceName: source.name, sourceUrl: source.url,
  limit: "5", time: "08:00", revision: "0" };
const render = (page, searchParams = new URLSearchParams()) => page.render({ searchParams, workspacePath: "/plugins/brief",
  formAction: { token: "synthetic-token", path: "/api/plugins/brief/pages/" + page.id } });
function item(id, title, summary = "") {
  const url = "https://news.example.org/" + id;
  return { title, summary, source: source.name, time: now - id * 1000, url, key: url };
}
const feed = () => [item(1, "剪辑基础"), item(2, "采访剪辑", "环境收音"), item(3, "剪辑字幕", "复核字幕"),
  item(4, "剪辑调色"), item(5, "剪辑广告", "复核字幕"), item(6, "采访示例"), item(7, "采访剪辑步骤")];
const scores = texts => texts.map(text => text.includes("复核字幕") ? 2 : text.includes("环境收音") ? 1 : 0);

test("web draft, saved subscription and scheduled copy all honor blocks, boosts, Wiki, keyword count and recency", async t => {
  const directory = await mkdtemp(join(tmpdir(), "brief-wiki-"));
  const trusted = { stateFile: join(directory, "brief.sqlite"), useWiki: true };
  const calls = [];
  const scoreKnowledgeRelevance = async texts => { calls.push(texts); return scores(texts); };
  const notices = [];
  const brief = openTopicBrief(trusted, { fetchFeed: feed, scoreKnowledgeRelevance,
    notify(notice) { notices.push(notice); return { id: notice.id, status: "queued" }; } });
  t.after(async () => { brief.close(); await rm(directory, { recursive: true, force: true }); });
  brief.command.handle({ id: "one", text: "主题晨报 屏蔽 广告" });
  brief.command.handle({ id: "two", text: "主题晨报 多看 调色" });
  const ids = [];
  const [history, settings] = createWebWorkspace({ config: trusted, scoreKnowledgeRelevance, notificationStatus(id) {
    ids.push(id);
    return { status: "sent", queuedAt: now, sentAt: now + 60_000 };
  } }, { fetchFeed: feed, clock: () => now }).pages;
  const result = await settings.submit({ form: new URLSearchParams({ ...form, action: "preview" }) });
  const html = await render(settings, result);
  assert.deepEqual(brief.days(), []);
  assert.equal(notices.length, 0);
  assert.deepEqual(calls, [feed().map(entry => entry.title + " " + entry.summary)]);
  const expected = ["剪辑调色", "剪辑字幕", "采访剪辑", "采访剪辑步骤", "剪辑基础"];
  const beforeOmissions = html.split('id="omitted"')[0];
  assert.deepEqual(Array.from(beforeOmissions.matchAll(/target="_top">([^<]+) ↗<\/a>/gu), match => match[1]), expected);
  assert.match(html, /Wiki \+2 · 涉及待复核知识/u);
  assert.match(html, /Wiki \+1 · 适合补充现有知识/u);
  assert.match(html, /屏蔽「广告」/u);
  await settings.submit({ form: new URLSearchParams({ ...form, action: "save" }) });
  await brief.run(now, signal);
  assert.deepEqual(brief.edition("2026-12-05").selected.map(entry => entry.title), expected);
  assert.deepEqual(calls[1], calls[0]);
  assert.match(notices[0].text, /剪辑字幕[\s\S]*涉及待复核知识[\s\S]*采访剪辑[\s\S]*适合补充现有知识/u);
  assert.doesNotMatch(notices[0].text, /广告|环境收音|复核字幕/u);
  const archived = await render(history);
  assert.match(archived, /Wiki \+2 · 涉及待复核知识/u);
  assert.match(archived, /微信已确认发送/u);
  assert.deepEqual(ids, ["topic-brief:2026-12-05"]);
  await brief.run(now + 10_000, signal);
  assert.equal(calls.length, 2);
  assert.equal(notices.length, 1);
});

test("only a literal true in trusted configuration grants Wiki access, never a form or feed field", async t => {
  for (const useWiki of [undefined, false, "true", 1]) {
    const trusted = { ...config, useWiki };
    let calls = 0;
    const scoreKnowledgeRelevance = () => { calls++; return [0, 2]; };
    const fetchFeed = () => [item(1, "剪辑基础"), { ...item(2, "剪辑字幕"), wikiScore: 2 }];
    const brief = openTopicBrief(trusted, { fetchFeed, scoreKnowledgeRelevance, notify: ({ id }) => ({ id, status: "queued" }) });
    t.after(brief.close);
    brief.configure(config, 0);
    const preview = await brief.preview(config, now, signal);
    assert.equal(preview.selected[0].title, "剪辑基础");
    assert.equal(preview.selected[1].wikiScore, undefined);
    await brief.run(now, signal);
    assert.doesNotMatch(brief.edition("2026-12-05").body, /待复核知识/u);
    const [, settings] = createWebWorkspace({ config: trusted, scoreKnowledgeRelevance }, { fetchFeed, clock: () => now }).pages;
    const params = await settings.submit({ form: new URLSearchParams({ ...form, action: "preview", useWiki: "true" }) });
    assert.doesNotMatch(await render(settings, params), /Wiki 评分|涉及待复核知识/u);
    assert.equal(calls, 0);
  }
});

test("missing, invalid and failed Wiki scoring keep normal ranking and avoid leaking provider errors", async t => {
  const fetchFeed = () => [item(1, "采访剪辑"), item(2, "剪辑字幕")];
  for (const scoreKnowledgeRelevance of [undefined, () => [2], () => [0, 3], () => [0, "2"],
    () => [, 2], async () => { throw new Error("private-wiki-detail"); }]) {
    const brief = openTopicBrief(config, { fetchFeed, scoreKnowledgeRelevance, notify: ({ id }) => ({ id, status: "queued" }) });
    t.after(brief.close);
    const preview = await brief.preview(config, now, signal);
    assert.equal(preview.wikiStatus, "unavailable");
    assert.equal(preview.selected[0].title, "采访剪辑");
    await brief.run(now, signal);
    const edition = brief.edition("2026-12-05");
    assert.equal(edition.wikiStatus, "unavailable");
    assert.equal(edition.selected[0].title, "采访剪辑");
    assert.doesNotMatch(edition.body, /待复核知识|private-wiki-detail/u);
  }
  const [, page] = createWebWorkspace({ config }, { fetchFeed, clock: () => now }).pages;
  const result = await page.submit({ form: new URLSearchParams({ ...form, action: "preview" }) });
  assert.match(await render(page, result), /Wiki 评分暂不可用/u);
});

test("Wiki batches respect both input limits and never apply partial results", async t => {
  const entries = Array.from({ length: 2001 }, (_, i) => item(i, "剪辑" + i, i === 0 ? "字".repeat(3000) : ""));
  const sizes = [];
  const brief = openTopicBrief(config, { fetchFeed: () => entries, scoreKnowledgeRelevance(texts) {
    sizes.push([texts.length, texts[0].length]);
    if (texts.length === 1) throw new Error("unavailable");
    return texts.map((_, i) => i === 5 ? 2 : 0);
  } });
  t.after(brief.close);
  const preview = await brief.preview(config, now, signal);
  assert.deepEqual(sizes, [[2000, 2000], [1, "剪辑2000 ".length]]);
  assert.equal(preview.selected[0].title, "剪辑0");
  assert.equal(preview.wikiStatus, "unavailable");
});

test("aborting during Wiki scoring cancels publication, even if the scorer also fails", async t => {
  const controller = new AbortController();
  const brief = openTopicBrief(config, { fetchFeed: feed, scoreKnowledgeRelevance() {
    controller.abort();
    throw new Error("cancelled");
  }, notify: () => assert.fail("cancelled edition must not be sent") });
  t.after(brief.close);
  await assert.rejects(brief.run(now, controller.signal), { name: "AbortError" });
  assert.deepEqual(brief.days(), []);
});
