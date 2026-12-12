import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pluginIdentity, readConfiguredPlugins } from "../entries/local-plugins.mjs";

const filename = "agent-plugins.sqlite";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure = text => ({ ok: false, text });
const unavailable = () => failure("插件工具当前不可用，请检查插件配置和微信收件器。");
const uncertain = () => failure("未收到插件回执，请先核对操作结果，避免重复提交。");
const leaseMs = 5000;

function connect(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=500; PRAGMA secure_delete=ON");
  return db;
}

function definition({ id, plugin, title, description, inputSchema, effect }, identity) {
  const tool = { id, plugin, title: publicText(title), description: publicText(description), inputSchema, effect };
  return { ...tool, version: digest([identity, tool]) };
}

function publicText(value) {
  return value.replace(/(?:https?:\/\/|file:\/\/|[A-Z]:[\\/]|\/(?:Users|home|mnt|private|tmp)\/)[^\s<>]+/giu, "〔地址〕")
    .replace(/\bBearer\s+\S+|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{10,}/giu, "〔凭据〕");
}

function receipt(result, write) {
  if (!write && typeof result === "string") result = { ok: true, text: result };
  if (typeof result?.ok !== "boolean" || typeof result.text !== "string" || !result.text.trim()) {
    if (write) return uncertain();
    if (result?.images?.length || result?.files?.length) return failure("此工具返回附件，请从原插件入口查看。");
    return failure("插件没有返回可用的查询结果。");
  }
  const reply = { ok: result.ok, text: publicText(result.text.trim()).slice(0, 2800) };
  if (result.data && typeof result.data === "object") {
    const data = JSON.stringify(result.data, (key, value) => {
      if (/password|secret|credential|token|authorization|cookie|api[_-]?key|path|bytes/iu.test(key)) return;
      return typeof value === "string" ? publicText(value) : value;
    });
    if (data?.length <= 4000) reply.data = JSON.parse(data);
  }
  return reply;
}

// Only the receiver owns the live handlers. The web process must not call a plugin's start()
// again. This database lives under the receiver's private directory, outside the message queues.
export function startAgentPluginHost({ directory, tools, signal }) {
  const catalog = [];
  for (const tool of tools.values()) {
    if (!tool.identity || tool.plugin.length > 100 || /[\/\p{Cc}]/u.test(tool.plugin)) continue;
    catalog.push({ ...definition(tool, tool.identity), identity: tool.identity });
  }
  if (!catalog.length || signal?.aborted) return;
  const host = randomUUID();
  const db = connect(join(directory, filename));
  db.exec("CREATE TABLE IF NOT EXISTS agent_host(slot INTEGER PRIMARY KEY, host TEXT, tools TEXT, expires INTEGER);" +
    "CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, host TEXT, fingerprint TEXT, tool TEXT, version TEXT," +
    " args TEXT, expires INTEGER, result TEXT, finished INTEGER, is_write INTEGER);" +
    "CREATE INDEX IF NOT EXISTS waiting ON calls(host) WHERE result IS NULL;");
  const finish = db.prepare("UPDATE calls SET args=NULL,result=?,finished=? WHERE id=? AND result IS NULL");
  // A previous host may have committed a write before it crashed. Never execute its request again.
  db.prepare("UPDATE calls SET args=NULL,result=?,finished=? WHERE result IS NULL")
    .run(JSON.stringify(uncertain()), Date.now());
  db.prepare("INSERT OR REPLACE INTO agent_host VALUES(1,?,?,?)").run(host, JSON.stringify(catalog), Date.now() + 30_000);
  const renew = db.prepare("UPDATE agent_host SET expires=? WHERE host=?");
  const next = db.prepare("SELECT * FROM calls WHERE host=? AND result IS NULL ORDER BY rowid LIMIT 1");
  const valid = db.prepare("SELECT expires FROM calls WHERE id=?");
  let active;
  let heartbeat = Date.now();
  let cleanup = heartbeat;

  function prune(time) {
    // Keep the idempotency key, not the private receipt or parameters.
    db.prepare("DELETE FROM calls WHERE is_write=0 AND finished<?").run(time - 600_000);
    db.prepare("UPDATE calls SET host=NULL,tool=NULL,version=NULL,expires=NULL,result='',finished=NULL WHERE finished<?")
      .run(time - 600_000);
    cleanup = time;
  }
  prune(heartbeat);

  async function processCall(row, cancel) {
    const tool = tools.get(row.tool);
    const write = tool?.effect === "write";
    try {
      if (!tool || tool.lifecycle.aborted || signal?.aborted || row.expires <= Date.now() ||
          definition(tool, tool.identity).version !== row.version) return unavailable();
      const args = tool.parseArgs(JSON.parse(row.args));
      if (!args) return failure("参数校验未通过，插件未执行。");
      const stop = AbortSignal.any([cancel.signal, tool.lifecycle, ...(signal ? [signal] : [])]);
      stop.throwIfAborted();
      return receipt(await tool.handle({ id: row.id, args, signal: stop }), write);
    } catch {
      return write ? uncertain() : failure("插件暂时未能完成查询。");
    }
  }

  function tick() {
    try {
      const time = Date.now();
      if (time - heartbeat >= 10_000) {
        renew.run(time + 30_000, host);
        heartbeat = time;
      }
      if (time - cleanup >= 60_000) prune(time);
      if (active) {
        if (active.result) {
          finish.run(JSON.stringify(active.result), time, active.id);
          active = null;
        } else if (valid.get(active.id)?.expires <= time) {
          active.cancel.abort();
          active.result = uncertain();
        }
        return;
      }
      const row = next.get(host);
      if (!row) return;
      const job = { id: row.id, cancel: new AbortController() };
      active = job;
      job.done = processCall(row, job.cancel).then(result => { job.result = result; });
    } catch {
      // A busy exchange must not stop incoming messages. Retain the in-flight result for the next tick.
    }
  }
  const timer = setInterval(tick, 120);
  timer.unref();
  return async () => {
    clearInterval(timer);
    try {
      db.prepare("DELETE FROM agent_host WHERE host=?").run(host);
      if (active) {
        active.cancel.abort();
        await Promise.race([active.done, sleep(1000, undefined, { ref: false })]);
        finish.run(JSON.stringify(active.result ?? uncertain()), Date.now(), active.id);
      }
      db.prepare("UPDATE calls SET args=NULL,result=?,finished=? WHERE host=? AND result IS NULL")
        .run(JSON.stringify(unavailable()), Date.now(), host);
    } finally { db.close(); }
  };
}

