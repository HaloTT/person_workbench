import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { parseFeed, publicAddress } from "../plugins/topic-brief/feed.mjs";
import { createWebWorkspace } from "../plugins/topic-brief/index.mjs";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

const day = n => `2026-12-0${n}`;
const at = n => Date.parse(day(n) + "T08:00:00+08:00");
const signal = new AbortController().signal;
const formAction = { path: "/api/plugins/brief/pages/history", token: "synthetic" };
const source = { name: "周刊", url: "https://rss.example.org/feed" };
const atom = { name: "月刊", url: "https://atom.example.org/feed" };
const url = slug => "https://news.example.org/" + slug;
const draft = { topic: "采访", time: "08:00", limit: "1", keywords: "剪辑", sourceName: source.name, sourceUrl: source.url, revision: "0" };
const render = (page, params = {}) => page.render({ formAction, searchParams: new URLSearchParams(params), workspacePath: "/plugins/brief" });
const submit = (page, fields) => page.submit({ form: new URLSearchParams(fields) });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "topic-brief-web-"));
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await rm(directory, { recursive: true, force: true });
  });
  const config = { stateFile: join(directory, "brief.sqlite"), topic: "采访", keywords: ["剪辑"], sources: [source, atom], limit: 1 };
  return { directory, config, cleanup };
}

function rss(entries, n, onInvalid) {
  const xml = `<rss version="2.0"><channel>${entries.map(([slug, title]) => `<item><title>${title}</title>
    <link>${url(slug)}</link><pubDate>${new Date(at(n)).toUTCString()}</pubDate></item>`).join("")}
    <item><title>缺时间和链接</title></item></channel></rss>`;
  return parseFeed(xml, source, onInvalid);
}

