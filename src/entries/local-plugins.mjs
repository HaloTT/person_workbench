import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { restrictedCodexEnvironment, runCodex } from "../video-notes/codex-summary.mjs";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readConfig(file) {
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("无法读取插件配置，请核对 WORKBENCH_PLUGINS_FILE 和 JSON 格式。");
  }
}

export async function readConfiguredPlugins(file) {
  if (!file) return [];
  const { plugins } = await readConfig(file) ?? {};
  if (!Array.isArray(plugins)) throw new Error("插件配置需要 plugins 数组。");
  const ids = new Set();
  for (const entry of plugins) {
    if (!isObject(entry) || typeof entry.id !== "string" || !entry.id.trim() ||
        typeof entry.module !== "string" || !entry.module.trim() ||
        (entry.config !== undefined && !isObject(entry.config))) {
      throw new Error("每个插件需要 id 和本机 module 路径，config 可为一个对象。");
    }
    if (ids.has(entry.id)) throw new Error("插件配置中的 id 需要唯一。");
    ids.add(entry.id);
  }
  return plugins.map(entry => ({ ...entry,
    url: pathToFileURL(resolve(dirname(file), entry.module)).href,
    workspacePath: "/plugins/" + encodeURIComponent(entry.id),
  }));
}

export function pluginIdentity({ id, url, config = {} }) {
  return createHash("sha256").update(JSON.stringify([id, url, config])).digest("hex");
}

export async function startConfiguredPlugins({ file, signal, notify, readArchivedNote, listArchivedNotes, scoreKnowledgeRelevance,
  publishReadingPage, registerWechatCommand, registerWechatAgentTool }) {
  const plugins = await readConfiguredPlugins(file);
  if (!plugins.length) return;

  const { Context } = await import("cordis");
  const runtime = new Context();
  const controller = new AbortController();
  const lifecycle = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let disposing;
  function stop() {
    controller.abort();
    disposing ??= runtime.fiber.dispose();
    return disposing;
  }

  try {
    for (const entry of plugins) {
      lifecycle.throwIfAborted();
      const identity = pluginIdentity(entry);
      const fiber = runtime.plugin(async function startLocalPlugin() {
        try {
          const { start } = await import(entry.url);
          if (typeof start !== "function") throw new Error("入口需要导出 start。");
          lifecycle.throwIfAborted();
          const cleanup = await start({
            config: entry.config ?? {},
            workspacePath: entry.workspacePath,
            signal: lifecycle,
            registerWechatCommand: registerWechatCommand && (command => {
              lifecycle.throwIfAborted();
              registerWechatCommand(entry.id, command, lifecycle);
            }),
            registerWechatAgentTool: registerWechatAgentTool && (tool => {
              lifecycle.throwIfAborted();
              registerWechatAgentTool(entry.id, tool, lifecycle, identity);
            }),
            async notify(notice) {
              lifecycle.throwIfAborted();
              return notify(entry.id, notice);
            },
            async readArchivedNote(taskId) {
              lifecycle.throwIfAborted();
              return readArchivedNote(taskId);
            },
            listArchivedNotes: listArchivedNotes && (async query => {
              lifecycle.throwIfAborted();
              return listArchivedNotes(query);
            }),
            scoreKnowledgeRelevance: entry.config?.useWiki === true && scoreKnowledgeRelevance ? async texts => {
              lifecycle.throwIfAborted();
              return scoreKnowledgeRelevance(texts);
            } : undefined,
            publishReadingPage: publishReadingPage && (async page => {
              lifecycle.throwIfAborted();
              return publishReadingPage(entry.id, page);
            }),
            async generateStructured({ prompt, schema, signal: taskSignal }) {
              lifecycle.throwIfAborted();
              if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32_000 || !isObject(schema)) {
                throw new Error("插件分析需要有效的提示和 JSON Schema。");
              }
              const runSignal = taskSignal ? AbortSignal.any([lifecycle, taskSignal]) : lifecycle;
              return runCodex(prompt, schema, runSignal,
                { disableExtraTools: true, environment: restrictedCodexEnvironment() });
            },
          });
          if (cleanup != null && typeof cleanup !== "function") throw new Error("start 需要返回清理函数。");
          return cleanup;
        } catch {
          if (lifecycle.aborted) return;
          throw new Error(`本机插件 ${JSON.stringify(entry.id)} 启动失败，请检查模块和配置。`);
        }
      });
      await fiber.await();
      lifecycle.throwIfAborted();
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
