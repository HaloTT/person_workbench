import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

test("configured plugin menus and child pages are local, with no configuration exposed", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workspace-menu-"));
  const file = join(dataDirectory, "plugins.json");
  const example = join(dataDirectory, "example.mjs");
  t.after(async () => {
    await Promise.all([unlink(file), unlink(example)]);
    await rmdir(dataDirectory);
  });
  await writeFile(example, `
    export function start() { throw new Error("The browser must not start a notification worker."); }
    export function createWebWorkspace({ config }) {
      return { title: "测试插件", pages: [
        { id: "home", title: "子工作台首页", render: () => "<h1>首页</h1>" },
        { id: "history", title: "记录", render: ({ searchParams }) => searchParams.get("date") + config.label },
      ] };
    }
  `, "utf8");
  await writeFile(file, JSON.stringify({ plugins: [{ id: "example", module: "./example.mjs",
    config: { label: "合成数据", credential: "synthetic-secret" } }] }), "utf8");
  const pluginWorkspaces = await loadPluginWorkspaces({ file, dataDirectory });
  const server = createWebServer({ workbench: {}, dataDirectory, pluginWorkspaces });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  assert.match(await (await fetch(base)).text(), /工作台首页/u);
  const menu = await (await fetch(base + "/api/workbench/plugins")).json();
  assert.deepEqual(menu, { plugins: [{ id: "example", title: "测试插件",
    pages: [{ id: "home", title: "子工作台首页" }, { id: "history", title: "记录" }] }] });
  assert.match(await (await fetch(base + "/plugins/example/history")).text(), /plugin-frame/u);
  const body = await fetch(base + "/api/plugins/example/pages/history?date=2026-12-02");
  assert.equal(await body.text(), "2026-12-02合成数据");
  assert.match(body.headers.get("content-security-policy"), /frame-ancestors 'self'/u);
  assert.equal((await fetch(base + "/plugins/example/unknown")).status, 404);
  assert.equal((await fetch(base + "/api/workbench/plugins", { headers: { "X-Forwarded-For": "127.0.0.1" } })).status, 403);
});
