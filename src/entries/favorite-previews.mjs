import { randomUUID } from "node:crypto";
import { douyinCliPath, readOfficialFavorites } from "../submissions/douyin-open-favorites.mjs";
import { readDouyinFavoriteFolder } from "../submissions/douyin-favorite-folder.mjs";

// A preview has no durable effect. Only selected IDs are copied to the discovery queue.
export function createFavoritePreviews(discovery, {
  readPage = readOfficialFavorites, readFolder = readDouyinFavoriteFolder, lifetime = 15 * 60_000
} = {}) {
  const previews = new Map();
  let opening;

  function discard(session) {
    clearTimeout(session.timer);
    previews.delete(session.id);
    session.selection?.resolve(false);
  }

  function find(id) {
    const session = previews.get(id);
    if (!session) throw new Error("预览已失效，请重新预览收藏。");
    if (session.loading) throw new Error("正在读取收藏，请稍候。");
    return session;
  }

  function append(session, page) {
    if (!previews.has(session.id)) throw new Error("预览已失效，请重新预览收藏。");
    const stalled = session.next && page.next && BigInt(page.next) >= BigInt(session.next);
    session.next = stalled ? null : page.next;
    const items = [];
    for (const { id, title, url } of page.items) {
      if (session.items.has(id)) continue;
      const item = { id, title: title.trim().slice(0, 160), url };
      session.items.set(id, item);
      items.push(item);
    }
    return { preview: session.id, title: session.title, items, more: Boolean(session.next), skipped: page.skipped,
      warning: stalled ? "分页时间没有前进，已停止翻页。" : page.unknownMore ? "无法确认是否还有更早的收藏。" : "" };
  }

  async function load(session) {
    session.loading = true;
    try {
      return append(session, await readPage({ executable: douyinCliPath(), count: 20, maxTime: session.next }));
    } finally { session.loading = false; }
  }

  async function preview({ folder = "" } = {}) {
    if (typeof folder !== "string" || folder.length > 100) throw new Error("请填写 100 字以内的收藏夹名称。");
    if ([...previews.values()].filter(value => !value.submitted).length >= 12) {
      throw new Error("预览较多，请先关闭已有预览或稍后再试。");
    }
    const name = folder.trim();
    if (name && opening) throw new Error("已有一个抖音窗口正在等待确认，请先完成或取消它。");
    const session = { id: randomUUID(), title: name || "最近收藏", items: new Map() };
    previews.set(session.id, session);
    session.timer = setTimeout(() => discard(session), lifetime).unref();
    try {
      if (!name) return await load(session);
      const ready = Promise.withResolvers();
      session.selection = Promise.withResolvers();
      opening = session;
      session.folder = Promise.resolve().then(() => readFolder(name, {
        async waitForSelection() {
          ready.resolve();
          if (!await session.selection.promise) throw new Error("已取消这次预览。");
        }
      })).finally(() => { opening = null; });
      // Return once the local window is ready. The owner confirms from the workbench.
      await Promise.race([ready.promise, session.folder]);
      return { preview: session.id, title: session.title, waiting: true, items: [] };
    } catch (error) {
      discard(session);
      throw error;
    }
  }

  async function confirm(id) {
    const session = find(id);
    if (!session.selection) throw new Error("请先打开对应的收藏夹。");
    session.loading = true;
    session.selection.resolve(true);
    try {
      const page = await session.folder;
      if (page.title !== session.title) throw new Error("实际收藏夹与指定名称不符。");
      delete session.selection;
      delete session.folder;
      return append(session, page);
    } catch (error) {
      discard(session);
      throw error;
    } finally { session.loading = false; }
  }

  function submit(id, ids) {
    const session = find(id);
    if (session.submitted) {
      if (session.submitted.ids !== JSON.stringify(ids)) throw new Error("已投递这个批次，请重新预览。");
      return discovery.get(session.submitted.id);
    }
    if (session.selection || !Array.isArray(ids) || !ids.length || ids.length > 100 ||
        new Set(ids).size !== ids.length || ids.some(key => !session.items.has(key))) {
      throw new Error("请从当前预览勾选 1 至 100 条不同的作品。");
    }
    const task = discovery.submitBatch(id, session.title, ids.map(key => session.items.get(key)));
    session.submitted = { id: task.id, ids: JSON.stringify(ids) };
    session.items.clear();
    return task;
  }

  return { preview, confirm, submit,
    more(id) {
      const session = find(id);
      if (!session.next || session.submitted) throw new Error("没有可继续读取的收藏。");
      return load(session);
    },
    cancel(id) { discard(find(id)); return { cancelled: true }; },
    close() { for (const session of previews.values()) discard(session); }
  };
}
