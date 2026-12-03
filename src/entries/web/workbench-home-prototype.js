// Compare the dark queue and light workspace at /?variant=dark and /?variant=light.
const surface = document.querySelector("#surface");
const sheet = document.querySelector("#sheet");
const composer = document.querySelector("#composer");
const form = document.querySelector("#submission");
const announcements = document.querySelector("#announcement");
const timeZone = "Asia/Shanghai";
const hourClock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" });
const dateClock = new Intl.DateTimeFormat("zh-CN", { timeZone, month: "long", day: "numeric", weekday: "long" });
const timeClock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const titles = { dark: "深色控制台", light: "浅色分区工作台" };
const states = {
  failed: ["上传失败", "attention"], review: ["待确认", "attention"],
  upload: ["上传中", "active"], reading: ["整理笔记", "active"], queued: ["排队中", "active"],
  done: ["已完成", "done"],
};
const tasks = [
  { id: "clip-upload", title: "直播案例录屏.mp4", kind: "视频投递", symbol: "▸",
    state: "failed", time: "08:41", note: "上传时网络中断。你可以重试这份投递。", stage: "上传视频" },
  { id: "note-review", title: "AI 剪辑工作流复盘", kind: "视频笔记", symbol: "≡",
    state: "review", time: "09:02", note: "笔记已生成，摘要和 3 个精华片段可以查看。", stage: "校对摘要" },
  { id: "clip-product", title: "产品演示片段.mp4", kind: "视频投递", symbol: "▸",
    state: "upload", progress: 64, time: "09:14", note: "示例文件已传输 64%。", stage: "上传视频" },
  { id: "note-content", title: "一周选题与素材整理", kind: "抖音链接", symbol: "↗",
    state: "reading", time: "09:08", note: "转录已完成，正在整理摘要和精华片段。", stage: "整理笔记" },
  { id: "clip-notes", title: "盘后笔记录屏.mp4", kind: "视频投递", symbol: "▸",
    state: "queued", time: "09:10", note: "等待上一个任务释放处理位置。", stage: "等待处理" },
  { id: "brief", title: "今日金融早报", kind: "金融插件", symbol: "◫",
    state: "done", time: "08:25", note: "情绪、政策、消息、外围四部分已归档。", stage: "归档结果" },
  { id: "note-growth", title: "产品增长案例拆解", kind: "视频笔记", symbol: "≡",
    state: "done", time: "08:13", note: "摘要和带时间码的精华片段已就绪。", stage: "归档结果" },
];

const getTask = id => tasks.find(task => task.id === id);
function chooseFromUrl() {
  const value = new URL(location.href).searchParams.get("variant");
  return Object.hasOwn(titles, value) ? value : "auto";
}
function automaticVariant(now = new Date()) {
  const hour = Number(hourClock.format(now));
  return hour >= 18 || hour < 6 ? "dark" : "light";
}
let preference = chooseFromUrl();
let variant = preference === "auto" ? automaticVariant() : preference;
let selected = tasks[0].id;
let unread = true;
let nextSubmission = 1;

