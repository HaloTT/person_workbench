import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openTopicBrief } from "../../plugins/topic-brief/brief.mjs";
import { openAgentChat } from "../agent/chat.mjs";
import { readConfiguredPlugins } from "../entries/local-plugins.mjs";
import { createBackup, restoreBackup } from "./backup.mjs";
import { directory, fileInfo, files, requireStorage } from "./paths.mjs";

const optional = ["agent.sqlite", "topic-brief.sqlite"];
const index = "migration.json";
const bad = "迁移包不完整或校验失败，请从原电脑重新复制整个目录。";
const occupied = "目标已有工作台数据，未覆盖。请在首次启动前恢复，或用 WORKBENCH_DATA_DIR 指定全新目录。";
const scaffold = new Set(["runtime-tools", "pnpm-store", "tools", "setup.json", "local.env", "plugins.json"]);

function outside(parent, child) {
  const diff = relative(parent, child);
  return isAbsolute(diff) || diff === ".." || diff.startsWith(".." + sep);
}

async function hash(path) {
  requireStorage(fileInfo(path)?.size, bad);
  const digest = createHash("sha256");
  for await (const part of createReadStream(path)) digest.update(part);
  return digest.digest("hex");
}

async function financeTransfer(base) {
  // Never load plugin code from the transferred files.
  const path = join(base, "plugins/finance/src/transfer.mjs");
  requireStorage(fileInfo(path), "迁移金融资料需要新版私有插件。请先更新 plugins/finance，再重新执行迁移。");
  return import(pathToFileURL(path).href);
}

// Use the destination's schema and copy only personal history. Do not resume jobs,
// plugin grants, drafts, notification queues or pending approvals on a new computer.
async function copyHistory(source, target, name) {
  const path = join(source, name);
  requireStorage(fileInfo(path)?.size, bad);
  for (const suffix of ["-wal", "-shm", "-journal"]) fileInfo(path + suffix);
  const agent = name === "agent.sqlite";
  const tables = agent
    ? ["chats", "agent_attachments", "turns", "agent_memory", "agent_saved_answers"]
    : ["subscription", "editions", "articles", "preferences", "reports", "source_failures", "article_ratings", "bookmarks"];
  const output = join(target, name);
  if (agent) await openAgentChat({ dataDirectory: target }).close();
  else openTopicBrief({ stateFile: output }).close();
  const db = new DatabaseSync(output);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
    db.prepare("ATTACH DATABASE ? AS old").run(path);
    db.exec("BEGIN");
    for (const table of tables) {
      const columns = db.prepare("PRAGMA main.table_info(" + table + ")").all().map(c => c.name).join(",");
      const condition = table === "agent_attachments" ? " WHERE sent=1" : "";
      db.exec("INSERT INTO main." + table + " (" + columns + ") SELECT " + columns +
        " FROM old." + table + condition + " ORDER BY rowid");
    }
    if (agent) db.exec("UPDATE turns SET state='failed',error='换机前本轮回答已中断。' WHERE state='running'; UPDATE agent_memory SET shared=0");
    db.exec("COMMIT");
    requireStorage(db.prepare("PRAGMA main.integrity_check").get().integrity_check === "ok" &&
      !db.prepare("PRAGMA main.foreign_key_check").get(), bad);
  } finally { db.close(); }
}

async function contents(root) {
  const names = files(root).filter(name => name !== index);
  requireStorage(names.includes("workbench") && names.every(name => ["workbench", "finance", ...optional].includes(name)), bad);
  const parts = {};
  for (const name of names) {
    const path = optional.includes(name) ? join(root, name) : join(root, name, "manifest.json");
    parts[name] = await hash(path);
  }
  return { version: 1, parts };
}

export async function exportMigration({ base, dataDirectory, pluginsFile }, destination, { videos = true, finance = true } = {}) {
  destination = resolve(destination);
  requireStorage(outside(dataDirectory, destination) && outside(destination, dataDirectory),
    "请在工作台数据目录之外选择新目录。");
  requireStorage(outside(base, destination) || !existsSync(join(base, ".git")), "请将含私人数据的迁移包保存到仓库外。");
  directory(dirname(destination), true);
  requireStorage(!directory(destination), "导出目标已存在，请指定新目录。");
  const stage = await mkdtemp(join(dirname(destination), ".workbench-export-"));
  try {
    const plugins = await readConfiguredPlugins(pluginsFile && fileInfo(pluginsFile) ? pluginsFile : undefined);
    const result = await createBackup({ dataDirectory, destination: join(stage, "workbench"),
      pluginsFile: pluginsFile && existsSync(pluginsFile) ? pluginsFile : undefined, allVideos: videos });
    for (const name of optional) {
      if (fileInfo(join(dataDirectory, name))) await copyHistory(dataDirectory, stage, name);
    }
    const entry = plugins.find(item => ["finance", "finance-morning-brief"].includes(item.id) ||
      item.url.endsWith("/finance/src/morning-brief.mjs"));
    if (finance && (directory(join(dataDirectory, "finance")) || entry)) {
      const { exportFinance } = await financeTransfer(base);
      const saved = await exportFinance({ dataDirectory, config: entry?.config, destination: join(stage, "finance") });
      result.finance = saved.files;
      if (!saved.files) await rm(join(stage, "finance"), { recursive: true });
    }
    const manifest = await contents(stage);
    await writeFile(join(stage, index), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
    requireStorage(!directory(destination), "导出目标已存在，请指定新目录。");
    await rename(stage, destination);
    return { ...result, parts: Object.keys(manifest.parts) };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function importMigration({ base, dataDirectory }, source, { finance = true } = {}) {
  source = resolve(source);
  requireStorage(directory(source) && outside(source, dataDirectory) && outside(dataDirectory, source),
    "请指定独立的迁移包目录。");
  const portable = fileInfo(join(source, index));
  if (portable) {
    requireStorage(portable.size < 4096 && JSON.stringify(JSON.parse(await readFile(join(source, index), "utf8"))) ===
      JSON.stringify(await contents(source)), bad);
  }
  const includesFinance = portable && directory(join(source, "finance"));
  requireStorage(!includesFinance || finance, "此包包含金融资料，请启用金融插件后再恢复。");
  const transfer = includesFinance && await financeTransfer(base);
  directory(dataDirectory, true);
  requireStorage(files(dataDirectory).every(name => scaffold.has(name)), occupied);
  const stage = await mkdtemp(join(dataDirectory, ".restore-"));
  const published = [];
  try {
    const result = await restoreBackup({ source: portable ? join(source, "workbench") : source, destination: stage });
    if (portable) {
      for (const name of optional) {
        if (fileInfo(join(source, name))) await copyHistory(source, stage, name);
      }
      if (transfer) result.finance = (await transfer.importFinance({ source: join(source, "finance"), dataDirectory: stage })).files;
    }
    // Publish only after all parts verified. The main database is the last item.
    requireStorage(files(dataDirectory).every(name => scaffold.has(name) || name === basename(stage)), occupied);
    for (const name of files(stage).filter(item => item !== "workbench.sqlite").concat("workbench.sqlite")) {
      requireStorage(!existsSync(join(dataDirectory, name)), occupied);
      await rename(join(stage, name), join(dataDirectory, name));
      published.push(name);
    }
    return result;
  } catch (error) {
    for (const name of published.reverse()) await rename(join(dataDirectory, name), join(stage, name));
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
