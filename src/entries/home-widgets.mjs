const bounded = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const label = (s, max) => typeof s === "string" && s.length <= max && s.trim();
const error = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function describe(workspace, widget) {
  const { id, title, page, description = "", filterLabel = "", minWidth = 1, maxWidth = 4,
    minHeight = 1, maxHeight = 6, defaultWidth = Math.min(maxWidth, Math.max(2, minWidth)),
    defaultHeight = Math.min(maxHeight, Math.max(2, minHeight)) } = widget;
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/u.test(id) || !label(title, 60) ||
      !workspace.pages.some(p => p.id === page) || typeof widget.load !== "function" ||
      (description !== "" && !label(description, 160)) || (filterLabel !== "" && !label(filterLabel, 40)) ||
      !bounded(minWidth, 1, 4) || !bounded(maxWidth, minWidth, 4) || !bounded(defaultWidth, minWidth, maxWidth) ||
      !bounded(minHeight, 1, 6) || !bounded(maxHeight, minHeight, 6) || !bounded(defaultHeight, minHeight, maxHeight)) {
    throw new Error("请检查组件名称、页面、尺寸与读取函数。");
  }
  return { id: workspace.id + "/" + id, plugin: workspace.title, title, description, filterLabel,
    href: workspace.path + "/" + page, minWidth, maxWidth, minHeight, maxHeight, defaultWidth, defaultHeight };
}

// Links are constructed by the host, using only a page from this plugin and encoded query fields.
function listItem(workspace, fallback, item) {
  const { title, detail = "", page = fallback, query = {}, anchor = "" } = item;
  if (!label(title, 160) || typeof detail !== "string" || detail.length > 600 ||
      typeof anchor !== "string" || !/^[a-zA-Z0-9_-]{0,64}$/u.test(anchor) ||
      !workspace.pages.some(p => p.id === page) || !query || Object.getPrototypeOf(query) !== Object.prototype ||
      !Object.values(query).every(value => typeof value === "string")) throw new Error();
  const search = new URLSearchParams(query).toString();
  if (search.length > 2048) throw new Error();
  const href = workspace.path + "/" + page + (search ? "?" + search : "") + (anchor ? "#" + anchor : "");
  return { title, detail, href };
}

async function loadItems({ workspace, widget }, { filter, limit }) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error()); }, 8_000);
  });
  try {
    const result = await Promise.race([widget.load({ filter, limit, signal: controller.signal }), timeout]);
    if (!Array.isArray(result?.items)) throw new Error();
    return { items: result.items.slice(0, limit).map(item => listItem(workspace, widget.page, item)) };
  } catch {
    throw error(503, "组件暂时不可用，请稍后重试。");
  } finally { clearTimeout(timer); }
}

export function pluginHomeWidgets(workspaces) {
  const providers = new Map();
  for (const workspace of workspaces) {
    if (workspace.unavailable || !Array.isArray(workspace.widgets) ||
        !/^[a-zA-Z0-9_-]{1,100}$/u.test(workspace.id)) continue;
    for (const widget of workspace.widgets) {
      try {
        const info = describe(workspace, widget);
        if (providers.has(info.id)) throw new Error();
        providers.set(info.id, { info, workspace, widget });
      } catch { console.warn("无法加载首页组件声明", workspace.id); }
    }
  }
  return {
    widgets: Array.from(providers.values(), p => p.info),
    load(params) {
      const provider = providers.get(params.get("widget"));
      if (!provider) throw error(404, "此组件未启用。");
      const limit = Number(params.get("limit") ?? 5);
      const filter = params.get("filter") ?? "";
      if (!bounded(limit, 1, 20) || filter.length > 160) throw error(400, "请检查组件筛选条件和条数。");
      return loadItems(provider, { filter, limit });
    },
  };
}
