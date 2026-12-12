import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readConfiguredPlugins } from "./local-plugins.mjs";
import { currentNotificationScope, pluginNotificationStatus } from "./wechat/notifications.mjs";
import { readPublishedPage } from "./plugin-reading.mjs";

const pageId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export async function loadPluginWorkspaces({ file, dataDirectory, scoreKnowledgeRelevance, startupTimeout = 15_000 }) {
  const plugins = await readConfiguredPlugins(file, (id, reason) => console.warn(id, reason));
  return Promise.all(plugins.map(async entry => {
    const path = entry.workspacePath;
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("页面启动超时。")), startupTimeout); });
    try {
      const { createWebWorkspace } = await Promise.race([import(entry.url), timeout]);
      if (createWebWorkspace === undefined) return { id: entry.id, title: entry.id, path, pages: [] };
      const workspace = await Promise.race([createWebWorkspace({ config: entry.config ?? {}, dataDirectory,
        scoreKnowledgeRelevance: entry.config?.useWiki === true ? scoreKnowledgeRelevance : undefined,
        readPublishedPage: id => readPublishedPage(dataDirectory, entry.id, id),
        get notificationScope() { return currentNotificationScope(dataDirectory, entry.id); },
        notificationStatus: id => pluginNotificationStatus(dataDirectory, entry.id, id) }), timeout]);
      if (typeof workspace?.title !== "string" || !workspace.title.trim() || !Array.isArray(workspace.pages)) {
        throw new Error("工作台需要标题与页面列表。");
      }
      const ids = new Set();
      for (const page of workspace.pages) {
        if (typeof page?.id !== "string" || !pageId.test(page.id) || ids.has(page.id) ||
            typeof page.title !== "string" || !page.title.trim() || typeof page.render !== "function" ||
            (page.submit !== undefined && typeof page.submit !== "function")) {
          throw new Error("工作台页面需要唯一的短路径、标题和渲染函数。");
        }
        if (page.remoteForm !== undefined && (typeof page.remoteForm !== "boolean" || (page.remoteForm && !page.submit))) {
          throw new Error("公网表单需要明确启用并提供提交函数。");
        }
        if (page.multipartForm !== undefined && (typeof page.multipartForm !== "boolean" || (page.multipartForm && !page.submit))) {
          throw new Error("文件表单需要明确启用并提供提交函数。");
        }
        if (page.liveRegions !== undefined && typeof page.liveRegions !== "boolean") {
          throw new Error("页面局部刷新需要明确启用。");
        }
        ids.add(page.id);
      }
      return { id: entry.id, title: workspace.title, path, pages: workspace.pages, widgets: workspace.widgets };
    } catch {
      console.error("无法加载插件页面", entry.id);
      return { id: entry.id, title: entry.id, path, pages: [], unavailable: true };
    } finally { clearTimeout(timer); }
  }));
}

export function pluginForms() {
  const key = randomBytes(32);
  const ttl = 2 * 60 * 60_000;
  const signature = (scope, path, expires) => createHmac("sha256", key)
    .update(JSON.stringify([scope, path, expires])).digest("hex");
  return {
    issue(scope, path) {
      const expires = Date.now() + ttl;
      return { path, token: `${expires}.${signature(scope, path, expires)}` };
    },
    verify(scope, path, token) {
      const match = /^(\d{13})\.([a-f0-9]{64})$/u.exec(token ?? "");
      if (!match || Number(match[1]) < Date.now()) return false;
      return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(signature(scope, path, Number(match[1])), "hex"));
    }
  };
}

export function pluginNavigation(workspaces, remote = false) {
  return workspaces.map(({ id, title, pages, unavailable }) => ({
    id, title, unavailable, pages: pages.map(({ id, title, remoteForm, submit, liveRegions }) => {
      const remoteEdit = remote && remoteForm === true && typeof submit === "function";
      return { id, title, ...(remoteEdit && { remoteForm: true }),
        ...((!remote || remoteEdit) && liveRegions === true && { liveRegions: true }) };
    }),
  }));
}
