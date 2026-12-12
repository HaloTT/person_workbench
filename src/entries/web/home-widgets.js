import { $, api, element as el, workspacePluginPages } from "./navigation.js";

const icons = {
  quick: "m3 11 18-8-8 18-2-8z M11 13 21 3",
  notes: "M5 3h11l3 3v15H5z M15 3v5h4 M8 12h8M8 16h5",
  knowledge: "M12 6C9 3 5 4 2 4v15c3 0 7-1 10 2 3-3 7-2 10-2V4c-3 0-7-1-10 2v15",
  stats: "M5 21V10h3v11zM11 21V3h3v18zM17 21V7h3v14z",
  chart: "M3 3v18h18M6 15l5-6 4 3 6-7",
  links: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  running: "M12 3a9 9 0 1 0 9 9M12 7v5l4 2 M17 3v5h5",
  activity: "M2 12h5l3-8 4 16 3-8h5",
  pending: "M4 5h16v16H4zM8 3v4M16 3v4M8 14l3 3 5-6",
  upload: "M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6",
  batches: "M6 4h12v17l-6-4-6 4z",
  settings: "M4 6h7m4 0h5M4 12h2m4 0h10M4 18h11m4 0h1M11 4v4h4V4zM6 10v4h4v-4zM15 16v4h4v-4z",
  resize: "M6 20 20 6M13 20l7-7",
  grip: "M9 6h.1M15 6h.1M9 12h.1M15 12h.1M9 18h.1M15 18h.1",
  plus: "M5 12h14M12 5v14", edit: "M4 20h4L21 7l-4-4L4 16zM13 7l4 4",
  plugin: "M3 10V4h7a3 3 0 1 1 5 0h5v6a3 3 0 1 0 0 5v5h-5a3 3 0 1 0-5 0H3v-5a3 3 0 1 0 0-5z",
  go: "m9 5 7 7-7 7", down: "m5 9 7 7 7-7",
  play: "M4 4h16v16H4zM10 8l6 4-6 4z", ask: "M3 5h18v13H10l-5 3v-3H3zM7 10h10M7 14h6",
  map: "m6 17 6-10 6 10M9 17h6M9 5a3 3 0 1 0 6 0 3 3 0 0 0-6 0M3 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0M15 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0",
};
export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[name] || icons.plugin);
  if (name === "grip") path.setAttribute("stroke-width", "3.5");
  svg.append(path);
  return svg;
}

export function button(label, action, className = "", symbol) {
  const control = el("button", "hc-btn " + className, label);
  control.type = "button";
  if (symbol) control.prepend(icon(symbol));
  control.addEventListener("click", action);
  return control;
}

export function catalogFor(plugins) {
  const definitions = [
    { id: "quick", title: "快速投递", description: "链接、录屏与视频搜索", minWidth: 2, minHeight: 2, defaultWidth: 3 },
    { id: "notes", title: "最近笔记", description: "按关键词筛选新笔记", href: "/#library", defaultHeight: 3,
      filterLabel: "标题、摘要或标签关键词", limit: 5 },
    { id: "knowledge", title: "知识库", description: "提问、主题和知识图谱", href: "/#wiki", defaultWidth: 1, minHeight: 2 },
    { id: "links", title: "快捷入口", description: "直达常用功能与插件", filterLabel: "筛选入口名称", limit: 8 },
    { id: "pending", title: "待处理", description: "等待确认和需要重试的任务", href: "/?tasks=pending#history" },
    { id: "running", title: "正在运行", description: "后台处理进度", href: "/?tasks=running#history" },
    { id: "activity", title: "今日活动", description: "今天的投递和微信动态", href: "/#history", limit: 6 },
    { id: "stats", title: "投递概览", description: "各处理状态的投递数量", href: "/#dashboard" },
    { id: "chart", title: "来源分布", description: "按视频来源查看占比", href: "/#dashboard" },
    ...plugins.map(widget => ({limit: 5, ...widget})),
  ];
  return new Map(definitions.map(def => [def.id, def]));
}