export async function openAgentPlugins({ dataDirectory, pluginsFile }) {
  // The receiver reports invalid entries individually. Keep the other plugins available here too.
  const entries = await readConfiguredPlugins(pluginsFile, () => {});
  const configured = new Map(entries.map(entry => [entry.id, pluginIdentity(entry)]));
  const path = join(dataDirectory, "wechat", filename);
  const lifetime = new AbortController();
  const pending = new Set();
  let db;

  function current() {
    if (lifetime.signal.aborted || !configured.size || !existsSync(path)) return;
    try {
      db ??= connect(path);
      const row = db.prepare("SELECT host,tools FROM agent_host WHERE slot=1 AND expires>?").get(Date.now());
      if (!row) return;
      return { host: row.host, tools: JSON.parse(row.tools)
        .filter(tool => configured.get(tool.plugin) === tool.identity)
        .map(({ identity, ...tool }) => tool) };
    } catch { return; }
  }

  async function invoke({ id, tool, args, signal }) {
    const stop = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    stop.throwIfAborted();
    const service = current();
    const name = typeof tool === "string" ? tool : tool?.id;
    const spec = service?.tools.find(item => item.id === name);
    if (!spec || (typeof tool === "string" ? spec.effect !== "read" :
      spec.version !== tool.version || spec.plugin !== tool.plugin || spec.effect !== tool.effect)) return unavailable();
    if (typeof id !== "string" || !id.trim() || id.length > 200 || !args || typeof args !== "object" ||
        Array.isArray(args) || JSON.stringify(args).length > 2000) return failure("插件调用编号或参数无效。");

    const key = digest(["web-agent", id]);
    const fingerprint = digest([spec.id, spec.version, args]);
    const start = Date.now();
    let renewal = start;
    const submitted = db.prepare("INSERT OR IGNORE INTO calls(id,host,fingerprint,tool,version,args,expires,is_write) VALUES(?,?,?,?,?,?,?,?)")
      .run(key, service.host, fingerprint, spec.id, spec.version, JSON.stringify(args), start + leaseMs, Number(spec.effect === "write"));
    const read = db.prepare("SELECT fingerprint,host,result FROM calls WHERE id=?");
    try {
      for (;;) {
        stop.throwIfAborted();
        const row = read.get(key);
        if (row.fingerprint !== fingerprint) return failure("此调用编号已用于其他参数，未重复操作。");
        if (row.result === "") return failure("回执已过期，未重复执行。");
        if (row.result !== null) return JSON.parse(row.result);
        const time = Date.now();
        if (row.host !== service.host || time - start >= 90_000) return spec.effect === "write" ? uncertain() : unavailable();
        if (time - renewal > 1000) {
          if (current()?.host !== service.host) return spec.effect === "write" ? uncertain() : unavailable();
          if (submitted.changes) db.prepare("UPDATE calls SET expires=? WHERE id=?").run(time + leaseMs, key);
          renewal = time;
        }
        await sleep(100, undefined, { signal: stop });
      }
    } catch {
      stop.throwIfAborted();
      return spec.effect === "write" ? uncertain() : unavailable();
    } finally {
      if (submitted.changes) db.prepare("UPDATE calls SET expires=0 WHERE id=? AND result IS NULL").run(key);
    }
  }

  function execute(input) {
    const task = invoke(input).catch(() => {
      input?.signal?.throwIfAborted();
      lifetime.signal.throwIfAborted();
      return input?.tool?.effect === "write" ? uncertain() : unavailable();
    });
    pending.add(task);
    return task.finally(() => pending.delete(task));
  }

  async function close() {
    lifetime.abort();
    await Promise.allSettled(pending);
    db?.close();
  }
  return { list: () => current()?.tools ?? [], execute, close };
}
