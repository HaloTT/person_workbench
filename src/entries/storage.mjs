import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createBackup, verifyBackup, restoreBackup } from "../storage/backup.mjs";
import { confirmCleanup, previewCleanup, storageUsage } from "../storage/inventory.mjs";
import { directory, files, requireStorage, taskIdPattern } from "../storage/paths.mjs";

const busy = new Set();

export function requireStorageOwner(req, remoteWorkspace) {
  // The caller has already checked Host, proxy headers, session and write origin.
  const peer = req.socket.remoteAddress?.replace(/^::ffff:/iu, "");
  requireStorage(remoteWorkspace ? remoteWorkspace.hasSession(req) : peer === "::1" || peer?.startsWith("127."),
    "请在本机工作台或登录本人的远程工作台后管理存储。", 403);
}

function listBackups(root) {
  return files(root).filter(name => taskIdPattern.test(name) && directory(join(root, name))).flatMap(id => {
    const manifest = lstatSync(join(root, id, "manifest.json"), { throwIfNoEntry: false });
    return manifest?.isFile() ? [{ id, createdAt: manifest.mtimeMs }] : [];
  }).sort((a, b) => b.createdAt - a.createdAt);
}

export async function storageRequest({ pathname, method, dataDirectory, workbench, input, uploads }) {
  requireStorage(dataDirectory, "未配置工作台数据目录。", 404);
  const backups = join(dataDirectory, "storage-backups");
  if (method === "GET" && pathname === "/api/storage") {
    return { ...storageUsage(dataDirectory), backups: listBackups(backups) };
  }
  requireStorage(method === "POST" && input && typeof input === "object", "请检查存储操作。");
  if (pathname === "/api/storage/preview") return previewCleanup(dataDirectory, input);
  requireStorage(!busy.has(dataDirectory), "另一项存储操作正在执行，请稍后再试。", 409);
  busy.add(dataDirectory);
  try {
    if (pathname === "/api/storage/cleanup") {
      requireStorage(!uploads.active, "有录播正在上传，请稍后重新预览。", 409);
      return confirmCleanup(dataDirectory, input, workbench);
    }
    if (pathname === "/api/storage/backup") {
      requireStorage(Array.isArray(input.selected), "请选择要备份的成片。");
      const id = randomUUID();
      const summary = await createBackup({ dataDirectory, destination: join(backups, id), selected: input.selected,
        pluginsFile: process.env.WORKBENCH_PLUGINS_FILE });
      return { ...summary, id, directory: "storage-backups/" + id };
    }
    requireStorage(typeof input.id === "string" && taskIdPattern.test(input.id), "请选择一份备份。");
    const source = join(backups, input.id);
    if (pathname === "/api/storage/verify") return verifyBackup(source);
    if (pathname === "/api/storage/restore") {
      requireStorage(input.confirmation === "恢复到空目录", "请先确认恢复到空目录。", 409);
      const folder = "storage-restores/" + randomUUID();
      const summary = await restoreBackup({ source, destination: join(dataDirectory, folder) });
      return { ...summary, directory: folder };
    }
    requireStorage(false, "找不到此存储操作。", 404);
  } finally { busy.delete(dataDirectory); }
}
