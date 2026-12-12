import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAgentContext } from "../src/agent/context.mjs";
import { createOperations, prepareOperation } from "../src/agent/operations.mjs";
import { openAgentPlugins } from "../src/agent/plugins.mjs";
import { startConfiguredPlugins } from "../src/entries/local-plugins.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

const synthetic = [
  'import { appendFile } from "node:fs/promises";',
  'import { setTimeout as sleep } from "node:timers/promises";',
  'const log = new URL("./events.txt", import.meta.url);',
  'const inputSchema = { type: "object", properties: { target: { type: "string" } }, required: ["target"], additionalProperties: false };',
  'export async function start({ registerWechatAgentTool, config }) {',
  '  await appendFile(log, "start\\n");',
  '  registerWechatAgentTool({ name: "quote", description: "查询合成报价。仅用于测试。", inputSchema,',
  '    async handle({ args, signal }) {',
  '      if (args.target === "throw") throw new Error(config.secret);',
  '      if (args.target === "slow") {',
  '        await appendFile(log, "waiting\\n");',
  '        try { await sleep(5000, null, { signal }); } finally { await appendFile(log, "stopped\\n"); }',
  '      }',
  '      return { ok: true, text: args.target + " 42 /home/private/secret", data: { price: 42, token: config.secret } };',
  '    } });',
  '  registerWechatAgentTool({ name: "portfolio", title: "添加自选", description: "将合成项目加入自选。", inputSchema, effect: "write",',
  '    async handle({id, args}) {',
  '      await appendFile(log, "write:" + id + "\\n");',
  '      return { ok: true, text: "已加入 " + args.target };',
  '    } });',
  '}'
].join("\n");

async function fixture(t, example = false) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "agent-plugins-"));
  const directory = join(dataDirectory, "wechat");
  const pluginsFile = join(dataDirectory, "plugins.json");
  const db = new DatabaseSync(":memory:");
  const clients = [];
  let stop, stopHost;
  const notices = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await stopHost?.();
    await stop?.();
    db.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  await mkdir(directory);
  await writeFile(join(dataDirectory, "synthetic.mjs"), synthetic);
  const module = example ? fileURLToPath(new URL("../examples/local-notice-plugin.mjs", import.meta.url)) : "./synthetic.mjs";
  const configure = secret => writeFile(pluginsFile, JSON.stringify({ plugins: [{ id: "test", module, config: { secret } }] }));
  await configure("private-config");
  const connect = async () => {
    const client = await openAgentPlugins({ dataDirectory, pluginsFile });
    clients.push(client);
    return client;
  };
  const client = await connect();
  assert.deepEqual(client.list(), []);
  async function start() {
    const receiver = createReceiver({ db, account: { bot: "test", owner: "owner" }, workbench: {}, dataDirectory });
    stop = await startConfiguredPlugins({ file: pluginsFile, registerWechatAgentTool: receiver.registerWechatAgentTool,
      notify: (_, message) => notices.push(message) });
    stopHost = receiver.startAgentPlugins(directory);
  }
  async function shutdown() {
    await stopHost();
    stopHost = undefined;
    await stop();
    stop = undefined;
  }
  await start();
  return { client, connect, configure, start, shutdown, notices, dataDirectory, pluginsFile,
    events: () => readFile(join(dataDirectory, "events.txt"), "utf8"),
    queued: () => db.prepare("SELECT COUNT(*) AS count FROM outbox").get().count };
}

test("the web process uses the receiver's existing plugin instance without starting notifications or sending a message", async t => {
  const { client, notices, queued, dataDirectory, pluginsFile } = await fixture(t, true);
  const [tool] = client.list();
  assert.equal(tool.id, "test/example");
  assert.equal(tool.effect, "read");
  assert.equal(tool.title, "合成示例状态与图片");
  const entry = new URL("../src/agent/plugins.mjs", import.meta.url).href;
  const code = [
    'const {openAgentPlugins} = await import(process.argv[1]);',
    'const service = await openAgentPlugins({dataDirectory:process.argv[2], pluginsFile:process.argv[3]});',
    'console.log(JSON.stringify(await service.execute({id:"status", tool:service.list()[0], args:{view:"status"}})));',
    'await service.close();'
  ].join("\n");
  const child = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, entry, dataDirectory, pluginsFile],
    { windowsHide: true, timeout: 15_000 });
  assert.deepEqual(JSON.parse(child.stdout), { ok: true, text: "合成示例已启用。" });
  const attachment = await client.execute({ id: "chart", tool, args: { view: "image" } });
  assert.equal(attachment.ok, false);
  assert.match(attachment.text, /附件/);
  assert.equal(notices.length, 1);
  assert.equal(queued(), 0);
});

test("reads expose only declared metadata, checked arguments and bounded public results", async t => {
  const { client, events } = await fixture(t);
  const tools = client.list();
  assert.equal(tools[0].title, "查询合成报价");
  assert.match(tools[0].version, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(tools), /private-config|identity|synthetic.mjs/);
  const read = (id, args) => client.execute({ id, args, tool: "test/quote" });
  const result = await read("one", { target: "合成科技" });
  assert.deepEqual(result.data, { price: 42 });
  assert.match(result.text, /合成科技 42/);
  assert.doesNotMatch(result.text, /private/);
  assert.equal((await read("two", { unknown: 1 })).ok, false);
  const failure = await read("three", { target: "throw" });
  assert.equal(failure.ok, false);
  assert.doesNotMatch(failure.text, /private-config/);
  assert.equal(await events(), "start\n");
});

