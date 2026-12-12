import { $, api, element, localLink, message, openWorkspaceRoute } from "./navigation.js";

const root = $("storage");
root.innerHTML = `
  <header class="storage-heading">
    <div><h1>存储与备份</h1><p>管理本机录播与笔记</p></div>
    <button type="button" class="btn secondary" id="storage-refresh">刷新</button>
  </header>
  <p class="form-message" role="status" id="storage-notice" hidden></p>
  <div id="storage-content" hidden>
    <div class="storage-totals"></div>
    <section class="storage-panel wb-glass" aria-labelledby="storage-backup-heading">
      <div class="storage-heading">
        <h2 id="storage-backup-heading">备份与恢复</h2>
        <button type="button" class="btn primary" id="storage-create">创建备份</button>
      </div>
      <p>包含数据库快照和 Wiki，可勾选下方的成片。原片与登录凭据不随包保存。插件数据仅列清单，需另行备份。</p>
      <p>备份目录位于工作台数据目录内，含私人笔记和反馈。请另存到独立磁盘，恢复后需重新登录并建立分享链接。</p>
      <div id="storage-backups"></div>
    </section>
    <section class="storage-panel wb-glass" aria-labelledby="storage-items-heading">
      <div class="storage-heading">
        <h2 id="storage-items-heading">资料明细</h2>
        <input type="search" aria-label="按标题筛选资料" placeholder="按标题筛选" id="storage-filter">
      </div>
      <p>移出任务后仍能在这里找到笔记。释放视频保留文字，删除资料会连同笔记和反馈一起清除。</p>
      <ul id="storage-items"></ul>
      <p id="storage-empty" hidden>暂无匹配的资料。</p>
    </section>
  </div>
  <dialog class="storage-dialog wb-glass" aria-labelledby="storage-dialog-title">
    <form id="storage-confirm">
      <h2 id="storage-dialog-title" tabindex="-1" autofocus></h2>
      <div id="storage-impact"></div>
      <label for="storage-word" id="storage-prompt"></label>
      <input id="storage-word" autocomplete="off" spellcheck="false">
      <p class="form-message" id="storage-error" role="alert" hidden></p>
      <div class="storage-actions">
        <button type="button" class="btn secondary" id="storage-cancel">取消</button>
        <button class="btn primary" id="storage-apply" type="submit" disabled>确认</button>
      </div>
    </form>
  </dialog>`;

const dialog = root.querySelector("dialog");
const notice = $("storage-notice");
const word = $("storage-word");
const checked = new Set();
let pending;
let busy = false;
const when = time => new Date(time).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const descriptions = {
  remove: "仅从任务列表移出。笔记、阅读链接、视频和反馈全部保留，可在这里重新打开。",
  release: "移除本机原片和成片。笔记、引用与反馈仍可阅读，所有链接中的本机视频将无法播放。",
  delete: "永久删除任务、时间稿、笔记及其修订、摘记、反馈和本机视频。阅读及视频链接失效，已下载的副本仍保留。",
};

function size(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = 0;
  while (bytes >= 1024 && n < units.length - 1) { bytes /= 1024; n++; }
  return Number(bytes.toFixed(n ? 1 : 0)) + " " + units[n];
}

