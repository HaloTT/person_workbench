import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtempDisposable, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openTopicBrief } from "../plugins/topic-brief/brief.mjs";
import { openAgentChat } from "../src/agent/chat.mjs";
import { readConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { addSettings, configurePlugins, environment, serviceEnvironment } from "../src/setup/environment.mjs";
import { prepareFinance, retryInstallation } from "../src/setup/install.mjs";
import { InstallInterrupted } from "../src/setup/download.mjs";
import { createBackup } from "../src/storage/backup.mjs";
import { exportMigration, importMigration } from "../src/storage/migration.mjs";
import { openStore } from "../src/submissions/store.mjs";

async function fixture(t) {
  const tmp = await mkdtempDisposable(join(tmpdir(), "workbench setup-"));
  t.after(() => tmp.remove());
  const context = environment(join(tmp.path, "原电脑"), {});
  const target = environment(join(tmp.path, "新电脑"), {});
  const destination = join(tmp.path, "迁移 包");
  await mkdir(context.dataDirectory, { recursive: true });
  return { context, destination, target };
}

test("初始化保留本机配置和已有插件，重复执行不复制插件，子进程使用同一目录", async t => {
  const { context } = await fixture(t);
  await writeFile(context.file, '# 合成配置\nWORKBENCH_FFMPEG="自定义路径"\n');
  await writeFile(context.pluginsFile, JSON.stringify({ extra: 2, plugins: [{ id: "demo", module: "example.mjs" }] }));
  const current = environment(context.base, {});
  for (let i = 0; i < 2; i++) {
    await addSettings(environment(context.base, {}), { WORKBENCH_FFMPEG: "新路径", WORKBENCH_VAD_MODEL: "有 空格/model.onnx" });
    await configurePlugins(current, true);
  }
  const config = JSON.parse(await readFile(context.pluginsFile, "utf8"));
  assert.equal(config.extra, 2);
  assert.deepEqual(config.plugins.map(p => p.id), ["demo", "finance"]);
  assert.equal(config.plugins[1].module, "../plugins/finance/src/morning-brief.mjs");
  const env = serviceEnvironment(environment(context.base, {}));
  assert.equal(env.WORKBENCH_FFMPEG, "自定义路径");
  assert.equal(env.WORKBENCH_VAD_MODEL, "有 空格/model.onnx");
  assert.equal(env.WORKBENCH_PLUGINS_FILE, context.pluginsFile);
  assert.equal(env.WORKBENCH_DATA_DIR, context.dataDirectory);
  assert.equal((await readFile(context.file, "utf8")).match(/WORKBENCH_VAD_MODEL/g).length, 1);
  await writeFile(context.pluginsFile, "wrong");
  await assert.rejects(configurePlugins(current, true), /配置/);
  assert.equal(await readFile(context.pluginsFile, "utf8"), "wrong");
});

test("安装中断只自动重试一次，配置错误直接报告", async () => {
  const attempts = [];
  const result = await retryInstallation(async retry => {
    attempts.push(retry);
    if (!retry) throw new InstallInterrupted("中断");
    return "ok";
  }, () => {});
  assert.equal(result, "ok");
  assert.deepEqual(attempts, [false, true]);
  await assert.rejects(retryInstallation(async () => { throw new Error("配置错误"); }, assert.fail), /配置错误/);
});

test("初始化不会覆盖已有金融目录，未安装金融插件也能配置主题晨报", async t => {
  const { context } = await fixture(t);
  await configurePlugins(context, false);
  assert.deepEqual((await readConfiguredPlugins(context.pluginsFile)).map(p => p.id), ["topic-brief"]);
  const path = join(context.base, "plugins/finance");
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "keep"), "保留");
  await assert.rejects(prepareFinance(context.base), /保留/);
  assert.equal(await readFile(join(path, "keep"), "utf8"), "保留");
});

test("迁移保留对话、偏好与晨报，排除设备登录、授权和未处理的操作，拒绝覆盖", async t => {
  const { context, destination, target } = await fixture(t);
  const { dataDirectory } = context;
  openStore(join(dataDirectory, "workbench.sqlite")).close();
  await configurePlugins(context, false);
  await writeFile(context.file, "PRIVATE_SETTING=example");
  await mkdir(join(dataDirectory, "wechat"));
  await writeFile(join(dataDirectory, "wechat/account.json"), "{}");
  const chat = openAgentChat({ dataDirectory, answer: async () => ({ text: "合成回答", sources: [] }) });
  const { id } = chat.action({ action: "send", text: "合成问题", turn: randomUUID() }).chat;
  await setImmediate();
  chat.action({ action: "memorySave", value: { text: "喜欢简短的答复" } });
  await chat.close();
  const db = new DatabaseSync(join(dataDirectory, "agent.sqlite"));
  db.exec("INSERT INTO agent_grants VALUES ('example','1'); UPDATE agent_memory SET shared=1");
  db.close();
  const brief = openTopicBrief({ stateFile: join(dataDirectory, "topic-brief.sqlite") });
  brief.configure({ topic: "视频", keywords: ["视频"], sources: [{ name: "合成周刊", url: "https://example.org/rss" }],
    time: "08:00", limit: 3 }, 0);
  brief.updatePreference({ id: "test", args: { action: "多看", keyword: "剪辑" } });
  brief.close();
  const result = await exportMigration(context, destination);
  assert.deepEqual(result.parts, ["agent.sqlite", "topic-brief.sqlite", "workbench"]);
  await assert.rejects(exportMigration(context, destination), /已存在/);
  await importMigration(target, destination);
  for (const name of ["local.env", "plugins.json", "wechat"]) assert.ok(!existsSync(join(target.dataDirectory, name)));
  const restored = openAgentChat({ dataDirectory: target.dataDirectory });
  try {
    const { chat, memories, plugins } = restored.snapshot(id);
    assert.equal(chat.turns[0].answer, "合成回答");
    assert.equal(memories[0].shared, 0);
    assert.deepEqual(plugins, []);
  } finally { await restored.close(); }
  const saved = openTopicBrief({ stateFile: join(target.dataDirectory, "topic-brief.sqlite") });
  try { assert.match(saved.readPreferences(), /多看 剪辑/); } finally { saved.close(); }
  await assert.rejects(importMigration(target, destination), /未覆盖/);
  await appendFile(join(destination, "agent.sqlite"), "bad");
  await assert.rejects(importMigration(context, destination), /校验失败/);
});

test("支持网页备份，导入校验失败不会启用半份数据库", async t => {
  const { context, destination, target } = await fixture(t);
  openStore(join(context.dataDirectory, "workbench.sqlite")).close();
  await createBackup({ dataDirectory: context.dataDirectory, destination });
  await importMigration(target, destination);
  assert.ok(existsSync(join(target.dataDirectory, "workbench.sqlite")));
  const other = join(target.base, "其他目录");
  await appendFile(join(destination, "workbench.sqlite"), "bad-copy");
  await assert.rejects(importMigration({ ...target, dataDirectory: other }, destination), /校验失败/);
  assert.deepEqual(await readdir(other), []);
});

test("发现本地金融存档但缺少新版插件时不静默丢失数据", async t => {
  const { context, destination } = await fixture(t);
  openStore(join(context.dataDirectory, "workbench.sqlite")).close();
  await mkdir(join(context.dataDirectory, "finance"));
  await assert.rejects(exportMigration(context, destination), /新版私有插件/);
  assert.ok(!existsSync(destination));
  const result = await exportMigration(context, destination, { finance: false });
  assert.deepEqual(result.parts, ["workbench"]);
});
