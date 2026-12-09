import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";

test("a plugin worker and its rendered page receive the same encoded instance path", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workspace-path-"));
  const file = join(dataDirectory, "plugins.json");
  const module = join(dataDirectory, "example.mjs");
  t.after(async () => {
    await Promise.all([unlink(file), unlink(module)]);
    await rmdir(dataDirectory);
  });
  await writeFile(module, `
    export async function start({ workspacePath, notify }) {
      await notify({ id: "example-page", text: workspacePath + "/history" });
    }
    export function createWebWorkspace() {
      return { title: "示例", pages: [{ id: "history", title: "记录", render: ({ workspacePath }) => workspacePath }] };
    }`, "utf8");
  const ids = ["first-example", "示例 / 第二个"];
  await writeFile(file, JSON.stringify({ plugins: ids.map(id => ({ id, module })) }));
  const notices = new Map();
  const stop = await startConfiguredPlugins({ file, notify: (id, notice) => notices.set(id, notice.text) });
  t.after(stop);
  const server = createWebServer({ workbench: {}, dataDirectory,
    pluginWorkspaces: await loadPluginWorkspaces({ file, dataDirectory }) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const id of ids) {
    const path = "/plugins/" + encodeURIComponent(id);
    assert.equal(notices.get(id), path + "/history");
    assert.equal((await fetch(base + notices.get(id))).status, 200);
    const frame = await fetch(base + "/api" + path + "/pages/history");
    assert.equal(await frame.text(), path);
  }
});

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
        { id: "edit", title: "编辑", render: ({ searchParams, formAction }) =>
            (searchParams.get("saved") || "") + ":" + (formAction?.token || ""),
          submit({ form }) {
            if (form.has("_workbench_form")) throw new Error("Unexpected credential");
            return new URLSearchParams({ saved: form.get("body") });
          } },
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
  const homeShell = await (await fetch(base)).text();
  assert.match(homeShell, /工作台首页/u);
  assert.match(homeShell, /id="plugin-workspace"/u);
  const menu = await (await fetch(base + "/api/workbench/plugins")).json();
  assert.deepEqual(menu, { plugins: [{ id: "example", title: "测试插件",
    pages: [{ id: "home", title: "子工作台首页" }, { id: "history", title: "记录" }, { id: "edit", title: "编辑" }] }] });
  const pluginShell = await (await fetch(base + "/plugins/example/history")).text();
  assert.match(pluginShell, /<body class="plugin-shell">/u);
  assert.equal(pluginShell.replace('<body class="plugin-shell">', "<body>"), homeShell);
  const body = await fetch(base + "/api/plugins/example/pages/history?date=2026-12-02");
  assert.equal(await body.text(), "2026-12-02合成数据");
  assert.match(body.headers.get("content-security-policy"), /frame-ancestors 'self'/u);
  assert.equal((await fetch(base + "/plugins/example/unknown")).status, 404);
  assert.equal((await fetch(base + "/api/workbench/plugins", { headers: { "X-Forwarded-For": "127.0.0.1" } })).status, 403);
  const edit = base + "/api/plugins/example/pages/edit";
  const rendered = await fetch(edit);
  const token = (await rendered.text()).slice(1);
  assert.match(token, /^\d{13}\.[a-f0-9]{64}$/u);
  const submit = (formToken, origin = "null", fields = {}) => fetch(edit, { method: "POST", redirect: "manual",
    headers: { Origin: origin, "Sec-Fetch-Site": "cross-site" },
    body: new URLSearchParams({ _workbench_form: formToken, body: "合成表单", ...fields }) });
  assert.equal((await submit("invalid")).status, 403);
  assert.equal((await submit(token, "https://outside.example")).status, 403);
  const result = await submit(token);
  assert.equal(result.status, 303);
  assert.match(await (await fetch(new URL(result.headers.get("location"), base))).text(), /^合成表单:/u);
  const longFields = { review: "记".repeat(5000), plan: "想".repeat(5000) };
  assert.equal((await submit(token, "null", longFields)).status, 303);
  assert.equal((await submit(token, "null", { review: "x".repeat(128 * 1024) })).status, 413);
});

test("multipart is opt-in and applies the same token and origin checks", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workspace-file-"));
  const file = join(dataDirectory, "plugins.json");
  const module = fileURLToPath(new URL("../examples/local-file-form-plugin.mjs", import.meta.url));
  await writeFile(file, JSON.stringify({ plugins: [{ id: "example", module }] }));
  const pluginWorkspaces = await loadPluginWorkspaces({ file, dataDirectory });
  const withoutUpload = { ...pluginWorkspaces[0].pages[0], id: "no-file", multipartForm: false };
  pluginWorkspaces[0].pages.push(withoutUpload);
  const server = createWebServer({ workbench: {}, dataDirectory, pluginWorkspaces });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await unlink(file);
    await rmdir(dataDirectory);
  });
  const path = "http://127.0.0.1:" + server.address().port + "/api/plugins/example/pages/";
  const html = await (await fetch(path + "file-form")).text();
  const token = /name="_workbench_form" value="([^"]+)"/u.exec(html)[1];
  const submit = (id, token, origin = "null", bytes = 3) => {
    const body = new FormData();
    body.append("_workbench_form", token);
    body.append("sample", new Blob([new Uint8Array(bytes)]), "test.txt");
    return fetch(path + id, { method: "POST", headers: { Origin: origin }, body, redirect: "manual" });
  };
  assert.equal((await submit("no-file", token)).status, 415);
  assert.equal((await submit("file-form", "invalid")).status, 403);
  assert.equal((await submit("file-form", token, "https://outside.example")).status, 403);
  assert.equal((await submit("file-form", token, "null", 9 * 1024 * 1024)).status, 413);
  const result = await submit("file-form", token);
  assert.equal(result.status, 303);
  assert.match(await (await fetch(new URL(result.headers.get("location"), path))).text(), /收到 3 字节/u);
  assert.equal((await (await fetch(new URL("/api/workbench/plugins", path))).json()).plugins[0].pages[0].liveRegions, true);
  const live = await fetch(path + "file-form");
  assert.equal(live.headers.get("cache-control"), "private, no-store");
  assert.match(live.headers.get("content-security-policy"), /sandbox allow-same-origin allow-forms/u);
  assert.doesNotMatch(live.headers.get("content-security-policy"), /allow-scripts|script-src/u);
});
