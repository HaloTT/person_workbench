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

export async function readConfiguredPlugins(file, onInvalid) {
  if (!file) return [];
  let plugins;
  try {
    ({ plugins } = await readConfig(file) ?? {});
    if (!Array.isArray(plugins)) throw new Error("插件配置需要 plugins 数组。");
  } catch (error) {
    if (!onInvalid) throw error;
    onInvalid("插件配置", error.message);
    return [];
  }
  const ids = new Map();
  for (const entry of plugins) ids.set(entry?.id, (ids.get(entry?.id) ?? 0) + 1);
  return plugins.flatMap((entry, index) => {
    const id = typeof entry?.id === "string" && entry.id.trim() && entry.id.isWellFormed() ? entry.id : null;
    let reason;
    if (!isObject(entry) || !id ||
        typeof entry.module !== "string" || !entry.module.trim() ||
        (entry.config !== undefined && !isObject(entry.config))) {
      reason = "每个插件需要 id 和本机 module 路径，config 可为一个对象。";
    } else if (ids.get(id) > 1) reason = "插件配置中的 id 需要唯一。";
    if (reason) {
      if (!onInvalid) throw new Error(reason);
      onInvalid(id ?? "插件配置 #" + (index + 1), reason);
      return [];
    }
    return [{ ...entry,
      url: pathToFileURL(resolve(dirname(file), entry.module)).href,
      workspacePath: "/plugins/" + encodeURIComponent(entry.id),
    }];
  });
}

export function pluginIdentity({ id, url, config = {} }) {
  return createHash("sha256").update(JSON.stringify([id, url, config])).digest("hex");
}

export async function startConfiguredPlugins({ file, signal, notify, readArchivedNote, listArchivedNotes, scoreKnowledgeRelevance, publishReadingPage,
  registerWechatCommand, registerWechatAgentTool, notificationScopeFor, onStatus = () => {}, startupTimeout = 15_000 }) {
  function failed(id, reason) {
    onStatus(id, "failed", reason);
    console.warn("本机插件启动失败", id, reason);
  }
  const plugins = await readConfiguredPlugins(file, failed);
  if (!plugins.length) return;

  const { Context } = await import("cordis");
  const controller = new AbortController();
  const shutdown = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const running = [];
  let disposing;
  function stop() {
    controller.abort();
    disposing ??= Promise.all(running.map(runtime => runtime.fiber.dispose()));
    return disposing;
  }

  try {
    await Promise.all(plugins.map(async entry => {
      const identity = pluginIdentity(entry);
      const runtime = new Context();
      const instance = new AbortController();
      const lifecycle = AbortSignal.any([shutdown, instance.signal]);
      onStatus(entry.id, "starting");
      let reason = "模块加载失败，请检查模块路径和依赖。";
      const fiber = runtime.plugin(async function startLocalPlugin() {
        try {
          const { start } = await import(entry.url);
          if (typeof start !== "function") { reason = "入口需要导出 start。"; return; }
          lifecycle.throwIfAborted();
          reason = "启动函数执行失败，请检查插件配置和服务。";
          const cleanup = await start({
            config: entry.config ?? {},
            workspacePath: entry.workspacePath,
            signal: lifecycle,
            notificationScope: notificationScopeFor?.(entry.id),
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
          if (cleanup != null && typeof cleanup !== "function") { reason = "start 需要返回清理函数。"; return; }
          reason = null;
          return cleanup;
        } catch {
          // Never expose arbitrary plugin exceptions, which can contain credentials.
        }
      });
      let timer;
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve("timeout"), startupTimeout); });
      const abort = Promise.withResolvers();
      const cancelled = () => abort.resolve("cancelled");
      shutdown.addEventListener("abort", cancelled, { once: true });
      try {
        const result = shutdown.aborted ? "cancelled" : await Promise.race([fiber.await(), timeout, abort.promise]);
        if (result === "timeout") reason = "插件启动超时，请检查依赖服务。";
        if (reason || shutdown.aborted) {
          instance.abort();
          // A plugin may ignore cancellation. Let its eventual cleanup run independently.
          void runtime.fiber.dispose().catch(() => {});
          if (!shutdown.aborted) failed(entry.id, reason);
          return;
        }
        running.push(runtime);
        onStatus(entry.id, "running");
      } finally {
        clearTimeout(timer);
        shutdown.removeEventListener("abort", cancelled);
      }
    }));
    shutdown.throwIfAborted();
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