function feedEntry(n) {
  return parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>剪辑方法 ${n}</title>
    <updated>${new Date(at(n)).toISOString()}</updated><link href="${url("atom-" + n)}"/></entry></feed>`, atom);
}

test("seven simulated editions keep selections, misses, source outages, retry receipts and quiet days separate", async t => {
  const { config, cleanup } = await fixture(t);
  let n = 1;
  let retry = false;
  const notices = [];
  const brief = openTopicBrief(config, {
    fetchFeed(input, _signal, onInvalid) {
      if ((n === 3 && !retry) || (n === 5 && input === source)) throw new Error("private-error-body");
      if (input === atom) return n >= 3 && n !== 4 ? feedEntry(n) : [];
      if (n === 1) return rss([["a", "剪辑 A"], ["b", "剪辑 B"], ["off", "采访录音"], ["a?utm_source=z", "剪辑 A"]], n, onInvalid);
      if (n === 2) return rss([["a", "剪辑 A"], ["b", "剪辑 B"], ["ad", "剪辑广告"]], n, onInvalid);
      if (n === 4) return rss([["other", "未命中主题"]], n, onInvalid);
      return [];
    },
    notify(notice) {
      notices.push(notice);
      if (n === 6) throw new Error("lost receipt");
      return { id: notice.id, status: notice.id.endsWith(day(6)) ? "duplicate" : "queued" };
    },
  });
  cleanup.push(brief.close);
  const [history] = createWebWorkspace({ config }).pages;
  await brief.run(at(1), signal);
  assert.equal(brief.edition(day(1)).selected[0].title, "剪辑 A");
  assert.deepEqual(brief.edition(day(1)).omitted.map(item => item.reason), ["未命中关键词", "同一期重复", "超出条数上限"]);
  assert.equal(brief.edition(day(1)).sources[0].invalid, 1);
  await submit(history, { action: "无关", day: day(1), key: url("b") });
  await submit(history, { action: "漏选", day: day(1), key: url("off") });
  await submit(history, { action: "屏蔽", day: day(1), keyword: "广告" });
  assert.match(brief.readPreferences(), /屏蔽 广告/u);
  assert.match(await render(history), /已标记漏选/u);
  n = 2;
  await brief.run(at(n), signal);
  assert.deepEqual(brief.edition(day(n)).omitted.map(item => item.reason), [day(1) + " 已入选", "已标记无关", "屏蔽「广告」"]);
  assert.equal(brief.edition(day(n)).status, "empty");
  assert.doesNotMatch(await render(history), /topic-brief:|已入队/u);
  n = 3;
  await assert.rejects(brief.run(at(n), signal), /稍后重试/u);
  const failed = await render(history);
  assert.match(failed, /未成刊/u);
  assert.doesNotMatch(failed, /private-error-body|空刊 ·|已入队/u);
  retry = true;
  await brief.run(at(n) + 900_000, signal);
  assert.equal(brief.edition(day(n)).failures.length, 2);
  assert.equal(brief.edition(day(n)).status, "queued");
  n = 4;
  await brief.run(at(n), signal);
  assert.match(await render(history), /未命中关键词/u);
  n = 5;
  await brief.run(at(n), signal);
  assert.match(brief.edition(day(n)).body, /本期未取得：周刊/u);
  n = 6;
  await assert.rejects(brief.run(at(n), signal), /lost receipt/u);
  assert.match(await render(history), /未入队 · 等待重试/u);
  n = 7;
  await brief.run(at(n), signal);
  assert.deepEqual(notices.map(entry => entry.triggeredAt), [at(1), at(3) + 900_000, at(5), at(6), at(6), at(7)]);
  assert.deepEqual(notices[3], notices[4]);
  assert.deepEqual(brief.days(), [7, 6, 5, 4, 3, 2, 1].map(day));
  assert.equal(brief.edition(day(6)).status, "queued");
  assert.match(await render(history), /已入队 · 发送确认未知/u);
  const statuses = { queued: "等待发送确认", sent: "微信已确认发送", paused: "发送暂停", expired: "已过期", unknown: "发送确认未知" };
  for (const [status, text] of Object.entries(statuses)) {
    const ids = [];
    const [page] = createWebWorkspace({ config, notificationStatus(id) {
      ids.push(id);
      return { status, queuedAt: at(7), sentAt: status === "sent" ? at(7) + 60_000 : null };
    } }).pages;
    const html = await render(page);
    assert.deepEqual(ids, ["topic-brief:" + day(7)]);
    assert.ok(html.includes(text));
    assert.doesNotMatch(html, /已读/u);
    if (status === "sent") assert.match(html, /发送确认 2026-12-07 08:01/u);
    await render(page, { day: day(2) });
    assert.equal(ids.length, 1);
  }
});

test("a draft previews without sending or changing worker state, hot reload rejects stale edits", async t => {
  const { config: { stateFile }, cleanup } = await fixture(t);
  const config = { stateFile };
  let requests = 0;
  const fetchFeed = input => {
    ++requests;
    assert.equal(input.url, source.url);
    return rss([["draft", "剪辑试验"]], 1);
  };
  const notices = [];
  const worker = openTopicBrief(config, { fetchFeed, notify(notice) { notices.push(notice); return { id: notice.id, status: "queued" }; } });
  cleanup.push(worker.close);
  const [, settings] = createWebWorkspace({ config }, { fetchFeed, clock: () => at(1) }).pages;
  await worker.run(at(1), signal);
  assert.equal(requests, 0);
  const invalid = await submit(settings, { ...draft, action: "preview", sourceUrl: "https://127.0.0.1/", topic: '"><script>bad</script>' });
  const error = await render(settings, invalid);
  assert.match(error, /公开 HTTPS/u);
  assert.doesNotMatch(error, /<script>|topic-brief\.sqlite/u);
  assert.equal(requests, 0);
  const result = await submit(settings, { ...draft, action: "preview", stateFile: "overwrite" });
  assert.doesNotMatch(result.toString(), /example|overwrite|rss/u);
  assert.match(await render(settings, result), /剪辑试验/u);
  assert.deepEqual(worker.days(), []);
  assert.equal(worker.settings().config, null);
  assert.deepEqual(notices, []);
  await submit(settings, { ...draft, action: "save", stateFile: "overwrite" });
  const stale = await submit(settings, { ...draft, topic: "过期的修改", action: "save" });
  assert.match(await render(settings, stale), /订阅已更新/u);
  assert.equal(worker.settings().config.topic, "采访");
  assert.equal(requests, 1);
  await worker.run(at(1), signal);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /剪辑试验/u);
  assert.equal(requests, 2);
});

test("old empty editions never imply delivery and old queued issues without detail still show the original copy", async t => {
  const { config } = await fixture(t);
  const db = new DatabaseSync(config.stateFile);
  db.exec(`CREATE TABLE editions(day TEXT PRIMARY KEY, body TEXT NOT NULL, queued INTEGER NOT NULL);
    INSERT INTO editions VALUES('2026-12-01','',1),('2026-12-02','旧稿 <b>标题</b>',1);`);
  db.close();
  const [history] = createWebWorkspace({ config, notificationStatus() { throw new Error("unavailable"); } }).pages;
  assert.match(await render(history), /旧稿 &lt;b&gt;标题&lt;\/b&gt;/u);
  assert.match(await render(history), /旧刊未记录筛选明细/u);
  assert.match(await render(history, { day: day(1) }), /空刊 · 未发通知/u);
});

test("workspace form resolves archived links and current goal IDs, supports deduplication and removing a bookmark after pause", async t => {
  const { config, directory, cleanup } = await fixture(t);
  const brief = openTopicBrief(config, {
    fetchFeed: input => input === atom ? feedEntry(1) : [], notify: ({ id }) => ({ id, status: "queued" }),
  });
  cleanup.push(brief.close);
  await brief.run(at(1), signal);
  const module = fileURLToPath(new URL("../plugins/topic-brief/index.mjs", import.meta.url));
  const file = join(directory, "plugins.json");
  await writeFile(file, JSON.stringify({ plugins: [{ id: "brief", module, config }] }));
  const goal = { id: "goal-1", title: "学习 <音频>", context: "private-notes", active: true };
  const pluginWorkspaces = await loadPluginWorkspaces({ file, dataDirectory: directory });
  const server = createWebServer({ workbench: { listGoals: () => [goal] }, dataDirectory: directory, pluginWorkspaces });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/plugins/brief/pages/`;
  const view = async path => (await fetch(base + path)).text();
  const html = await view("history");
  assert.match(html, /学习 &lt;音频&gt;/u);
  assert.doesNotMatch(html, /private-notes|stateFile/u);
  const token = page => /name="_workbench_form" value="([^"]+)"/u.exec(page)[1];
  const post = async (path, fields) => {
    const response = await fetch(base + path, { method: "POST", headers: { Origin: "null" },
      body: new URLSearchParams({ _workbench_form: token(await view(path)), ...fields }) });
    assert.equal(response.status, 200);
    return response.text();
  };
  const fields = { day: day(1), action: "收藏", goal: goal.id, key: url("atom-1"), title: "fake" };
  assert.match(await post("history", { ...fields, key: url("fake") }), /未找到/u);
  assert.match(await post("history", { ...fields, goal: "fake" }), /不可用/u);
  assert.equal(brief.bookmarks("").length, 0);
  assert.match(await post("history", fields), /已收藏到目标/u);
  await post("history", fields);
  assert.equal(brief.bookmarks(goal.id).length, 1);
  assert.equal(brief.bookmarks(goal.id)[0].item.title, "剪辑方法 1");
  goal.active = false;
  assert.match(await post("history", fields), /目标已暂停/u);
  assert.match(await view("saved"), /剪辑方法 1/u);
  await post("saved", { ...fields, action: "取消收藏" });
  assert.equal(brief.bookmarks("").length, 0);
});