function safe(value) {
  return String(value).replace(/[&<>"']/gu, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function grouped() {
  return {
    attention: tasks.filter(task => states[task.state][1] === "attention"),
    running: tasks.filter(task => states[task.state][1] === "active"),
    latest: tasks.filter(task => task.state === "done").slice(0, 3),
  };
}

const brand = '<span class="brand"><span class="mark" aria-hidden="true"></span>个人工作台</span>';
const newButton = '<button class="button primary" data-action="compose"><span aria-hidden="true">＋</span>新建投递</button>';
const destinations = [
  ["home", "⌂", "首页"], ["video", "▤", "视频笔记"], ["finance", "◫", "金融"], ["goals", "◎", "我的目标"],
];

function nav() {
  return `<nav class="nav" aria-label="工作台导航">${destinations.map(([view, icon, name]) =>
    `<button data-action="navigate" data-view="${view}"${view === "home" ? ' aria-current="page"' : ' aria-haspopup="dialog"'}><span class="nav-icon" aria-hidden="true">${icon}</span>${name}</button>`
  ).join("")}</nav>`;
}

function wechat() {
  const badge = unread ? '<span class="chat-indicator" aria-hidden="true"></span><span class="sr-only">有未读</span>' : "";
  return `<button class="button secondary" data-action="wechat" aria-haspopup="dialog">${badge}微信会话</button>`;
}

function header(title, total, id) {
  return `<div class="section-head"><h2 id="${id}">${title}</h2><span class="total">${total} 项</span></div>`;
}

function status(task) {
  const [label, tone] = states[task.state];
  return `<span class="pill ${tone}">${label}</span>`;
}

function symbol(task) {
  return `<span class="task-symbol ${states[task.state][1]}" aria-hidden="true">${task.symbol}</span>`;
}

function meter(task) {
  return Number.isFinite(task.progress) ? `<span class="meter" role="progressbar" aria-label="上传进度"
      aria-valuemin="0" aria-valuemax="100" aria-valuenow="${task.progress}"><span style="width:${task.progress}%"></span></span>` : "";
}

function queueSection(title, list, id) {
  const rows = list.map(task => `<li class="queue-row${task.id === selected ? " is-selected" : ""}">
    <button class="queue-trigger" data-action="task" data-task="${task.id}">
      ${symbol(task)}
      <span>
        <span class="task-name">${safe(task.title)}</span><span class="row-meta meta-block">${task.kind}</span>
        ${meter(task)}
      </span>
      <span class="task-tail">${status(task)}<span class="row-time">${task.progress == null ? task.time : task.progress + "%"}</span></span>
    </button>
  </li>`);
  return `<section aria-labelledby="${id}">${header(title, list.length, id)}<ul class="queue">${rows.join("") ||
    '<li class="empty">当前没有任务</li>'}</ul></section>`;
}

function lane(title, list, tone, id) {
  const rows = list.map(task => `<button class="light-task" data-action="task" data-task="${task.id}" aria-haspopup="dialog">
    ${symbol(task)}
    <span class="light-task-main">
      <span class="task-name">${safe(task.title)}</span>
      <span class="row-meta meta-block">${task.kind} · ${task.time}${task.progress == null ? "" : " · " + task.progress + "%"}</span>
      ${meter(task)}
    </span>
    <span class="task-end">${status(task)}</span>
  </button>`);
  return `<section class="lane ${tone}" aria-labelledby="${id}">${header(title, list.length, id)}${rows.join("") ||
    '<p class="empty">当前没有任务</p>'}</section>`;
}

function results(items, extraClass) {
  const rows = items.map(task => `<li><button class="row-link" data-action="task" data-task="${task.id}">
    ${symbol(task)}<span><span class="task-name">${safe(task.title)}</span><span class="row-meta meta-block">${task.kind} · ${task.time}</span></span>
    <span class="end-arrow" aria-hidden="true">›</span></button></li>`);
  return `<section class="${extraClass}" aria-labelledby="latest-title">${header("最近结果", items.length, "latest-title")}
    <ul class="results">${rows.join("")}</ul></section>`;
}

function detail(task) {
  if (!task) return '<p class="empty">从任务列表选择一项查看详情。</p>';
  const action = {
    failed: ["retry", "重试投递"], review: ["accept", "确认结果"],
    upload: ["advance", "模拟上传完成"], reading: ["advance", "模拟整理完成"], queued: ["advance", "模拟开始处理"],
  }[task.state];
  return `<div class="detail-body">
    ${status(task)}<h3>${safe(task.title)}</h3>
    <dl class="facts">
      <div><dt>类型</dt><dd>${task.kind}</dd></div>
      <div><dt>当前环节</dt><dd>${task.stage}</dd></div>
      <div><dt>最近更新</dt><dd>${task.time}</dd></div>
    </dl>
    ${meter(task)}
    <ol class="timeline"><li>${task.time} · ${safe(task.note)}</li></ol>
    ${action ? `<div class="detail-actions"><button class="button primary" data-action="${action[0]}" data-task="${task.id}">${action[1]}</button></div>` : ""}
  </div>`;
}

function darkConsole({ attention, running, latest }) {
  return `<div class="console">
    <aside class="console-rail">${brand}${nav()}</aside>
    <div class="console-body">
      <header class="console-top">${brand}<span class="breadcrumb">首页 / 任务概览</span>
        <div class="utility"><span class="control-date">${dateClock.format(new Date())}</span>${wechat()}
          <button class="icon-button mobile-menu" data-action="menu" aria-label="导航菜单" aria-haspopup="dialog">≡</button></div>
      </header>
      <main class="console-main" id="main" tabindex="-1">
        <div class="titlebar"><h1>任务概览</h1>${newButton}</div>
        <dl class="console-summary">
          <div><dt>待你处理</dt><dd>${attention.length}</dd></div>
          <div><dt>正在处理</dt><dd>${running.length}</dd></div>
          <div><dt>今日完成</dt><dd>${tasks.filter(task => task.state === "done").length}</dd></div>
        </dl>
        <div class="console-grid">
          <div class="stack">${queueSection("需要你处理", attention, "attention-title")}
            ${queueSection("正在处理", running, "running-title")}</div>
          <div class="stack">
            <section class="console-inspector" aria-label="任务详情"><p class="inspector-label">任务详情</p>${detail(getTask(selected))}</section>
            ${results(latest, "console-results")}
          </div>
        </div>
      </main>
    </div>
  </div>`;
}

function lightWorkspace({ attention, running, latest }) {
  return `<header class="light-header"><div class="light-header-inner">${brand}${nav()}${wechat()}</div></header>
    <main class="light-main" id="main" tabindex="-1">
      <div class="titlebar"><div><h1>工作台</h1><p>${dateClock.format(new Date())}</p></div>${newButton}</div>
      <div class="light-grid">${lane("需要你处理", attention, "attention", "attention-title")}
        ${lane("正在处理", running, "running", "running-title")}</div>
      ${results(latest, "light-results")}
    </main>`;
}

function render() {
  document.documentElement.dataset.variant = variant;
  document.querySelector("#variant-label").textContent = titles[variant];
  document.querySelector("#auto-theme").setAttribute("aria-pressed", String(preference === "auto"));
  surface.innerHTML = variant === "dark" ? darkConsole(grouped()) : lightWorkspace(grouped());
}

function setPreference(next, updateAddress = true) {
  preference = next;
  variant = next === "auto" ? automaticVariant() : next;
  if (updateAddress) {
    const url = new URL(location.href);
    if (next === "auto") url.searchParams.delete("variant");
    else url.searchParams.set("variant", next);
    try { history.replaceState(null, "", url); } catch { /* Some browsers restrict file URLs. */ }
  }
  render();
}

function openSheet(title, contents) {
  document.querySelector("#sheet-title").textContent = title;
  document.querySelector("#sheet-content").innerHTML = contents;
  if (!sheet.open) sheet.showModal();
}

function focusTask(id) {
  surface.querySelector(`[data-action="task"][data-task="${id}"]`)?.focus({ preventScroll: true });
}

function showTask(id) {
  const task = getTask(id);
  if (!task) return;
  selected = id;
  if (!sheet.open && variant === "dark" && matchMedia("(min-width: 1050px)").matches) {
    render();
    focusTask(id);
  } else {
    openSheet("任务详情", detail(task));
  }
}

const updates = {
  queued: { state: "upload", progress: 12, note: "样例任务已进入上传阶段。", stage: "上传视频" },
  upload: { state: "reading", note: "上传已完成，正在整理笔记。", stage: "整理笔记" },
  reading: { state: "review", note: "笔记已经整理好，等待你确认。", stage: "校对摘要" },
  review: { state: "done", note: "结果已确认，可以从最近结果回看。", stage: "归档结果" },
};
const transition = { retry: "queued", accept: "review" };

function applyTask(id, action) {
  const task = getTask(id);
  const update = updates[transition[action] ?? task?.state];
  if (!task || !update) return;
  delete task.progress;
  Object.assign(task, update, { time: timeClock.format(new Date()) });
  if (task.state === "done") {
    tasks.splice(tasks.indexOf(task), 1);
    tasks.unshift(task);
  }
  if (sheet.open) sheet.close();
  selected = id;
  render();
  announcements.textContent = task.title + " · " + states[task.state][0];
  focusTask(id);
}

function showWechat() {
  unread = false;
  openSheet("微信会话", `<ol class="chat-log">
    <li><time>09:02 · 工作台</time>AI 剪辑工作流复盘已生成，可以查看摘要。</li>
    <li class="owner"><time>09:08 · 你</time>帮我整理一下这段复盘视频。</li>
    <li><time>09:08 · 工作台</time>已收到，正在整理笔记。</li>
  </ol>`);
  sheet.addEventListener("close", () => {
    render();
    surface.querySelector('[data-action="wechat"]')?.focus({ preventScroll: true });
  }, { once: true });
}

const demoViews = {
  video: ["视频笔记", "从任务区确认刚完成的笔记，或发起新的投递。", newButton],
  finance: ["金融", "从最近结果查看今日早报。金融首页还可以进入 A 股复盘。",
    '<button class="button secondary" data-action="task" data-task="brief">查看早报结果</button>'],
  goals: ["我的目标", "系统整理视频复盘方法"],
};

function navigate(view) {
  if (view === "home") {
    if (sheet.open) sheet.close();
    document.querySelector("#main").focus();
    return;
  }
  const [title, note, extra] = demoViews[view];
  openSheet(title, `<p>${note}</p>${extra ? `<div class="detail-actions">${extra}</div>` : ""}`);
}

document.addEventListener("click", event => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, task, view } = button.dataset;
  if (action === "cycle") setPreference(variant === "dark" ? "light" : "dark");
  else if (action === "auto") setPreference("auto");
  else if (action === "task") showTask(task);
  else if (["retry", "advance", "accept"].includes(action)) applyTask(task, action);
  else if (action === "wechat") showWechat();
  else if (action === "menu") openSheet("导航", nav());
  else if (action === "navigate") navigate(view);
  else if (action === "compose") {
    if (sheet.open) sheet.close();
    composer.showModal();
    const field = form.elements.kind.value === "link" ? form.elements.source : form.elements.video;
    field.focus();
  } else if (action === "close-sheet") sheet.close();
  else if (action === "close-composer") composer.close();
  else if (action === "example") {
    form.querySelector('[value="link"]').checked = true;
    updateSubmissionFields();
    form.elements.source.value = "https://example.com/demo-video";
    form.elements.source.focus();
  }
});