function post(action, input) {
  return api("/api/storage/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
}

function button(label, click, kind = "text-btn") {
  const control = element("button", kind, label);
  control.type = "button";
  control.addEventListener("click", click);
  return control;
}

function displaySummary(result) {
  const summary = `${result.notes} 篇笔记 · ${result.pages} 页 Wiki · ${result.videos} 份成片 · ${result.plugins} 个插件 · ${size(result.bytes)}`;
  if (!result.warnings?.length) return summary;
  const counts = new Map();
  for (const warning of result.warnings) counts.set(warning, (counts.get(warning) ?? 0) + 1);
  const lines = Array.from(counts, ([warning, count]) => count > 1 ? warning + "（共 " + count + " 处）" : warning);
  return summary + "\n警告 · 备份前已有 " + result.warnings.length + " 处引用需要复核。\n" + lines.join("\n");
}

async function run(loading, job) {
  if (busy) return;
  busy = true;
  $("storage-content").inert = true;
  $("storage-refresh").disabled = true;
  message(notice, loading);
  try {
    const result = await job();
    message(notice, result || "");
  } catch (error) {
    message(notice, error.message || "操作失败，请重试。", true);
  } finally {
    busy = false;
    $("storage-content").inert = false;
    $("storage-refresh").disabled = false;
    if (!notice.hidden && !root.hidden && !dialog.open) notice.scrollIntoView({ block: "nearest" });
  }
}

function confirm(title, action, input, confirmation, blocked) {
  pending = { action, input, confirmation, blocked };
  $("storage-dialog-title").textContent = title;
  $("storage-prompt").textContent = blocked || "请输入「" + confirmation + "」确认";
  $("storage-prompt").classList.toggle("error", Boolean(blocked));
  word.hidden = Boolean(blocked);
  word.value = "";
  $("storage-apply").hidden = Boolean(blocked);
  $("storage-apply").disabled = true;
  $("storage-apply").textContent = confirmation;
  $("storage-cancel").textContent = blocked ? "关闭" : "取消";
  message($("storage-error"), "");
  dialog.showModal();
  dialog.scrollTop = 0;
}

function preview(item, action) {
  return run("正在检查引用、文件与链接…", async () => {
    const plan = await post("preview", { action, id: item.id });
    const impact = $("storage-impact");
    impact.replaceChildren(element("strong", "", plan.title), element("p", "", descriptions[action]),
      element("p", "", plan.retained),
      element("p", "", `预计释放文件 ${size(plan.bytes)} · 反馈与历史 ${plan.feedbackCount} 条 · 未过期短链 ${plan.shortLinks} 条`));
    function list(title, rows) {
      impact.append(element("h3", "", title));
      if (!rows.length) return impact.append(element("p", "", "无"));
      const items = element("ul");
      for (const text of rows) items.append(element("li", "", text));
      impact.append(items);
    }
    list("资料引用", [...plan.refs, ...plan.discoveries.map(n => "视频搜索 #" + n)]);
    list("共享文件", [...plan.shared.map(row => "其他任务 · " + (row.title || row.id)),
      ...plan.files.filter(file => file.copies > 1).map(file => file.copies + " 个硬链接 · " + file.path)]);
    list("本机文件", plan.files.map(file => (file.remove ? "删除" : "保留") + " · " + size(file.bytes) + " · " + file.path));
    list("关联链接（不含签名）", plan.links);
    const { id, expires, token, confirmation, blocked } = plan;
    confirm(confirmation + " · 影响预览", "cleanup", { id, action, expires, token }, confirmation, blocked);
  });
}

function chooseRestore(backup) {
  $("storage-impact").replaceChildren(
    element("strong", "", when(backup.createdAt) + " · " + backup.id),
    element("p", "", "先校验备份，再写入工作台数据目录下全新的 storage-restores 子目录。当前工作台保持不变。"));
  confirm("恢复备份", "restore", { id: backup.id }, "恢复到空目录");
}

word.addEventListener("input", () => {
  $("storage-apply").disabled = !pending || pending.blocked || word.value !== pending.confirmation;
});
$("storage-cancel").addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
$("storage-confirm").addEventListener("submit", async event => {
  event.preventDefault();
  if (busy || !pending || pending.blocked || word.value !== pending.confirmation) return;
  const { action, input, confirmation } = pending;
  const restoring = action === "restore";
  busy = true;
  $("storage-confirm").inert = true;
  message($("storage-error"), restoring ? "正在校验并恢复，请稍候…" : "正在执行…");
  let result;
  try {
    result = await post(action, { ...input, confirmation: word.value });
    dialog.close();
  } catch (error) {
    message($("storage-error"), error.message, true);
  } finally {
    busy = false;
    $("storage-confirm").inert = false;
  }
  if (result) {
    const text = restoring ? "已恢复到 " + result.directory + "。 " + displaySummary(result)
      : result.remaining ? "记录已更新，仍有暂存文件未能移除，请检查文件占用。" : "已完成「" + confirmation + "」。";
    await run(text, async () => { await refresh(); return text; });
  }
});

function filter() {
  const query = $("storage-filter").value.trim().toLowerCase();
  for (const row of $("storage-items").children) row.hidden = !row.dataset.title.includes(query);
  $("storage-empty").hidden = Boolean($("storage-items").querySelector("li:not([hidden])"));
}

function selection() {
  $("storage-create").textContent = checked.size ? "创建备份（含 " + checked.size + " 份成片）" : "创建备份";
}

function rowFor(item) {
  const row = element("li", "storage-row");
  row.dataset.title = item.title.toLowerCase();
  const main = element("div");
  const name = item.archived ? localLink("/notes/" + item.id + "/", item.title) : element("strong", "", item.title);
  main.append(name);
  if (item.removed) main.append(element("span", "storage-badge", "已移出任务"));
  main.append(element("p", "", `原片 ${size(item.originalBytes)} · 成片 ${size(item.videoBytes)} · 笔记与时间稿 ${size(item.noteBytes)}`));
  if (item.originalBytes) {
    const cleanup = item.expiresAt ? "原片于 " + when(item.expiresAt) + " 到期" : "等待成片验证，暂不清理原片";
    main.append(element("p", "", cleanup));
  }
  if (item.videoId) {
    const label = element("label", "storage-select");
    const box = element("input");
    box.type = "checkbox";
    box.checked = checked.has(item.videoId);
    box.addEventListener("change", () => {
      if (box.checked) checked.add(item.videoId);
      else checked.delete(item.videoId);
      selection();
    });
    label.append(box, "备份此成片");
    main.append(label);
  }
  const actions = element("div", "storage-actions");
  if (!item.archived) actions.append(element("span", "", "尚未归档"));
  else {
    if (!item.removed) actions.append(button("移出任务", () => preview(item, "remove")));
    if (item.originalBytes || item.videoBytes) actions.append(button("释放视频", () => preview(item, "release")));
    actions.append(button("删除资料", () => preview(item, "delete"), "text-btn storage-danger"));
  }
  row.append(main, actions);
  return row;
}

function backupRow(backup) {
  const row = element("div", "storage-row");
  const name = element("div");
  name.append(element("strong", "", when(backup.createdAt)), element("p", "", "storage-backups/" + backup.id));
  const actions = element("div", "storage-actions");
  actions.append(button("验证备份", () => run("正在逐项校验…", async () =>
    "校验通过。 " + displaySummary(await post("verify", { id: backup.id })))),
    button("恢复到空目录", () => chooseRestore(backup)));
  row.append(name, actions);
  return row;
}

async function refresh() {
  const data = await api("/api/storage");
  const totals = root.querySelector(".storage-totals");
  totals.replaceChildren();
  const metrics = [
    ["上传原片", data.originalBytes, "成片验证后保留 " + data.retentionDays + " 天"],
    ["归档成片", data.videoBytes, "长期保留，可手动释放"],
    ["笔记与时间稿", data.noteBytes, "含导出文件，长期保留"],
  ];
  for (const [label, bytes, hint] of metrics) {
    const panel = element("div", "storage-metric wb-glass");
    panel.append(element("span", "", label), element("strong", "", size(bytes)), element("p", "", hint));
    totals.append(panel);
  }
  const available = new Set(data.items.map(item => item.videoId));
  for (const id of checked) if (!available.has(id)) checked.delete(id);
  $("storage-items").replaceChildren(...data.items.map(rowFor));
  $("storage-backups").replaceChildren(...data.backups.map(backupRow));
  if (!data.backups.length) $("storage-backups").append(element("p", "", "尚未创建备份。"));
  $("storage-content").hidden = false;
  selection();
  filter();
}

function load() { return run("正在读取本机存储…", refresh); }
$("storage-refresh").addEventListener("click", load);
$("storage-filter").addEventListener("input", filter);
$("storage-create").addEventListener("click", () => run("正在创建并校验备份，大文件可能需要几分钟…", async () => {
  const result = await post("backup", { selected: [...checked] });
  await refresh();
  return "已备份并校验。 " + displaySummary(result) + "。 " + result.directory;
}));
document.addEventListener("click", event => {
  if (!event.target.closest(".storage-open") || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  $("wb-settings").close();
  openWorkspaceRoute("/#storage");
});
function syncRoute() {
  const active = location.pathname === "/" && location.hash === "#storage";
  if (active) document.title = "存储与备份 · 个人工作台";
  if (root.hidden === !active) return;
  root.hidden = !active;
  if (active) load();
  else {
    if (dialog.open) dialog.close();
    if (location.pathname === "/" && !$("top").hidden) document.dispatchEvent(new Event("workbench:home"));
  }
}
document.addEventListener("workbench:storage", () => { if (!root.hidden) load(); });
document.addEventListener("workbench:route", syncRoute);
syncRoute();
