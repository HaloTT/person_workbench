import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

function capabilitiesPath(dataDirectory) {
  if (!dataDirectory) throw Object.assign(new Error("工作台数据目录不可用。"), { statusCode: 503 });
  return join(dataDirectory, "wechat-capabilities.json");
}

function valid(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 && typeof value.webSearch === "boolean";
}

export async function loadWechatCapabilities(dataDirectory) {
  const path = capabilitiesPath(dataDirectory);
  const source = await readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (source === null) return { webSearch: true };

  let settings;
  try { settings = JSON.parse(source); } catch { /* Report the same error as an invalid settings object. */ }
  if (!valid(settings)) throw Object.assign(new Error("微信助手的能力设置无法读取。"), { statusCode: 503 });
  return settings;
}

export async function saveWechatCapabilities(dataDirectory, settings) {
  if (!valid(settings)) throw Object.assign(new Error("请提供有效的联网搜索开关。"), { statusCode: 400 });
  const path = capabilitiesPath(dataDirectory);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dataDirectory, { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(settings) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return settings;
}
