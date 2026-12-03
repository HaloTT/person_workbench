import { mountDashboard } from "./workbench-home-dashboard.js";
import { mountPalette } from "./workbench-home-palette.js";
import { mountAmbient } from "./workbench-home-ambient.js";

const drawings = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M9 21v-7h6v7"/>',
  list: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 15h8"/>',
  chart: '<path d="M3 3v17h18M7 16v-3m5 3V8m5 8v-5"/>',
  finance: '<path d="M3 19h18M5 16l5-6 4 2 5-7m-4 0h4v4"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3Z"/>',
  knowledge: '<path d="M3 5a7 7 0 0 1 9 2 7 7 0 0 1 9-2v14a7 7 0 0 0-9 2 7 7 0 0 0-9-2ZM12 7v14"/>',
  pending: '<path d="M4 6h16l2 8v5H2v-5Zm-2 8h6l2 2h4l2-2h6"/>',
  running: '<path d="M2 12h5l3-7 4 14 3-7h5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  send: '<path d="m3 4 18 8-18 8 4-8Zm4 8h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  pin: '<path d="M15 3h-6l1 6-4 4v2h12v-2l-4-4ZM12 15v6"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19"/>',
  moon: '<path d="M20 16A8 8 0 0 1 8 4a8.5 8.5 0 1 0 12 12Z"/>',
};
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${drawings[name]}</svg>`;

const projects = {
  finance: { label: "金融", icon: "finance" },
  video: { label: "视频笔记", icon: "video" },
  knowledge: { label: "知识库", icon: "knowledge" },
};
const views = {
  home: { title: "工作台首页", location: "首页", icon: "home" },
  tasks: { title: "全部任务", location: "任务", icon: "list", note: "查看投递、处理和已经完成的任务" },
  dashboard: { title: "图表看板", location: "看板", icon: "chart", note: "查看任务趋势、处理耗时和投递来源" },
  finance: { title: "金融任务", location: "金融", icon: "finance", note: "查看早报、A 股复盘和行情采集任务" },
};

const tasks = [
  {
    id: "review-market", project: "finance", status: "pending", state: "待确认", step: "A 股复盘",
    title: "核对龙虎榜补采结果", description: "两条席位净买入金额需要确认。确认后将当前复盘加入运行队列。",
    action: "加入运行队列",
  },
  {
    id: "clip-upload", project: "video", status: "pending", state: "失败待重试", step: "转录任务",
    title: "处理视频转录失败", description: "本地录屏已完成上传，转录时连接中断。可以用同一段视频重新开始转录。",
    action: "重试转录",
  },
  {
    id: "verify-note", project: "knowledge", status: "pending", state: "待审核", step: "精华片段",
    title: "确认 AI 剪辑笔记的精华片段", description: "已经提取三段精华片段。通过后会在演示队列中标记这条笔记等待归档。",
    action: "确认归档",
  },
  {
    id: "transcribe", project: "video", status: "running", state: "正在转录", step: "抖音链接",
    title: "整理视频笔记：AI 剪辑工作流", description: "正在生成带时间码的转录，完成后进入笔记整理。",
    progress: 68,
  },
  {
    id: "morning-brief", project: "finance", status: "running", state: "采集中", step: "金融早报",
    title: "采集下一期金融早报素材", description: "当前正在收集复盘统计与外围市场摘要。",
    progress: 32,
  },
  {
    id: "yesterday-review", project: "finance", status: "done", state: "已完成", step: "A 股复盘",
    title: "补齐上一交易日的行情统计", description: "涨跌分布、连板梯队和涨停明细已经归档。",
  },
  {
    id: "caption-note", project: "video", status: "done", state: "已完成", step: "微信投递",
    title: "《快速做短视频字幕》笔记", description: "摘要、清理逐字稿和精华片段已经整理完成。",
  },
];

const activities = [
  { icon: "check", title: "补齐上一交易日统计", detail: "金融 · 涨跌分布与连板梯队", time: "09:42", task: "yesterday-review" },
  { icon: "note", title: "生成一条视频笔记", detail: "《快速做短视频字幕》", time: "09:18", task: "caption-note" },
  { icon: "send", title: "发送金融早报", detail: "微信 · 早报链接已送达", time: "08:28", description: "示例早报已通过微信送达，包含上一交易日统计和外围行情摘要。" },
  { icon: "note", title: "收到一条微信投递", detail: "抖音链接 · 已加入任务队列", time: "08:16", task: "transcribe" },
];

const get = id => document.getElementById(id);
const themeSwitch = get("theme-switch");
const themeOptions = Array.from(themeSwitch.querySelectorAll("input"));
const glassSlider = get("glass-transparency");
const content = get("view-content");
const detail = get("task-detail");
const rowMenu = get("row-menu");
const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const dateFormatter = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric", weekday: "long" });
let currentView = "home";
let filter = "all";
let dashboardCleanup;
let attentionTask;
let toastTimer;
let submissionCount = 0;
let menuTrigger;

const params = new URLSearchParams(location.search);
const root = document.documentElement;
const compareButtons = document.querySelectorAll("[data-preview-variant]");
const requestedVariant = params.get("variant");
setVariantData(["inbox", "command"].includes(requestedVariant) ? requestedVariant : "glow");

function setVariantData(variant) {
  root.dataset.variant = variant;
  root.dataset.treatment = variant === "inbox" ? "inbox" : "command";
  get("glass-control").hidden = variant !== "glow";
}

function updateCompareButtons() {
  for (const button of compareButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.previewVariant === root.dataset.variant));
  }
}

function selectVariant(variant) {
  if (root.dataset.variant === variant) return;
  setVariantData(variant);
  const url = new URL(location.href);
  url.searchParams.set("variant", variant);
  history.replaceState(null, "", url);
  updateCompareButtons();
  if (currentView !== "dashboard") refreshTaskView();
  updateClock();
  updateThemeColor();
}

function updateThemeColor() {
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--bg").trim();
}

function setThemeMode(mode) {
  const active = themeOptions.find(option => option.value === mode) ?? themeOptions[0];
  active.checked = true;
  root.dataset.themeMode = active.value;
  updateClock();
}

function updateGlass() {
  const transparency = glassSlider.valueAsNumber;
  const progress = (transparency - Number(glassSlider.min)) / (Number(glassSlider.max) - Number(glassSlider.min));
  const label = `${transparency}%`;
  root.style.setProperty("--glass-opacity", `${100 - transparency}%`);
  glassSlider.style.setProperty("--glass-range-progress", `${progress * 100}%`);
  glassSlider.setAttribute("aria-valuetext", label);
  get("glass-value").value = label;
}

function updateClock() {
  const now = new Date();
  const time = timeFormatter.format(now);
  const hour = Number(time.slice(0, 2));
  const mode = root.dataset.themeMode;
  const theme = mode === "auto" ? (hour >= 6 && hour < 18 ? "light" : "dark") : mode;
  if (root.dataset.theme !== theme) {
    root.dataset.theme = theme;
    updateThemeColor();
  }
  const clock = get("beijing-clock");
  if (clock.dateTime !== time) {
    clock.dateTime = time;
    clock.textContent = `北京 ${time}`;
  }
  if (currentView === "home") get("view-note").textContent = dateFormatter.format(now);
}

const htmlEntities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, match => htmlEntities[match]);
}

function statusMarkup(task) {
  if (task.status === "running") {
    return `<span class="progress-meta" aria-label="进度 ${task.progress}%"><span class="progress-track" aria-hidden="true"><span style="width: ${task.progress}%"></span></span><span>${task.progress}%</span></span>`;
  }
  const color = task.state === "失败待重试" ? "error" : task.status;
  return `<span class="status-pill ${color}"><span class="status-dot"></span>${task.state}</span>`;
}

function taskRows(rows, emptyMessage) {
  if (!rows.length) return `<div class="empty">${emptyMessage}</div>`;
  const command = root.dataset.treatment === "command";
  const orderedRows = command ? rows.toSorted((left, right) => Number(!!right.pinned) - Number(!!left.pinned)) : rows;
  return `<ul class="task-list">${orderedRows.map(task => {
    const project = projects[task.project];
    return `
      <li${command ? ' class="command-row"' : ""}>
        <button class="task-row" type="button" data-task-id="${task.id}" aria-haspopup="dialog">
          <span class="task-type" data-project="${task.project}">${icon(project.icon)}</span>
          <span><span class="task-name">${command && task.pinned ? `<span class="pin-marker" title="已置顶">${icon("pin")}<span class="sr-only">已置顶</span></span>` : ""}${escapeHtml(task.title)}</span><span class="task-meta">${project.label} · ${escapeHtml(task.step)}${task.status === "running" ? ` · ${task.state}` : ""}</span></span>
          ${statusMarkup(task)}
          ${command ? "" : `<span class="task-arrow">${icon("chevron")}</span>`}
        </button>
        ${command ? `<button type="button" class="row-more" data-row-menu="${task.id}" popovertarget="row-menu" aria-label="${escapeHtml(task.title)}的行内操作" aria-haspopup="menu" aria-expanded="false" aria-controls="row-menu" title="任务操作">${icon("more")}</button>` : ""}
      </li>`;
  }).join("")}</ul>`;
}

function taskGroup({ status, label, glyph, color, empty }) {
  const rows = tasks.filter(task => task.status === status);
  return `
    <section class="surface" aria-labelledby="${status}-title">
      <div class="section-header">
        <div class="heading-group">
          <span class="heading-icon ${color}">${icon(glyph)}</span>
          <h2 id="${status}-title">${label}</h2>
          <span class="count" aria-label="${rows.length}项">${rows.length}</span>
        </div>
        <button class="text-button" type="button" data-filter-view="${status}" aria-label="查看所有${label}任务">查看全部 ${icon("arrow")}</button>
      </div>
      ${taskRows(rows, empty)}
    </section>`;
}

function homeMarkup() {
  return `<div class="home-grid">
    <div class="task-stack">
      ${taskGroup({ status: "pending", label: "待处理", glyph: "pending", color: "attention", empty: "当前没有待处理的任务" })}
      ${taskGroup({ status: "running", label: "正在运行", glyph: "running", color: "active", empty: "当前没有正在运行的任务" })}
    </div>
    <section class="surface activity-panel" aria-labelledby="activity-title">
      <div class="section-header">
        <div class="heading-group">
          <span class="heading-icon">${icon("clock")}</span><h2 id="activity-title">今天做了什么</h2>
        </div>
      </div>
      <ol class="activity-list">
        ${activities.map((activity, index) => `
          <li>
            <button class="activity-entry" type="button" data-activity="${index}" aria-haspopup="dialog">
              <span class="activity-mark ${activity.icon}">${icon(activity.icon === "note" ? "knowledge" : activity.icon)}</span>
              <span>
                <span class="activity-name">${escapeHtml(activity.title)}</span>
                <span class="activity-desc">${escapeHtml(activity.detail)}</span>
              </span>
              <time class="activity-time" datetime="${activity.time}">${activity.time}</time>
            </button>
          </li>`).join("")}
      </ol>
    </section>
  </div>`;
}

const filters = { all: "全部", pending: "待处理", running: "正在运行", done: "已完成" };

function taskViewMarkup() {
  return `<section class="surface" aria-label="任务列表">
    <div class="task-filters">
      <div class="filters" role="group" aria-label="任务状态">
        ${Object.entries(filters).map(([value, label]) => `<button type="button" data-filter="${value}" aria-pressed="${value === filter}">${label}</button>`).join("")}
      </div>
      <label class="task-search">${icon("search")}<input id="task-search" autocomplete="off" type="search" placeholder="搜索任务" aria-label="搜索任务"></label>
    </div>
    <div id="filtered-rows"></div>
  </section>`;
}

function showFilteredRows() {
  const query = get("task-search").value.trim().toLowerCase();
  const rows = tasks.filter(task =>
    (currentView !== "finance" || task.project === "finance") &&
    (filter === "all" || task.status === filter) &&
    (!query || `${task.title} ${task.step} ${projects[task.project].label}`.toLowerCase().includes(query)));
  get("filtered-rows").innerHTML = taskRows(rows, "没有符合筛选条件的任务");
}

function renderView(next = currentView, nextFilter = "all", animate = true) {
  closeRowMenu();
  dashboardCleanup?.();
  dashboardCleanup = undefined;
  currentView = next;
  filter = nextFilter;
  const view = views[next];
  get("view-title").textContent = view.title;
  get("view-note").textContent = view.note ?? "";
  get("location-label").textContent = view.location;
  get("location-icon").innerHTML = icon(view.icon);
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.dataset.view === next) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  content.classList.remove("view-enter");
  if (next === "dashboard") {
    content.replaceChildren();
    dashboardCleanup = mountDashboard(content);
  } else if (next === "home") {
    content.innerHTML = homeMarkup();
  } else {
    content.innerHTML = taskViewMarkup();
    showFilteredRows();
  }
  if (animate) requestAnimationFrame(() => content.classList.add("view-enter"));
  updateClock();
}

function refreshTaskView() {
  if (currentView === "home") {
    renderView("home", filter, false);
    return;
  }
  showFilteredRows();
}

function showDetail(kind, markup, item) {
  attentionTask = item;
  get("detail-kind").textContent = kind;
  get("detail-content").innerHTML = markup;
  detail.showModal();
}

function showTask(task) {
  const action = taskAction(task);
  showDetail("任务详情", `
    <h2 id="detail-title">${escapeHtml(task.title)}</h2>
    <p>${escapeHtml(task.description)}</p>
    <dl class="detail-meta">
      <div><dt>所属模块</dt><dd>${projects[task.project].label}</dd></div>
      <div><dt>当前状态</dt><dd>${task.state}${task.status === "running" ? ` · ${task.progress}%` : ""}</dd></div>
    </dl>
    ${action ? `<div class="detail-footer"><button type="button" class="primary-button" data-task-update>${action}</button></div>` : ""}`, task);
}

function taskAction(task) {
  if (task.status === "running") return "模拟完成";
  if (task.status === "pending") return task.action;
  return "";
}

function closeRowMenu(restoreFocus = false) {
  const trigger = menuTrigger;
  if (rowMenu.matches(":popover-open")) rowMenu.hidePopover();
  if (restoreFocus) trigger?.focus();
}

function openRowMenu(trigger, task) {
  if (menuTrigger === trigger) {
    closeRowMenu(true);
    return;
  }
  closeRowMenu();
  const action = taskAction(task);
  rowMenu.innerHTML = [
    action && `<button type="button" role="menuitem" tabindex="-1" data-inline-action="advance">${icon(task.status === "running" ? "check" : "running")}${action}</button>`,
    `<button type="button" role="menuitem" tabindex="-1" data-inline-action="pin">${icon("pin")}${task.pinned ? "取消置顶" : "置顶任务"}</button>`,
    `<button type="button" role="menuitem" tabindex="-1" data-inline-action="details">${icon("list")}查看详情</button>`,
  ].filter(Boolean).join("");
  menuTrigger = trigger;
  trigger.setAttribute("aria-expanded", "true");
  rowMenu.showPopover({ source: trigger });
  const anchor = trigger.getBoundingClientRect();
  rowMenu.style.left = `${Math.max(8, anchor.right - rowMenu.offsetWidth)}px`;
  rowMenu.style.top = `${anchor.bottom + rowMenu.offsetHeight + 12 > innerHeight
    ? Math.max(8, anchor.top - rowMenu.offsetHeight - 4)
    : anchor.bottom + 4}px`;
  rowMenu.querySelector("button").focus({ preventScroll: true });
}

rowMenu.addEventListener("beforetoggle", event => {
  if (event.newState !== "closed") return;
  menuTrigger?.setAttribute("aria-expanded", "false");
  menuTrigger = undefined;
});
rowMenu.addEventListener("keydown", event => {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End", "Escape"];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  if (event.key === "Escape") {
    closeRowMenu(true);
    return;
  }
  const buttons = Array.from(rowMenu.querySelectorAll("button"));
  const currentIndex = buttons.indexOf(document.activeElement);
  const offset = event.key === "ArrowDown" ? 1 : -1;
  const nextIndex = event.key === "Home" ? 0
    : event.key === "End" ? buttons.length - 1
    : (currentIndex + offset + buttons.length) % buttons.length;
  buttons[nextIndex].focus();
});
rowMenu.addEventListener("click", event => {
  const action = event.target.closest("[data-inline-action]")?.dataset.inlineAction;
  if (!action || !menuTrigger) return;
  const task = tasks.find(item => item.id === menuTrigger.dataset.rowMenu);
  closeRowMenu(action === "details");
  if (action === "advance") updateTask(task);
  if (action === "details") showTask(task);
  if (action === "pin") {
    task.pinned = !task.pinned;
    refreshTaskView();
    content.querySelector(`[data-row-menu="${task.id}"]`)?.focus({ preventScroll: true });
    announce(task.pinned ? "任务已置顶" : "已取消置顶");
  }
});
window.addEventListener("resize", () => closeRowMenu());
window.addEventListener("scroll", () => closeRowMenu(), { passive: true });

function showActivity(activity) {
  const task = tasks.find(item => item.id === activity.task);
  if (task) {
    showTask(task);
    return;
  }
  showDetail("活动详情", `
    <h2 id="detail-title">${escapeHtml(activity.title)}</h2>
    <p>${escapeHtml(activity.description)}</p>
    <dl class="detail-meta"><div><dt>北京时间</dt><dd>${activity.time}</dd></div><div><dt>处理状态</dt><dd>${escapeHtml(activity.detail)}</dd></div></dl>`);
}

function announce(message) {
  const toast = get("toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
}

function updateTask(task) {
  const complete = task.status === "running";
  task.status = complete ? "done" : "running";
  task.state = complete ? "已完成" : "已入队";
  task.progress = complete ? 100 : 0;
  task.description = complete ? "处理完成，已记入今日活动。" : "已加入演示队列，点击任务可模拟处理完成。";
  activities.unshift({
    icon: complete ? "check" : "note",
    title: complete ? "完成一项任务" : "开始处理一项任务",
    detail: task.title,
    time: timeFormatter.format(new Date()),
    task: task.id,
  });
  if (detail.open) detail.close();
  refreshTaskView();
  const nextFocus = content.querySelector(`[data-task-id="${task.id}"]`) ?? get("main");
  nextFocus.focus({ preventScroll: true });
  announce(complete ? "已完成，已更新今日活动" : "已加入运行队列");
}

const palette = mountPalette({
  onCommand: view => renderView(view),
  onSubmit({ title, source }) {
    const task = {
      id: `demo-${++submissionCount}`, project: "video", status: "running", state: "已入队", step: source,
      title, description: "这条投递已加入演示队列。你可以在这里模拟完成。",
      progress: 0,
    };
    tasks.unshift(task);
    activities.unshift({ icon: "note", title: "收到一条新投递", detail: source, time: timeFormatter.format(new Date()), task: task.id });
    renderView("home", "all", false);
    announce("投递已加入演示队列");
  },
});

for (const button of document.querySelectorAll("[data-view]")) {
  const view = button.dataset.view;
  button.insertAdjacentHTML("afterbegin", icon(views[view].icon));
  button.addEventListener("click", () => renderView(view));
}
get("compose-icon").innerHTML = icon("plus");
get("close-detail").innerHTML = icon("close");
for (const mark of themeSwitch.querySelectorAll("[data-theme-icon]")) {
  mark.innerHTML = icon(mark.dataset.themeIcon);
}
if (/Mac/.test(navigator.userAgent)) get("compose-shortcut").textContent = "⌘ K";

glassSlider.addEventListener("input", updateGlass);
themeSwitch.addEventListener("change", event => setThemeMode(event.target.value));
let themeDrag;
themeSwitch.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0) return;
  themeDrag = { id: event.pointerId, startX: event.clientX };
});
window.addEventListener("pointermove", event => {
  if (themeDrag?.id !== event.pointerId) return;
  if (!themeDrag.bounds) {
    if (Math.abs(event.clientX - themeDrag.startX) < 5) return;
    themeDrag.bounds = themeSwitch.getBoundingClientRect();
    themeSwitch.setPointerCapture(event.pointerId);
  }
  const ratio = (event.clientX - themeDrag.bounds.left) / themeDrag.bounds.width;
  const position = Math.min(themeOptions.length - 1, Math.max(0, Math.floor(ratio * themeOptions.length)));
  themeDrag.option = themeOptions[position];
  themeSwitch.style.setProperty("--theme-position", String(position));
}, { passive: true });
function endThemeDrag(event) {
  if (themeDrag?.id !== event.pointerId) return;
  if (event.type === "pointerup" && themeDrag.option) {
    setThemeMode(themeDrag.option.value);
    if (event.pointerType === "mouse") themeDrag.option.focus({ preventScroll: true });
  }
  themeDrag = undefined;
  themeSwitch.style.removeProperty("--theme-position");
}
window.addEventListener("pointerup", endThemeDrag);
window.addEventListener("pointercancel", endThemeDrag);
document.addEventListener("visibilitychange", updateClock);
for (const button of compareButtons) {
  button.addEventListener("click", () => selectVariant(button.dataset.previewVariant));
}
get("compose-button").addEventListener("click", () => {
  closeRowMenu();
  palette.open();
});
document.addEventListener("keydown", event => {
  if (event.key.toLowerCase() !== "k" || (!event.ctrlKey && !event.metaKey) || event.altKey) return;
  event.preventDefault();
  if (!document.querySelector("dialog[open]")) {
    closeRowMenu();
    palette.open();
  }
});
get("close-detail").addEventListener("click", () => detail.close());
detail.addEventListener("click", event => {
  if (event.target.closest("[data-task-update]")) updateTask(attentionTask);
  if (event.target === detail && event.clientX < detail.getBoundingClientRect().left) detail.close();
});
content.addEventListener("click", event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { taskId, activity, filterView, filter: status, rowMenu: menuTaskId } = button.dataset;
  if (menuTaskId) {
    event.preventDefault();
    openRowMenu(button, tasks.find(task => task.id === menuTaskId));
  }
  if (taskId) showTask(tasks.find(task => task.id === taskId));
  if (activity !== undefined) showActivity(activities[Number(activity)]);
  if (filterView) renderView("tasks", filterView);
  if (status) {
    filter = status;
    for (const tab of content.querySelectorAll("[data-filter]")) tab.setAttribute("aria-pressed", String(tab === button));
    showFilteredRows();
  }
});
content.addEventListener("input", event => {
  if (event.target.id === "task-search") showFilteredRows();
});
updateCompareButtons();
setThemeMode(params.get("theme"));
updateGlass();
renderView();
mountAmbient();
setInterval(updateClock, 1000);