function link(text, url, className) {
  const a = el("a", className, text);
  if (typeof url === "string" && /^\/(?:[#?]|plugins\/|notes\/|transcripts\/)/.test(url)) a.href = url;
  return a;
}

function row(title, detail, url, symbol) {
  const item = url ? link("", url, "hc-row") : el("div", "hc-row");
  if (symbol) {
    const tile = el("span", "hc-symbol");
    tile.append(icon(symbol));
    item.append(tile);
  }
  const text = el("div", "hc-caption");
  text.append(el("strong", "", title));
  if (detail) text.append(el("small", "", detail));
  item.append(text);
  if (url) item.append(icon("go"));
  return item;
}

function launch(mode, text, onAccepted) {
  document.dispatchEvent(new CustomEvent("home:submit", { detail: { mode, text, onAccepted } }));
}

function quick(body, item, drafts) {
  const form = el("form", "hc-input");
  const text = el("textarea", "");
  text.placeholder = "粘贴视频链接，或描述你想找的内容…";
  text.setAttribute("aria-label", "视频链接或一句话请求");
  text.maxLength = 4096;
  text.rows = 2;
  text.value = drafts.get(item.id) || "";
  text.oninput = () => drafts.set(item.id, text.value);
  text.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing && (event.ctrlKey || event.metaKey)) form.requestSubmit();
  };
  const tools = el("div", "hc-actions");
  const upload = button("上传视频", () => launch("upload"), "hc-plain", "upload");
  const batch = link("收藏夹", "/#batches", "hc-btn hc-plain hc-batch");
  batch.prepend(icon("batches"));
  batch.hidden = $("batch-link").hidden;
  const submit = el("button", "hc-btn hc-solid", "投递");
  submit.type = "submit";
  submit.append(icon("quick"));
  tools.append(upload, batch, submit);
  form.onsubmit = event => {
    event.preventDefault();
    const draft = text.value;
    launch("link", draft.trim(), () => {
      if (drafts.get(item.id) !== draft) return;
      drafts.delete(item.id);
      if (text.value === draft) text.value = "";
    });
  };
  form.append(text, tools);
  body.append(form);
}

const platforms = { douyin: "抖音", upload: "本地上传", bilibili: "哔哩哔哩", youtube: "YouTube" };
const stamp = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "short", day: "numeric" });
async function readList(item, signal) {
  if (item.type !== "notes") {
    const params = new URLSearchParams({ widget: item.type, limit: item.limit, filter: item.filter });
    const data = await api("/api/home/widget?" + params, { signal });
    return data.items.slice(0, item.limit).map(entry => row(entry.title, entry.detail, entry.href));
  }
  const data = await api("/api/library/search", { method: "POST", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "notes", query: item.filter, page: 1 }) });
  return (data.groups.notes || []).slice(0, item.limit).map(note => {
    const meta = [platforms[note.platform] || note.platform,
      note.archived_at && stamp.format(note.archived_at), ...(note.tags || []).slice(0, 2)].filter(Boolean);
    const node = row(note.title, meta.join("  ·  "), "/notes/" + encodeURIComponent(note.task_id) + "/", "play");
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    if (!note.read) node.classList.add("hc-unread");
    return node;
  });
}

// A stale response may finish after a page switch or a manual retry.
const requests = new WeakMap();
export async function updateList(body, item) {
  requests.get(body)?.abort();
  const req = new AbortController();
  requests.set(body, req);
  if (!body.children.length) body.append(el("p", "hc-blank", "正在读取…"));
  try {
    const nodes = await readList(item, req.signal);
    if (req.signal.aborted) return;
    const empty = item.filter ? "没有匹配的内容" : item.type === "notes" ? "完成投递后，新笔记会出现在这里" : "暂无更新";
    body.replaceChildren(...(nodes.length ? nodes : [el("p", "hc-blank", empty)]));
  } catch (error) {
    if (req.signal.aborted) return;
    const retry = button("重试", () => updateList(body, item), "hc-plain");
    const info = el("p", "hc-blank", error.status === 403 ? "请先登录工作台" : "暂时无法读取");
    info.append(retry);
    body.replaceChildren(info);
  } finally {
    if (requests.get(body) === req) requests.delete(body);
  }
}

