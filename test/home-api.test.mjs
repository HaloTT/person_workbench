import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { openRemoteWorkspace } from "../src/entries/remote-workspace.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createBackup, restoreBackup } from "../src/storage/backup.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";

const note = { id: "w1", type: "notes", title: "我的剪辑", filter: "剪辑", limit: 5, x: 0, y: 0, w: 2, h: 2 };
const page = { id: "daily", name: "日常", items: [note,
  { ...note, id: "w2", x: 2, title: "", filter: "访谈", mobile: { x: 0, y: 2, w: 2, h: 1, hidden: true } },
  { ...note, id: "w3", y: 2, type: "offline/news" }] };
const layout = { version: 1, defaultId: page.id, pinned: ["示例 / 插件"], mobileEntry: "wiki",
  pages: [page, { id: "blank", name: "空白", items: [] }] };
const save = (url, layout, revision, headers = {}) => fetch(url + "/api/home", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ revision, layout }),
});

async function fixture(t) {
  const temp = await mkdtempDisposable(join(tmpdir(), "workbench-home-"));
  const dataDirectory = temp.path;
  const file = join(dataDirectory, "workbench.sqlite");
  const running = [];
  t.after(async () => {
    for (const { server, workbench } of running) {
      await new Promise(resolve => server.close(resolve));
      await workbench.close();
    }
    await temp.remove();
  });
  async function serve(options = {}) {
    const workbench = createWorkbench({ store: openStore(file), dataDirectory });
    const server = createWebServer({ workbench, dataDirectory, ...options });
    running.push({ server, workbench });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + server.address().port;
  }
  return { dataDirectory, serve };
}

