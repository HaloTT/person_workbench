import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const wechatCapabilityLabels = Object.freeze({
  conversation: "日常对话与文字处理",
  conversationHistory: "近期对话记忆",
  pluginTools: "插件工具",
  wikiAutoSave: "自动保存有出处的问答到 Wiki",
  videoSubmission: "微信视频投递",
  videoLookup: "视频笔记与结果查询",
  goalLookup: "工作台目标查询",
  assistantStatus: "助手任务进度",
  development: "开发任务",
  webSearch: "联网搜索"
});

export const defaultWechatCapabilities = Object.freeze(Object.fromEntries(
  Object.keys(wechatCapabilityLabels).map(capability => [capability, capability !== "wikiAutoSave"])
));

const pendingWrites = new Map();

function capabilitiesPath(dataDirectory) {
  if (!dataDirectory) throw Object.assign(new Error("工作台数据目录不可用。"), { statusCode: 503 });
  return resolve(dataDirectory, "wechat-capabilities.json");
}

function valid(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([capability, enabled]) =>
      Object.hasOwn(defaultWechatCapabilities, capability) && typeof enabled === "boolean");
}

function readSettings(path) {
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    if (!valid(settings)) throw new Error("Invalid WeChat capabilities");
    return { ...defaultWechatCapabilities, ...settings };
  } catch (cause) {
    if (cause.code === "ENOENT") return { ...defaultWechatCapabilities };
    throw Object.assign(new Error("微信助手的能力设置无法读取。", { cause }), { statusCode: 503 });
  }
}

export function loadWechatCapabilities(dataDirectory) {
  return readSettings(capabilitiesPath(dataDirectory));
}

async function writeSettings(path, patch) {
  const settings = { ...readSettings(path), ...patch };
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(settings) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return settings;
}

export async function saveWechatCapabilities(dataDirectory, patch) {
  if (!valid(patch) || !Object.keys(patch).length) {
    throw Object.assign(new Error("请提供有效的微信助手能力开关。"), { statusCode: 400 });
  }
  const path = capabilitiesPath(dataDirectory);
  const previous = pendingWrites.get(path) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => writeSettings(path, patch));
  pendingWrites.set(path, current);
  try {
    return await current;
  } finally {
    if (pendingWrites.get(path) === current) pendingWrites.delete(path);
  }
}
