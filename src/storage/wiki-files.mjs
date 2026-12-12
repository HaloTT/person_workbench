import { lstatSync } from "node:fs";
import { join } from "node:path";
import { fileInfo, files, requireStorage } from "./paths.mjs";

// The tree mirrors the Wiki transfer format. Never descend into sync or backup directories.
const allowed = [
  /^wiki\/(?:[^/]+\/)*[^/]+\.md$/u,
  /^wiki-state\/history\/[^/]+\.(?:md|json)$/u,
  /^wiki-sources\/ext-[a-f0-9]{64}\.json$/u,
];
const unsafe = /^(?:\.|(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$))|[<>:"\\|?*\x00-\x1f]|[. ]$/iu;

export function wikiFiles(root, strict = false) {
  const pending = "Wiki 更新尚未完成，请稍后重试。";
  const invalid = "Wiki 目录包含不支持的路径或文件链接。";
  requireStorage(!fileInfo(join(root, "wiki-state", "pending.json")), pending, 409);
  if (strict) requireStorage(files(join(root, "wiki-state")).every(file => file === "history"), invalid);
  const entries = [];
  const names = new Set();
  function visit(folder) {
    for (const name of files(join(root, folder))) {
      const path = folder + "/" + name;
      const info = lstatSync(join(root, path));
      requireStorage(!info.isSymbolicLink(), invalid);
      if (folder.startsWith("wiki") && name.endsWith(".md.lock")) requireStorage(false, pending, 409);
      const nested = info.isDirectory() && (folder === "wiki" || folder.startsWith("wiki/"));
      if (!nested && !allowed.some(pattern => pattern.test(path))) {
        requireStorage(!strict, invalid);
        continue;
      }
      const key = path.normalize("NFC").toLowerCase();
      requireStorage(path.length <= 500 && !unsafe.test(name) && !names.has(key), invalid);
      names.add(key);
      if (nested) visit(path);
      else {
        requireStorage(info.isFile() && info.nlink === 1, invalid);
        entries.push(path);
      }
    }
  }
  for (const folder of ["wiki", "wiki-state/history", "wiki-sources"]) visit(folder);
  return entries;
}