test("two editors share one layout record and cannot overwrite a newer revision, even on first save", async t => {
  const { serve } = await fixture(t);
  const a = await serve();
  const b = await serve();
  const initial = await fetch(a + "/api/home");
  assert.equal(initial.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await initial.json(), { revision: 0, layout: null, widgets: [] });
  const results = await Promise.all([save(a, layout, 0), save(b, layout, 0)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.deepEqual(await (await fetch(b + "/api/home")).json(), { revision: 1, layout, widgets: [] });
  const blank = { version: 1, pages: [layout.pages[1]], defaultId: "blank", pinned: [] };
  assert.deepEqual(await (await save(b, blank, 1)).json(), { revision: 2 });
  assert.equal((await save(a, layout, 1)).status, 409);
  const reopened = await serve();
  assert.deepEqual(await (await fetch(reopened + "/api/home")).json(), { revision: 2, layout: blank, widgets: [] });
});

test("backup and restore preserve the layout and its version when a plugin is unavailable", async t => {
  const { dataDirectory, serve } = await fixture(t);
  assert.equal((await save(await serve(), layout, 0)).status, 200);
  await using copy = await mkdtempDisposable(join(tmpdir(), "workbench-home-copy-"));
  const backup = join(copy.path, "backup");
  const restored = join(copy.path, "restored");
  await createBackup({ dataDirectory, destination: backup });
  await restoreBackup({ source: backup, destination: restored });
  const store = openStore(join(restored, "workbench.sqlite"));
  try {
    assert.deepEqual(store.homeLayouts.read(), { revision: 1, layout });
  } finally { store.close(); }
});

test("invalid grid coordinates, IDs, unexpected fields and oversized submissions leave the layout intact", async t => {
  const base = await (await fixture(t)).serve();
  const items = rows => ({ ...layout, pages: [{ ...page, items: rows }] });
  for (const candidate of [null, [], { ...layout, pages: [] }, { ...layout, pages: [page, page] },
    { ...layout, defaultId: "other" }, { ...layout, version: 2 }, { ...layout, token: "private" },
    { ...layout, pinned: ["a", "a"] }, items([note, note]), items([null]),
    ...[{ type: "untrusted/link/path" }, { limit: 21 }, { filter: "a".repeat(161) }, { x: 3 }, { h: 0 },
      { mobile: { x: 1, y: 0, w: 2, h: 1, hidden: false } }, { content: "private" }]
      .map(change => items([{ ...note, ...change }]))]) {
    assert.equal((await save(base, candidate, 0)).status, 400);
  }
  assert.equal((await save(base, layout, "0")).status, 400);
  assert.equal((await save(base, layout, 0, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await save(base, { ...layout, extra: "x".repeat(2 * 1024 * 1024) }, 0)).status, 413);
  assert.equal((await save(base, layout, 0, { Origin: "https://outside.example" })).status, 403);
  assert.equal((await fetch(base + "/api/home", { headers: { "X-Forwarded-For": "127.0.0.1" } })).status, 403);
  assert.equal((await save(base, layout, 0)).status, 200);
});

test("the documented example is discovered independently of the menu and failures are isolated", async t => {
  const { dataDirectory, serve } = await fixture(t);
  const file = join(dataDirectory, "plugins.json");
  const module = fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url));
  await writeFile(file, JSON.stringify({ plugins: [{ id: "sample", module, config: { key: "private-key" } }] }));
  const pluginWorkspaces = await loadPluginWorkspaces({ file, dataDirectory });
  pluginWorkspaces.push({ id: "other", title: "其他", path: "/plugins/other", pages: [{ id: "summary", title: "摘要" }],
    widgets: [
      { id: "bad", title: "故障", page: "summary", load() { throw new Error("private-key"); } },
      { id: "escape", title: "异常", page: "summary", load: () => ({ items: [{ title: "item", page: "../x" }] }) },
      { id: "ok", title: "正常", page: "summary", load: ({ filter, limit }) => ({
        items: [{ title: filter, detail: String(limit), query: { value: filter }, anchor: "results", href: "https://outside.example" },
          { title: "超出数量" }] }) },
    ] });
  const base = await serve({ pluginWorkspaces });
  const snapshot = await (await fetch(base + "/api/home")).json();
  assert.doesNotMatch(JSON.stringify(snapshot), /private-key|load|config/);
  assert.equal(snapshot.widgets.length, 4);
  assert.equal(snapshot.widgets[0].id, "sample/notice");
  assert.equal(snapshot.widgets[0].href, "/plugins/sample/status");
  assert.doesNotMatch(await (await fetch(base + "/api/workbench/plugins")).text(), /widgets|private-key/);
  const load = (widget, filter = "", limit = 5) =>
    fetch(base + "/api/home/widget?" + new URLSearchParams({ widget, filter, limit }));
  for (const id of ["other/bad", "other/escape"]) {
    const result = await load(id);
    assert.equal(result.status, 503);
    assert.doesNotMatch(await result.text(), /private-key/);
  }
  assert.equal((await load("missing/notice")).status, 404);
  assert.equal((await load("sample/notice", "", 21)).status, 400);
  assert.equal((await load("sample/notice", "a".repeat(161))).status, 400);
  assert.deepEqual(await (await load("sample/notice", "无匹配")).json(), { items: [] });
  assert.deepEqual(await (await load("sample/notice")).json(), {
    items: [{ title: "合成通知", detail: "通知状态未知", href: "/plugins/sample/status" }],
  });
  assert.deepEqual(await (await load("other/ok", "&a=b", 1)).json(), {
    items: [{ title: "&a=b", detail: "1", href: "/plugins/other/summary?value=%26a%3Db#results" }],
  });
});

test("LAN visitors can open the shell but cannot read or write owner layouts or invoke plugins", async () => {
  const server = createWebServer({ workbench: {}, lanInterfaces: [{ address: "192.168.7.1", prefix: 24 }] });
  const [handle] = server.listeners("request");
  for (const [method, url, expected] of [["GET", "/", 200], ["GET", "/api/home", 403],
    ["POST", "/api/home", 403], ["GET", "/api/home/widget?widget=sample%2Fentry", 403]]) {
    const req = { method, url, complete: true, headers: { host: "192.168.7.1:8787" },
      socket: { localAddress: "192.168.7.1", localPort: 8787, remoteAddress: "192.168.7.2" } };
    const res = { setHeader() {}, writeHead(code) { this.code = code; }, end() {} };
    await handle(req, res);
    assert.equal(res.code, expected);
  }
});

test("a stalled widget aborts after eight seconds and can be retried independently", async t => {
  let previous;
  const pluginWorkspaces = [{ id: "sample", title: "合成", path: "/plugins/sample", pages: [{ id: "history" }],
    widgets: [{ id: "entry", page: "history", title: "合成记录", load({ signal }) {
      if (previous) return { items: [{ title: "重试成功" }] };
      previous = signal;
      return new Promise(() => {});
    } }] }];
  const server = createWebServer({ workbench: {}, pluginWorkspaces });
  const [handle] = server.listeners("request");
  const req = { method: "GET", url: "/api/home/widget?widget=sample%2Fentry", complete: true,
    headers: { host: "127.0.0.1:8787" },
    socket: { localAddress: "127.0.0.1", localPort: 8787, remoteAddress: "127.0.0.1" } };
  const res = { setHeader() {}, writeHead(code) { this.code = code; }, end(body) { this.body = body; } };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = handle(req, res);
  assert.equal(previous.aborted, false);
  t.mock.timers.tick(8000);
  await pending;
  assert.equal(previous.aborted, true);
  assert.equal(res.code, 503);
  await handle(req, res);
  assert.equal(res.code, 200);
  assert.match(res.body, /重试成功/);
});

test("reading-only access and unsigned remote requests never invoke a provider or expose owner settings", async t => {
  const { serve } = await fixture(t);
  const origin = "https://workbench.example";
  const remoteWorkspace = openRemoteWorkspace({ file: ":memory:", account: { owner: "owner", bot: "bot" },
    origin, signInKey: Buffer.alloc(32, 4) });
  t.after(remoteWorkspace.close);
  let loads = 0;
  const loading = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const pluginWorkspaces = [{ id: "sample", title: "合成", path: "/plugins/sample", pages: [{ id: "history" }],
    widgets: [{ id: "entry", page: "history", title: "合成记录", async load() {
      if (++loads === 2) { loading.resolve(); await complete.promise; }
      return { items: [] };
    } }] }];
  const local = await serve();
  const guest = await serve({ readingOnly: true, pluginWorkspaces });
  const remote = await serve({ readingOnly: true, remoteWorkspace, pluginWorkspaces });
  await save(local, layout, 0);
  const widget = "/api/home/widget?widget=sample%2Fentry";
  for (const path of ["/api/home", widget]) {
    assert.equal((await fetch(guest + path)).status, 404);
    assert.equal((await fetch(remote + path)).status, 401);
  }
  assert.equal((await save(remote, layout, 1, { Origin: origin })).status, 401);
  assert.equal(loads, 0);
  const session = await fetch(remote + "/session/login", { method: "POST", redirect: "manual",
    headers: { Origin: origin }, body: new URLSearchParams({ code: remoteWorkspace.issueSignIn().code }) });
  const headers = { Cookie: session.headers.get("set-cookie").split(";")[0], Origin: origin };
  assert.deepEqual((await (await fetch(remote + "/api/home", { headers })).json()).layout, layout);
  assert.equal((await fetch(remote + widget, { headers })).status, 200);
  assert.equal(loads, 1);
  assert.equal((await save(remote, layout, 1, { ...headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await save(remote, layout, 1, headers)).status, 200);
  const pending = fetch(remote + widget, { headers });
  await loading.promise;
  await fetch(remote + "/session/logout", { method: "POST", headers, redirect: "manual" });
  complete.resolve();
  assert.equal((await pending).status, 403);
  assert.equal((await fetch(remote + widget, { headers })).status, 401);
  assert.equal(loads, 2);
});
