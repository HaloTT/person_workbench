import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePage } from "./markdown.mjs";

function replace(path, markdown) {
  if (markdown === null) return rmSync(path, { force: true });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, markdown, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function current(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

const validId = /^\d{13}-[a-f\d-]{36}$/;
const brief = text => String(text).replace(/[\r\n\[\]<>]/g, " ").slice(0, 160);
const conflict = () => Object.assign(new Error("页面版本已变化，请 read 现有内容后带最新 base_revision 合并保存。"), { statusCode: 409 });

// SQLite serializes writers across the web, CLI, and WeChat processes. The before images
// survive a process crash between two file replacements. A later manual edit always wins.
export function createWikiJournal({ directory, dataDirectory, names, read, pageName, revision, atomic = fn => fn() }) {
  const historyDirectory = join(dataDirectory, "wiki-state", "history");
  const pending = join(dataDirectory, "wiki-state", "pending.json");
  const catalog = join(directory, "_catalog");
  const path = name => join(directory, pageName(name) + ".md");
  function recordPath(id) {
    if (!validId.test(id)) throw new Error("无效的更新记录。");
    return join(historyDirectory, id + ".json");
  }
  const ids = () => existsSync(historyDirectory) ? readdirSync(historyDirectory)
    .filter(file => file.endsWith(".json") && validId.test(file.slice(0, -5))).map(file => file.slice(0, -5)).sort().reverse() : [];

  function recover() {
    const interrupted = current(pending);
    if (!interrupted) return;
    const { id, changes } = JSON.parse(interrupted);
    if (!existsSync(recordPath(id))) {
      for (const { name, before, after } of changes) {
        const file = path(name);
        const actual = current(file);
        if (actual === before) continue;
        if (actual !== after) throw new Error("中断后页面已被手动修改，请先核对 " + name);
        replace(file, before);
      }
    }
    rmSync(pending);
  }
  if (existsSync(pending)) atomic(recover);

  function rebuild() {
    const pages = [];
    for (const name of names()) {
      try { pages.push(read(name)); } catch { /* Bad pages remain available in the health report. */ }
    }
    mkdirSync(catalog, { recursive: true });
    const index = pages.map(page => "- [" + brief(page.name) + "](../" + encodeURIComponent(page.name).replaceAll(")", "%29").replaceAll("(", "%28") +
      ".md) " + brief(page.summary || page.points[0]?.text || page.questions[0]?.question || ""));
    replace(join(catalog, "index.md"), ["# 知识目录", "", ...index, ""].join("\n"));
    const count = pages.reduce((n, p) => n + p.points.length, 0);
    replace(join(catalog, "overview.md"), ["# 知识概览", "", pages.length + " 个页面，" + count + " 个知识点。",
      "", "[浏览知识目录](index.md) · [查看更新记录](log.md)", "", ...index.slice(0, 8), ""].join("\n"));
    const logs = [];
    for (const id of ids().reverse()) {
      try {
        const { created_at, action, name } = JSON.parse(current(recordPath(id)));
        logs.push("- " + brief(created_at) + " · " + brief(action) + " · " + brief(name));
      } catch { /* An invalid history file must not break other pages. */ }
    }
    replace(join(catalog, "log.md"), ["# 更新记录", "", ...logs, ""].join("\n"));
  }

  function commit(entries, action) {
    return atomic(() => {
      recover();
      const seen = new Set();
      const changes = [];
      for (const { name, base, markdown } of entries) {
        const key = name.toLowerCase();
        if (seen.has(key)) throw new Error("同一批更新中存在重复的页名。");
        seen.add(key);
        const file = path(name);
        if (existsSync(file + ".lock")) throw new Error("页面写入锁已占用，请稍后重试。");
        const before = current(file);
        if (before === markdown) continue;
        if (before !== null && parsePage(before).name !== name) throw new Error("标题与文件名不一致，请检查大小写。");
        if ((base ?? null) !== (before === null ? null : revision(before))) throw conflict();
        if (markdown !== null && parsePage(markdown).name !== name) throw new Error("历史页名称无效。");
        changes.push({ name, before, after: markdown });
      }
      if (!changes.length) return false;
      const id = Date.now() + "-" + randomUUID();
      const record = JSON.stringify({ id, name: changes.map(c => c.name).join("、"), action, created_at: new Date().toISOString(), changes });
      mkdirSync(historyDirectory, { recursive: true });
      mkdirSync(directory, { recursive: true });
      replace(pending, record);
      try {
        for (const { name, before, after } of changes) {
          if (current(path(name)) !== before) throw conflict();
          replace(path(name), after);
        }
        renameSync(pending, recordPath(id));
      } catch (error) {
        recover();
        throw error;
      }
      try { rebuild(); } catch (error) { console.warn("Wiki 索引待重建", error.code); }
      return id;
    });
  }

  function history(limit = 100) {
    const result = [];
    for (const id of ids().slice(0, limit)) {
      try {
        const { name, action, created_at, changes } = JSON.parse(current(recordPath(id)));
        const preview = key => changes.map(c => c[key] ?? "").join("\n").slice(0, 6000);
        result.push({ id, name, action, created_at, before: preview("before"), after: preview("after"),
          created: changes.filter(change => change.before === null).length, pages: changes.map(change => change.name),
          canUndo: changes.every(c => current(path(c.name)) === c.after) });
      } catch { /* Invalid imports cannot be restored. */ }
    }
    return result;
  }
  function undo(id, validate) {
    const record = current(recordPath(id));
    if (!record) throw new Error("找不到这次更新。");
    const { changes } = JSON.parse(record);
    return commit(changes.map(({ name, before, after }) => {
      if (current(path(name)) !== after) throw conflict();
      if (before !== null) validate?.(before);
      return { name: pageName(name), base: after === null ? null : revision(after), markdown: before };
    }), "撤回更新");
  }
  return { commit, history, undo, rebuild };
}