function destinations(body, item) {
  const knowledge = item.type === "knowledge";
  const routes = knowledge ? [
    ["知识问答", "/#wiki/ask", "ask"], ["我的主题", "/#wiki/topics", "notes"],
    ["知识图谱", "/#wiki/map", "map"], ["整理与核对", "/#knowledge", "pending"],
  ] : [
    ["资料库", "/#library", "notes"], ["知识库", "/#wiki", "knowledge"], ["我的目标", "/#goals", "pending"],
    ["AI 助手", "/#agent", "ask"], ["最近任务", "/#history", "running"], ["图表看板", "/#dashboard", "chart"],
    ...workspacePluginPages().map(page => [page.plugin + " · " + page.title, page.path, "plugin"]),
  ];
  const list = el("div", knowledge ? "hc-dest" : "hc-dest hc-many");
  for (const [name, path, mark] of routes.filter(([name]) => knowledge || name.includes(item.filter)).slice(0, item.limit)) {
    const a = link(name, path, "hc-destination");
    a.prepend(icon(mark));
    a.append(icon("go"));
    list.append(a);
  }
  body.replaceChildren(list.children.length ? list : el("p", "hc-blank", "没有匹配的入口"));
}

export function boardBody(body, type, board, limit) {
  if (!board) return body.replaceChildren(el("p", "hc-blank", "正在读取…"));
  const part = document.createDocumentFragment();
  if (type === "stats" || type === "chart") {
    const stats = board.stats;
    const total = stats.total || 0;
    const chart = type === "chart";
    const lines = chart ? [["抖音", stats.douyin], ["本地上传", stats.upload], ["其他", stats.other]] :
      [["全部", total], ["已完成", stats.complete], ["待处理", stats.pending], ["运行中", stats.running]];
    const view = el("div", chart ? "hc-chart" : "hc-stat");
    for (const [label, n] of lines) {
      const entry = el("div", "");
      entry.append(el("span", "", label), el("strong", "", String(n)));
      if (chart) {
        const bar = el("meter", "");
        bar.max = total || 1;
        bar.value = n;
        bar.setAttribute("aria-label", label);
        entry.append(bar);
      }
      view.append(entry);
    }
    part.append(view);
  } else if (type === "activity") {
    for (const activity of Array.from($("today-activity").children).slice(0, limit)) {
      part.append(row(activity.querySelector("strong").textContent,
        [activity.querySelector("time").textContent, activity.querySelector("small").textContent].join(" · ")));
    }
    if (!part.children.length) part.append(el("p", "hc-blank", "今天暂无活动"));
  } else {
    for (const task of $(type + "-tasks").children) {
      const entry = row(task.querySelector(".task-title")?.textContent || "任务", task.querySelector(".status")?.textContent);
      const action = task.querySelector('button:not([data-action="delete"]),a');
      if (action) {
        const btn = button(action.textContent, () => action.click(), "hc-plain");
        btn.disabled = action.disabled;
        entry.append(btn);
      }
      part.append(entry);
    }
    if (!part.children.length) part.append(el("p", "hc-blank", type === "pending" ? "没有需要处理的任务" : "暂无运行中的任务"));
  }
  body.replaceChildren(part);
}

export function widgetContent(body, item, def, board, drafts) {
  const type = item.type;
  if (!def) return body.append(el("p", "hc-blank", "组件暂不可用，请检查插件"));
  if (type === "quick") quick(body, item, drafts);
  else if (type === "notes" || type.includes("/")) updateList(body, item);
  else if (type === "links" || type === "knowledge") destinations(body, item);
  else boardBody(body, type, board, item.limit);
}

export function widgetHeading(def, item) {
  const head = el("header", "hc-heading");
  const mark = el("span", "hc-symbol");
  mark.append(icon(def?.id));
  const title = item.title || def?.title || "不可用的组件";
  const label = el("h2", "", title);
  label.title = title;
  head.append(mark, label);
  if (def?.href) {
    const more = link("", def.href, "hc-more");
    more.setAttribute("aria-label", "打开" + title);
    more.title = "打开" + title;
    more.append(icon("go"));
    head.append(more);
  }
  return head;
}
