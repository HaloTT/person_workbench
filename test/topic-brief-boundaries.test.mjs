import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { createWebWorkspace } from "../plugins/topic-brief/index.mjs";
import { openRemoteWorkspace } from "../src/entries/remote-workspace.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

const day = n => `2026-12-0${n}`;
const at = n => Date.parse(day(n) + "T08:00:00+08:00");
const signal = new AbortController().signal;
const config = { topic: "合成订阅", keywords: ["剪辑"], stateFile: ":memory:", useWiki: true,
  sources: [{ name: "合成来源", url: "https://feed.example.org/rss" }] };
function feed(n) {
  const url = `https://news.example.org/${n}`;
  return [{ title: "合成条目剪辑" + n, summary: "", source: config.sources[0].name, time: at(n), key: url, url }];
}

test("only the owner form shows private editions, saved links, preferences or preview results", async t => {
  const directory = await mkdtemp(join(tmpdir(), "brief-boundaries-"));
  const origin = "https://workbench.example";
  const remote = openRemoteWorkspace({ file: join(directory, "remote.sqlite"), origin,
    account: { bot: "synthetic-bot", owner: "synthetic-owner" }, signInKey: Buffer.alloc(32, 4) });
  const settings = { ...config, stateFile: join(directory, "brief.sqlite") };
  const sources = { fetchFeed: () => feed(1), scoreKnowledgeRelevance: () => [2] };
  const brief = openTopicBrief(settings, { ...sources, notify: ({ id }) => ({ id, status: "queued" }) });
  const servers = [];
  t.after(async () => {
    for (const server of servers) await new Promise(resolve => server.close(resolve));
    brief.close();
    remote.close();
    await rm(directory, { recursive: true, force: true });
  });
  await brief.run(at(1), signal);
  brief.command.handle({ id: "preference", text: "主题晨报 多看 合成偏好" });
  const goal = { id: "synthetic-goal", title: "合成目标", active: true };
  assert.ok(brief.mark({ day: day(1), key: feed(1)[0].key, action: "收藏", goal: goal.id }));
  let queries = 0;
  const plugin = createWebWorkspace({ config: settings, scoreKnowledgeRelevance: sources.scoreKnowledgeRelevance,
    notificationStatus() { queries++; return { status: "sent", sentAt: at(1), queuedAt: at(1) }; } },
  { fetchFeed: () => feed(2), clock: () => at(2) });
  const params = await plugin.pages.find(page => page.id === "subscription").submit({ form: new URLSearchParams({
    action: "preview", topic: "合成草稿", keywords: "剪辑", sourceName: "合成来源", sourceUrl: config.sources[0].url,
    limit: "1", time: "08:00", revision: "0",
  }) });
  async function listen(options) {
    const server = createWebServer({ dataDirectory: directory, workbench: { listGoals: () => [goal] },
      pluginWorkspaces: [{ ...plugin, id: "brief", path: "/plugins/brief" }], ...options });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${server.address().port}`;
  }
  const local = await listen({});
  const external = await listen({ remoteWorkspace: remote, readingOnly: true });
  const login = await fetch(external + "/session/login", { method: "POST", redirect: "manual",
    headers: { Origin: origin }, body: new URLSearchParams({ code: remote.issueSignIn().code }) });
  assert.equal(login.status, 303);
  const owner = { headers: { Cookie: login.headers.get("set-cookie").split(";", 1)[0] } };
  const { frameBase } = await (await fetch(external + "/api/workbench/plugins", owner)).json();
  for (const [id, privateText] of [["history", "合成偏好"], ["saved", "合成目标"], ["subscription", "合成草稿"]]) {
    const path = `/plugins/brief/pages/${id}?${params}`;
    assert.equal((await fetch(external + "/api" + path)).status, 401);
    for (const response of [await fetch(local + "/api" + path), await fetch(external + "/api" + path, owner)]) {
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes(privateText));
      assert.match(html, /_workbench_form/u);
      assert.match(html, /合成条目剪辑/u);
    }
    const before = queries;
    for (const session of [undefined, owner]) {
      const response = await fetch(external + frameBase + path, session);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /请从本人工作台打开/u);
      assert.doesNotMatch(html, /合成|example\.org|synthetic-goal|Wiki|topic-brief:|_workbench_form|已确认发送|<form/u);
    }
    assert.equal(queries, before);
  }
});

test("a failing or unacknowledged older edition never blocks the next event or retries an accepted one", async t => {
  let n = 1;
  let recovered = false;
  const attempts = [];
  const brief = openTopicBrief(config, { fetchFeed: () => feed(n), async notify(notice) {
    attempts.push(notice);
    if (notice.id.endsWith(day(1)) && !recovered) {
      if (n < 3) throw new Error("lost receipt");
      return { id: "wrong-id", status: "queued" };
    }
    return { id: notice.id, status: recovered ? "duplicate" : "queued" };
  } });
  t.after(brief.close);
  await assert.rejects(brief.run(at(n), signal), /lost receipt/u);
  n++;
  await assert.rejects(brief.run(at(n), signal), /lost receipt/u);
  assert.equal(brief.edition(day(2)).status, "queued");
  n++;
  await assert.rejects(brief.run(at(n), signal), /回执/u);
  assert.equal(brief.edition(day(1)).status, "pending");
  assert.equal(brief.edition(day(3)).status, "queued");
  recovered = true;
  await brief.run(at(n), signal);
  await brief.run(at(n), signal);
  assert.deepEqual(attempts.map(item => item.triggeredAt), [at(1), at(1), at(2), at(1), at(3), at(1)]);
  assert.deepEqual(attempts[0], attempts.at(-1));
  assert.equal(brief.edition(day(1)).status, "queued");
});

test("cancelling a failed enqueue stops the batch and leaves later editions available for recovery", async t => {
  let n = 1;
  const controller = new AbortController();
  const attempts = [];
  const brief = openTopicBrief(config, { fetchFeed: () => feed(n), notify({ id }) {
    attempts.push(id);
    if (n === 1) throw new Error("offline");
    if (!controller.signal.aborted) {
      controller.abort();
      throw new Error("stop sending");
    }
    return { id, status: "queued" };
  } });
  t.after(brief.close);
  await assert.rejects(brief.run(at(n), signal), /offline/u);
  n++;
  await assert.rejects(brief.run(at(n), controller.signal), { name: "AbortError" });
  assert.equal(attempts.length, 2);
  assert.equal(brief.edition(day(2)).status, "pending");
  await brief.run(at(n), signal);
  assert.equal(attempts.length, 4);
  assert.equal(brief.edition(day(2)).status, "queued");
});
