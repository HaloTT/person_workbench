import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readConfiguredPlugins } from "./local-plugins.mjs";

const pageId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export async function loadPluginWorkspaces({ file, dataDirectory }) {
  const plugins = await readConfiguredPlugins(file);
  return Promise.all(plugins.map(async entry => {
    const path = "/plugins/" + encodeURIComponent(entry.id);
    try {
      const { createWebWorkspace } = await import(entry.url);
      if (createWebWorkspace === undefined) return { id: entry.id, title: entry.id, path, pages: [] };
      const workspace = await createWebWorkspace({ config: entry.config ?? {}, dataDirectory });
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
        ids.add(page.id);
      }
      return { id: entry.id, title: workspace.title, path, pages: workspace.pages };
    } catch (error) {
      console.error("无法加载插件页面", entry.id, error.message);
      return { id: entry.id, title: entry.id, path, pages: [], unavailable: true };
    }
  }));
}

export function pluginForms() {
  const key = randomBytes(32);
  const ttl = 2 * 60 * 60_000;
  const signature = (host, path, expires) => createHmac("sha256", key)
    .update(JSON.stringify([host, path, expires])).digest("hex");
  return {
    issue(host, path) {
      const expires = Date.now() + ttl;
      return { path, token: `${expires}.${signature(host, path, expires)}` };
    },
    verify(host, path, token) {
      const match = /^(\d{13})\.([a-f0-9]{64})$/u.exec(token ?? "");
      if (!match || Number(match[1]) < Date.now()) return false;
      return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(signature(host, path, Number(match[1])), "hex"));
    }
  };
}

export function pluginNavigation(workspaces) {
  return workspaces.map(({ id, title, pages, unavailable }) => ({
    id, title, unavailable, pages: pages.map(({ id, title }) => ({ id, title })),
  }));
}
