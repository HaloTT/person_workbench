import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { loadPluginWorkspaces } from "../src/entries/plugin-workspaces.mjs";
import { notificationScope } from "../src/entries/wechat/notifications.mjs";

test("pending notifications stay with their original plugin and account across sign-ins", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-scope-"));
  const file = join(dataDirectory, "plugins.json");
  const account = { bot: "synthetic-bot", owner: "synthetic-owner", token: "synthetic-token" };
  const bind = async update => writeFile(join(dataDirectory, "wechat", "account.json"),
    JSON.stringify({ ...account, ...update }));
  const plugins = ["morning", "evening"].map(id => ({ id, module: "pending.mjs", config: { id } }));
  let stop;
  t.after(async () => {
    await stop?.();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  await mkdir(join(dataDirectory, "wechat"));
  await writeFile(file, JSON.stringify({ plugins }));
  await writeFile(join(dataDirectory, "pending.mjs"), `
    const pending = new Map();
    export function start({ config, notificationScope }) {
      pending.set(config.id, notificationScope);
    }
    export function createWebWorkspace(context) {
      return { title: "合成通知", pages: [{ id: "status", title: "投递状态", render() {
        const saved = pending.get(context.config.id);
        return saved && saved === context.notificationScope ? "同一绑定" : "暂停";
      }}] };
    }
  `);
  stop = await startConfiguredPlugins({ file, notificationScopeFor: id => notificationScope(id, account) });
  const workspaces = await loadPluginWorkspaces({ file, dataDirectory });
  const view = () => workspaces.map(space => space.pages[0].render());
  assert.deepEqual(view(), ["暂停", "暂停"]);
  assert.notEqual(notificationScope("morning", account), notificationScope("evening", account));
  assert.equal(notificationScope("morning", {}), undefined);
  await bind({ token: "new-token" });
  assert.deepEqual(view(), ["同一绑定", "同一绑定"]);
  await bind({ owner: "another-owner" });
  assert.deepEqual(view(), ["暂停", "暂停"]);
  await bind({ bot: "another-bot" });
  assert.deepEqual(view(), ["暂停", "暂停"]);
  await bind({ owner: "" });
  assert.deepEqual(view(), ["暂停", "暂停"]);
});