function updateSubmissionFields() {
  const link = form.elements.kind.value === "link";
  document.querySelector("#link-field").hidden = !link;
  document.querySelector("#video-field").hidden = link;
  form.elements.source.required = link;
}
form.addEventListener("change", updateSubmissionFields);
form.addEventListener("submit", event => {
  event.preventDefault();
  const link = form.elements.kind.value === "link";
  if (link && !form.elements.source.value.trim()) return;
  const filename = form.elements.video.files[0]?.name;
  const id = "sample-" + nextSubmission++;
  tasks.unshift({ id, title: link ? "新投递的抖音链接" : filename || "示例视频.mp4",
    kind: link ? "抖音链接" : "视频投递", symbol: link ? "↗" : "▸",
    state: "queued", stage: "等待处理", time: timeClock.format(new Date()), note: "样例任务已加入队列。" });
  form.reset();
  updateSubmissionFields();
  composer.close();
  selected = id;
  render();
  focusTask(id);
  announcements.textContent = "投递已加入正在处理";
});

document.addEventListener("keydown", event => {
  if (composer.open || sheet.open || event.target.closest("input,textarea,select,[contenteditable]")) return;
  if (["ArrowLeft", "ArrowRight"].includes(event.key) && !event.altKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    setPreference(variant === "dark" ? "light" : "dark");
  }
});
window.addEventListener("popstate", () => setPreference(chooseFromUrl(), false));
function updateAutomaticTheme() {
  if (preference === "auto" && automaticVariant() !== variant) setPreference("auto", false);
}
document.addEventListener("visibilitychange", updateAutomaticTheme);
setInterval(updateAutomaticTheme, 20_000);
render();