test("a write needs the matching tool definition and the same request cannot execute twice, even after restart", async t => {
  const { client, events, start, shutdown, dataDirectory, queued } = await fixture(t);
  const tool = client.list().find(tool => tool.effect === "write");
  const request = { id: "stable", args: { target: "合成科技" }, tool };
  for (const changed of [tool.id, { ...tool, effect: "read" }, { ...tool, version: "old" }, { ...tool, plugin: "other" }]) {
    assert.equal((await client.execute({ ...request, tool: changed })).ok, false);
  }
  assert.equal((await client.execute({ ...request, id: "bad", args: {} })).ok, false);
  assert.equal(await events(), "start\n");
  const [result, duplicate] = await Promise.all([client.execute(request), client.execute(request)]);
  assert.deepEqual(result, { ok: true, text: "已加入 合成科技" });
  assert.deepEqual(duplicate, result);
  assert.equal((await client.execute({ ...request, args: { target: "其他" } })).ok, false);
  assert.match(await events(), /^start\nwrite:[a-f0-9]{64}\n$/);
  await shutdown();
  assert.deepEqual(client.list(), []);
  await start();
  assert.deepEqual(await client.execute(request), result);
  assert.match(await events(), /^start\nwrite:[a-f0-9]{64}\nstart\n$/);
  assert.equal(queued(), 0);
  const db = new DatabaseSync(join(dataDirectory, "wechat", "agent-plugins.sqlite"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM calls WHERE args IS NOT NULL").get().n, 0); }
  finally { db.close(); }
});

test("same-named tools from different configurations cannot use an old approval", async t => {
  const { client, configure, connect, shutdown, start, events } = await fixture(t);
  const tool = client.list().find(item => item.effect === "write");
  await configure("other-profile");
  const other = await connect();
  assert.deepEqual(other.list(), []);
  await shutdown();
  await start();
  assert.deepEqual(client.list(), []);
  assert.notEqual(other.list().find(item => item.id === tool.id).version, tool.version);
  assert.equal((await other.execute({ id: "different", tool, args: { target: "合成科技" } })).ok, false);
  assert.equal(await events(), "start\nstart\n");
});

test("a cancelled query aborts the handler and a cancelled queued write is never picked up", async t => {
  const { client, events } = await fixture(t);
  const [read, write] = client.list();
  const controller = new AbortController();
  const pending = client.execute({ id: "slow", tool: read, args: { target: "slow" }, signal: controller.signal });
  for (let i = 0; i < 50 && !(await events()).includes("waiting"); i++) await sleep(50);
  assert.match(await events(), /waiting/);
  const cancel = new AbortController();
  const queued = client.execute({ id: "queued", tool: write, args: { target: "合成科技" }, signal: cancel.signal });
  cancel.abort();
  await assert.rejects(queued, error => error === cancel.signal.reason);
  controller.abort();
  await assert.rejects(pending, error => error === controller.signal.reason);
  assert.equal((await client.execute({ id: "next", tool: read, args: { target: "合成科技" } })).ok, true);
  assert.equal(await events(), "start\nwaiting\nstopped\n");
});

test("only the explicitly authorized plugin reaches the Agent and its write waits for a valid confirmation", async t => {
  const { client, events } = await fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE chats(id TEXT PRIMARY KEY, archived INTEGER); INSERT INTO chats VALUES('c',0);" +
    "CREATE TABLE turns(id TEXT PRIMARY KEY, chat TEXT, state TEXT);" +
    "INSERT INTO turns VALUES('first','c','done'),('second','c','done'),('third','c','done');");
  const context = createAgentContext({ db, plugins: client });
  assert.deepEqual(context.authorized.list(), []);
  const [plugin] = context.catalog();
  assert.equal(plugin.enabled, false);
  assert.throws(() => context.grant({ plugin: plugin.plugin, enabled: true, version: "old" }), /刷新/);
  context.grant({ ...plugin, enabled: true });
  const tool = context.authorized.list().find(item => item.effect === "write");
  const operations = createOperations({ db, plugins: context.authorized });
  const { proposal } = await prepareOperation({ tool, args: { target: "合成科技" } });
  const decide = (turn, action) => operations.decide({ id: "c", turn, action, operation: operations.cards("c").get(turn).id });
  for (const id of ["first", "second", "third"]) operations.save(id, proposal);
  assert.equal(await events(), "start\n");
  decide("first", "cancel");
  context.grant({ ...plugin, enabled: false });
  decide("second", "confirm");
  await operations.close();
  assert.equal(operations.cards("c").get("first").state, "cancelled");
  assert.equal(operations.cards("c").get("second").state, "failed");
  assert.equal(await events(), "start\n");
  context.grant({ ...plugin, enabled: true });
  decide("third", "confirm");
  decide("third", "confirm");
  await operations.close();
  assert.equal(operations.cards("c").get("third").state, "done");
  assert.match(await events(), /^start\nwrite:[a-f0-9]{64}\n$/);
});

test("expired receipts lose their private data, while a write cannot be re-executed with its earlier id", async t => {
  const { client, start, shutdown, events, dataDirectory } = await fixture(t);
  const [read, tool] = client.list();
  const args = { target: "合成科技" };
  const request = { id: "durable", tool, args };
  assert.equal((await client.execute({ id: "reading", tool: read, args })).ok, true);
  assert.equal((await client.execute(request)).ok, true);
  await shutdown();
  const db = new DatabaseSync(join(dataDirectory, "wechat", "agent-plugins.sqlite"));
  try {
    db.exec("UPDATE calls SET finished=0");
    await start();
    assert.equal(db.prepare("SELECT count(*) AS n FROM calls").get().n, 1);
    assert.equal(db.prepare("SELECT result FROM calls").get().result, "");
  } finally { db.close(); }
  assert.match((await client.execute(request)).text, /已过期/);
  assert.match(await events(), /^start\nwrite:[a-f0-9]{64}\nstart\n$/);
});
