import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export function requireStorage(condition, message, statusCode = 400) {
  if (!condition) throw Object.assign(new Error(message), { statusCode });
}

// Never follow a junction below a managed directory or write through an aliased file.
export function directory(path, create = false) {
  path = resolve(path);
  const parent = dirname(path);
  if (parent !== path && !directory(parent, create)) return false;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && create) mkdirSync(path, { mode: 0o700 });
  else if (!info) return false;
  else requireStorage(info.isDirectory(), "存储路径必须是普通目录，不能使用链接。");
  return true;
}

export function fileInfo(path, { allowShared = false } = {}) {
  if (!directory(dirname(path))) return;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) requireStorage(info.isFile() && (allowShared || info.nlink === 1), "存储文件不能是链接或共享硬链接。");
  return info;
}

export function files(path) {
  return directory(path) ? readdirSync(path).sort() : [];
}

export function openDatabase(root, readOnly = true) {
  const path = join(root, "workbench.sqlite");
  requireStorage(fileInfo(path)?.size, "找不到工作台数据库。", 404);
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON");
  return db;
}