test("feed connections exclude loopback, LAN and link-local answers even when a DNS name was supplied", () => {
  for (const address of ["10.1.0.7", "127.0.0.1", "169.254.169.254", "192.168.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1"]) {
    assert.equal(publicAddress({ address, family: address.includes(":") ? 6 : 4 }), false);
  }
});

test("an outstanding queue error cannot hide a new edition, and retry never reselects its articles", async t => {
  const { config, cleanup } = await fixture(t);
  let n = 1;
  let available = false;
  const notices = [];
  const brief = openTopicBrief(config, {
    fetchFeed: input => input === atom ? feedEntry(n) : [],
    notify(notice) {
      if (!available) throw new Error("unavailable");
      notices.push(notice);
      return { id: notice.id, status: "queued" };
    },
  });
  cleanup.push(brief.close);
  await assert.rejects(brief.run(at(n), signal), /unavailable/u);
  n++;
  await assert.rejects(brief.run(at(n), signal), /unavailable/u);
  assert.deepEqual(brief.days(), [day(2), day(1)]);
  assert.equal(brief.edition(day(2)).status, "pending");
  available = true;
  await brief.run(at(n) + 900_000, signal);
  assert.deepEqual(notices.map(item => item.triggeredAt), [at(1), at(2)]);
  assert.equal(brief.edition(day(2)).status, "queued");
});

test("subscription changed while a source was in flight cannot finalize a stale edition", async t => {
  const { config, cleanup } = await fixture(t);
  const pending = Promise.withResolvers();
  const brief = openTopicBrief(config, { fetchFeed: () => pending.promise, notify: () => assert.fail("no matches") });
  cleanup.push(brief.close);
  const running = brief.run(at(1), signal);
  const [, settings] = createWebWorkspace({ config }).pages;
  await submit(settings, { ...draft, action: "save", keywords: "灯光" });
  pending.resolve(feedEntry(1));
  await running;
  assert.deepEqual(brief.days(), []);
  await brief.run(at(1), signal);
  assert.equal(brief.edition(day(1)).status, "empty");
  assert.deepEqual(brief.edition(day(1)).keywords, ["灯光"]);
});
