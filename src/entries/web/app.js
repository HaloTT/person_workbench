"use strict";

const $ = (id) => document.getElementById(id);
const statuses = {
  queued: "等待处理", transcribing: "正在转写", ready: "时间稿就绪",
  summarizing: "正在生成笔记", complete: "已完成", failed: "处理失败"
};
const pendingActions = new Set();
const taskQueues = { "pending-tasks": "pending", "running-tasks": "running", tasks: "history" };
const shanghai = "Asia/Shanghai";
const homeDay = new Intl.DateTimeFormat("zh-CN", { timeZone: shanghai, year: "numeric", month: "long", day: "numeric" });
const homeDate = new Intl.DateTimeFormat("zh-CN", { timeZone: shanghai, month: "long", day: "numeric", weekday: "long" });
const homeTime = new Intl.DateTimeFormat("zh-CN", { timeZone: shanghai, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
let uploading = false;
let postingLink = false;
let tasks = [];
let lastList = "";
let timer;
let refreshSequence = 0;
let goals = [];
let goalsLoaded = false;
let editingGoal = null;
let savingGoal = false;
let goalsSequence = 0;
let chartMode = "statuses";
let wechatActivity;
let wechatActivityUnavailable = false;
const recentActions = [];
let interviewGoal = null;
let interview = null;
let interviewBusy = false;
const interviewDrafts = new Map();

function message(element, value, error = false) {
  element.hidden = !value;
  element.classList.toggle("error", error);
  if (element.textContent !== value) element.textContent = value;
}

function controls() {
  $("choose-file").disabled = uploading;
  $("file-input").disabled = uploading;
  $("submit-link").disabled = postingLink;
  const goalEditorOpen = !$("goal-form").hidden || Boolean(interviewGoal);
  $("new-goal").disabled = !goalsLoaded || savingGoal || goalEditorOpen;
  $("goal-fields").disabled = savingGoal;
  $("reload-goals").disabled = savingGoal;
  for (const button of $("goal-list").querySelectorAll("button")) button.disabled = savingGoal || goalEditorOpen;
  $("interview-text").readOnly = interviewBusy;
  for (const button of $("interview-form").querySelectorAll("button")) button.disabled = interviewBusy;
  $("reload-interview").disabled = interviewBusy;
  $("close-interview").disabled = interviewBusy;
}

function requestError(code, data) {
  if (code === 401) location.replace("/");
  const detail = typeof data?.error === "string" ? data.error : data?.error?.message ?? data?.message;
  return Object.assign(new Error(typeof detail === "string" && detail ? detail : `请求失败（HTTP ${code}）。`), { status: code });
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw requestError(response.status, result);
  return result;
}

function size(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return `${bytes.toFixed(unit === 0 || bytes >= 100 ? 0 : 1)} ${units[unit]}`;
}

function upload(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload?" + new URLSearchParams({ name: file.name }));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.responseType = "json";
    const started = performance.now();
    const showProgress = (bytes, done) => {
      const percent = Math.min(100, Math.floor(bytes / file.size * 100));
      $("transfer-bar").value = percent;
      $("transfer-percent").textContent = percent + "%";
      $("transfer-bytes").textContent = size(bytes) + " / " + size(file.size);
      const elapsed = (performance.now() - started) / 1000;
      $("transfer-speed").textContent = done ? "等待电脑确认…" :
        bytes > 0 && elapsed >= .15 ? size(bytes / elapsed) + "/s" : "正在连接…";
    };
    showProgress(0, false);
    xhr.upload.addEventListener("progress", (event) => showProgress(event.loaded, false));
    xhr.upload.addEventListener("load", () => showProgress(file.size, true));
    xhr.addEventListener("load", () => {
      if (xhr.status === 202 && typeof xhr.response?.task_id === "string") resolve(xhr.response);
      else if (xhr.status >= 200 && xhr.status < 300) reject(requestError(502, { message: "没有收到工作台的任务确认。" }));
      else reject(requestError(xhr.status, xhr.response));
    });
    xhr.addEventListener("error", () => reject(requestError(0, { message: "上传连接中断。" })));
    xhr.addEventListener("abort", () => reject(new Error("上传已中断。")));
    xhr.send(file);
  });
}

async function choose(files) {
  if (uploading || !files?.length) return;
  if (files.length !== 1) {
    message($("upload-message"), "请一次选择一个视频。", true);
    return;
  }
  const file = files[0];
  if (!file.size) {
    message($("upload-message"), "这个文件为空，请重新选择。", true);
    return;
  }
  uploading = true;
  controls();
  $("transfer").hidden = false;
  $("transfer-title").textContent = file.name;
  message($("upload-message"), "");
  try {
    await upload(file);
    rememberActivity("已接收本地视频", file.name);
    $("transfer-bar").value = 100;
    $("transfer-percent").textContent = "100%";
    $("transfer-bytes").textContent = size(file.size) + " / " + size(file.size);
    $("transfer-speed").textContent = "已上传";
    message($("upload-message"), "视频已接收，将自动转录并生成阅读笔记。可在最近任务中查看进度。");
    await refreshTasks();
  } catch (error) {
    if ([0, 502, 504].includes(error.status)) {
      $("transfer-speed").textContent = "等待核对任务";
      message($("upload-message"), error.message + " 请在最近任务里确认是否已收到这段录像，再决定是否重试。", true);
      await refreshTasks();
    } else {
      $("transfer-speed").textContent = "上传未完成";
      message($("upload-message"), error.message, true);
    }
  } finally {
    uploading = false;
    controls();
  }
}

$("choose-file").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", (event) => {
  const files = Array.from(event.target.files || []);
  event.target.value = "";
  choose(files);
});
const dropZone = $("drop-zone");
let dragDepth = 0;
dropZone.addEventListener("dragenter", (event) => {
  event.preventDefault();
  dragDepth++;
  if (!uploading) dropZone.classList.add("is-over");
});
dropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = uploading ? "none" : "copy";
});
dropZone.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) { dragDepth = 0; dropZone.classList.remove("is-over"); }
});
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove("is-over");
  choose(event.dataTransfer.files);
});

$("link-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (postingLink) return;
  const shareText = $("share-text").value.trim();
  if (!shareText) { $("share-text").focus(); return; }
  postingLink = true;
  controls();
  message($("link-message"), "正在提交…");
  try {
    await api("/api/submissions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ share_text: shareText })
    });
    rememberActivity("已接收抖音链接", "网页投递");
    if ($("share-text").value.trim() === shareText) $("share-text").value = "";
    message($("link-message"), "链接已接收，可在最近任务中查看。");
    await refreshTasks();
  } catch (error) {
    message($("link-message"), error.message, true);
  } finally {
    postingLink = false;
    controls();
  }
});

function element(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function setupSubmissionPanel() {
  const panel = $("submission-panel");
  const opener = $("open-submission");
  const search = $("submission-search");
  const choices = [...$("submission-commands").querySelectorAll("[data-command]")];
  let visible = choices;
  let selected = 0;
  let previousFocus = opener;

  function highlight(index) {
    selected = index;
    for (const option of choices) option.setAttribute("aria-selected", String(option === visible[index]));
    if (visible[index]) search.setAttribute("aria-activedescendant", visible[index].id);
    else search.removeAttribute("aria-activedescendant");
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    const hasLink = /https?:\/\//i.test(query);
    for (const option of choices) {
      option.hidden = hasLink ? option.dataset.command !== "link" :
        !query.split(/\s+/).every(word => option.dataset.keywords.includes(word));
    }
    visible = choices.filter(option => !option.hidden);
    $("submission-empty").hidden = visible.length > 0;
    search.setAttribute("aria-expanded", String(visible.length > 0));
    highlight(0);
  }

  function show(mode = "menu") {
    const menu = mode === "menu";
    $("submission-menu").hidden = !menu;
    $("submission-forms").hidden = menu;
    $("submission-back").hidden = menu;
    $("submission-title").textContent = menu ? "快捷操作" : "新建投递";
    $("submission-upload").hidden = mode !== "upload";
    $("submission-link").hidden = mode !== "link";
    if (menu) {
      filter();
      search.focus();
    } else if (mode === "link") {
      if (/https?:\/\//i.test(search.value)) $("share-text").value = search.value;
      $("share-text").focus();
    } else {
      ($("choose-file").disabled ? $("submission-back") : $("choose-file")).focus();
    }
    panel.scrollTop = 0;
  }

  function open() {
    if (panel.open) return;
    previousFocus = document.activeElement;
    search.value = "";
    panel.showModal();
    show();
  }

  function select(option) {
    const command = option?.dataset.command;
    if (!command) return;
    if (command === "link" || command === "upload") {
      show(command);
      return;
    }
    panel.close(command);
    const target = $(command);
    target.focus({ preventScroll: true });
    target.scrollIntoView();
  }

  if (/Mac|iPhone|iPad/.test(navigator.userAgent)) $("submission-key").textContent = "⌘ K";
  opener.addEventListener("click", open);
  $("submission-close").addEventListener("click", () => panel.close());
  $("submission-back").addEventListener("click", () => show());
  search.addEventListener("input", filter);
  search.addEventListener("keydown", event => {
    if (event.isComposing || !visible.length) return;
    if (event.key === "Enter") {
      event.preventDefault();
      select(visible[selected]);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const step = event.key === "ArrowUp" ? -1 : 1;
      highlight((selected + step + visible.length) % visible.length);
      visible[selected].scrollIntoView({ block: "nearest" });
    }
  });
  $("submission-commands").addEventListener("click", event => select(event.target.closest("[data-command]")));
  panel.addEventListener("click", event => { if (event.target === panel) panel.close(); });
  panel.addEventListener("close", () => {
    if (!panel.returnValue) previousFocus?.focus({ preventScroll: true });
    panel.returnValue = "";
  });
  document.addEventListener("keydown", event => {
    if (event.key.toLowerCase() !== "k" || (!event.ctrlKey && !event.metaKey) || event.altKey || event.repeat) return;
    if (document.querySelector("dialog[open]")) return;
    event.preventDefault();
    open();
  });
}

function goalEvidenceTopics(evidence) {
  const grouped = new Map();
  for (const record of evidence) {
    const records = grouped.get(record.topic) || [];
    records.push(record);
    grouped.set(record.topic, records);
  }
  const topics = element("ul", "goal-evidence-topics");
  for (const [topic, records] of grouped) {
    const item = element("li", "");
    const detail = element("details", "goal-evidence-topic");
    const summary = element("summary", "");
    const correct = records.filter(record => record.correct).length;
    summary.append(element("strong", "", topic),
      element("span", "goal-evidence-count", `答对 ${correct} 次 · 待复习 ${records.length - correct} 次`));
    const attempts = element("ul", "goal-evidence-attempts");
    for (const record of records) {
      const attempt = element("li", "goal-evidence-attempt");
      const { start, end, quote } = record.evidence;
      const date = new Date(record.answered_at);
      const metadata = [
        record.correct ? "答对" : "待复习",
        `原片 ${start}–${end} 秒`,
        date.toLocaleDateString("zh-CN")
      ];
      const source = localLink(`/notes/${encodeURIComponent(record.task_id)}/#reading-feedback`, record.note_title);
      attempt.append(element("p", "goal-evidence-count", metadata.join(" · ")));
      if (source) attempt.append(source);
      attempt.append(element("blockquote", "", quote));
      attempts.append(attempt);
    }
    detail.append(summary, attempts);
    item.append(detail);
    topics.append(item);
  }
  return topics;
}

function goalEvidencePanel(goalId, expanded) {
  const panel = element("details", "goal-evidence");
  panel.dataset.evidenceGoal = goalId;
  const status = element("p", "goal-evidence-status");
  status.setAttribute("role", "status");
  const retry = element("button", "text-btn", "重试读取");
  retry.type = "button";
  retry.hidden = true;
  const content = element("div", "");
  panel.append(element("summary", "", "掌握证据"), status, retry, content);
  let pending = false;
  async function load() {
    if (!panel.isConnected || !panel.open || pending) return;
    pending = true;
    retry.hidden = true;
    message(status, "正在读取答题记录…");
    try {
      const result = await api("/api/goals/" + encodeURIComponent(goalId) + "/evidence");
      const evidence = result?.evidence;
      if (!Array.isArray(evidence)) throw new Error("无法读取工作台返回的答题记录。");
      content.replaceChildren();
      if (evidence.length) content.append(goalEvidenceTopics(evidence));
      const summary = evidence.length === 100 ? "显示最近 100 条答题记录。" : "";
      message(status, evidence.length ? summary : "还没有答题记录。在相关阅读笔记中完成自测后，这里会显示证据。");
    } catch (error) {
      message(status, error.message, true);
      retry.hidden = false;
    } finally {
      pending = false;
    }
  }
  panel.addEventListener("toggle", load);
  retry.addEventListener("click", load);
  panel.open = expanded;
  return panel;
}

function renderGoals() {
  const list = $("goal-list");
  const expanded = new Set([...list.querySelectorAll("details[data-evidence-goal][open]")].map(panel => panel.dataset.evidenceGoal));
  list.replaceChildren(...goals.map(goal => {
    const row = element("li", "task");
    const details = element("div", "task-details");
    details.append(element("h3", "task-title", goal.title));
    if (goal.context) details.append(element("p", "goal-description", goal.context));
    if (goal.plan) {
      const saved = element("details", "saved-plan");
      saved.append(element("summary", "", "已确认的计划"), planBody(goal.plan));
      details.append(saved);
    }
    const state = element("span", goal.active ? "status is-done" : "status", goal.active ? "进行中" : "已暂停");
    const actions = element("div", "task-actions");
    for (const [action, label] of [["interview", "目标对话"], ["edit", "编辑"], ["toggle", goal.active ? "暂停" : "恢复"]]) {
      const button = element("button", "text-btn", label);
      button.type = "button";
      button.dataset.goal = goal.id;
      button.dataset.action = action;
      button.setAttribute("aria-label", label + "目标「" + goal.title + "」");
      actions.append(button);
    }
    row.append(details, state, actions, goalEvidencePanel(goal.id, expanded.has(goal.id)));
    return row;
  }));
  message($("goals-notice"), goals.length ? "" : "还没有目标，可以先记下一个想持续关注的方向。");
  $("reload-goals").hidden = true;
  controls();
}

function planBody(plan) {
  const body = element("div", "plan-body");
  body.append(element("h4", "", plan.title), element("p", "", "预期结果：" + plan.outcome));
  const stages = element("ol", "plan-stages");
  for (const stage of plan.stages) {
    const item = element("li", "");
    item.append(element("strong", "", stage.title), element("p", "", stage.approach),
      element("p", "plan-detail", "完成标志：" + stage.done_when));
    stages.append(item);
  }
  body.append(stages);
  for (const [field, label] of [["context", "当前背景"], ["experience", "已有经验"], ["interests", "想补的知识"]]) {
    if (plan[field]) body.append(element("p", "plan-detail", label + "：" + plan[field]));
  }
  return body;
}

function rememberDraft() {
  if (!interviewGoal) return;
  const text = $("interview-text").value;
  if (text) interviewDrafts.set(interviewGoal.id, text);
  else interviewDrafts.delete(interviewGoal.id);
  try {
    const key = "workbench.goal-draft." + interviewGoal.id;
    if (text) sessionStorage.setItem(key, text);
    else sessionStorage.removeItem(key);
  } catch { /* Keep the draft in memory if this browser disallows session storage. */ }
}

function showInterview() {
  const state = interview?.status;
  const messages = interview?.messages || [];
  const lastQuestion = state === "question" ? messages.findLast(entry => entry.role === "agent") : null;
  const plan = state === "proposal" ? interview.proposal : state === "confirmed" ? interviewGoal.plan : null;
  $("interview-title").textContent = "目标对话 · " + interviewGoal.title;
  $("interview-question").hidden = !lastQuestion;
  $("interview-prompt").textContent = lastQuestion?.text || "";
  message($("interview-suggestion"), lastQuestion?.suggestion ? "回答思路：" + lastQuestion.suggestion : "");
  const history = messages.filter(entry => entry !== lastQuestion);
  $("interview-history").hidden = !history.length;
  $("interview-messages").replaceChildren(...history.map(entry =>
    element("li", "", (entry.role === "user" ? "你：" : "Agent：") + entry.text)));
  $("interview-plan").hidden = !plan;
  $("interview-plan").replaceChildren(...(plan ? [
    element("h4", "", state === "confirmed" ? "已确认的计划" : "待确认的计划"), planBody(plan)
  ] : []));
  $("interview-form").hidden = !["question", "proposal", "confirmed"].includes(state);
  $("interview-label").textContent = state === "question" ? "你的回答" : "希望怎样调整这份计划？";
  $("interview-submit").textContent = state === "question" ? "提交回答" : "提交修改意见";
  $("interview-submit").className = "btn " + (state === "proposal" ? "secondary" : "primary");
  $("interview-propose").hidden = state !== "question";
  $("interview-confirm").hidden = state !== "proposal";
  controls();
}

function receiveInterview(data) {
  if (data?.goal?.id !== interviewGoal.id || !Number.isInteger(data?.interview?.revision) ||
      !["new", "question", "proposal", "confirmed"].includes(data.interview.status)) {
    throw new Error("工作台没有返回可读取的目标对话。");
  }
  interviewGoal = data.goal;
  interview = data.interview;
  ++goalsSequence;
  goals = goals.map(goal => goal.id === interviewGoal.id ? interviewGoal : goal);
  renderGoals();
  showInterview();
}

async function runInterview(action) {
  if (!interviewGoal || interviewBusy) return;
  const input = $("interview-text");
  const text = input.value.trim();
  const sendsText = action === "answer" || action === "revise";
  if (sendsText && !text) {
    message($("interview-status"), action === "answer" ? "先写下你的回答。" : "先写下想调整的地方。", true);
    input.focus();
    return;
  }
  if (text && (action === "plan" || action === "confirm")) {
    message($("interview-status"), "你还有未发送的文字，请先提交或清空后再继续。", true);
    input.focus();
    return;
  }
  const path = "/api/goals/" + encodeURIComponent(interviewGoal.id) + "/interview";
  interviewBusy = true;
  controls();
  $("reload-interview").hidden = true;
  const advance = async (operation) => {
    message($("interview-status"), operation === "confirm" ? "正在保存计划…" : "Agent 正在整理这轮对话…");
    return api(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: operation, revision: interview.revision, ...(sendsText ? { text } : {}) }) });
  };
  try {
    if (!action) {
      message($("interview-status"), "正在读取对话…");
      receiveInterview(await api(path));
      if (interview.status === "new") receiveInterview(await advance("start"));
    } else {
      receiveInterview(await advance(action));
      if (sendsText) { input.value = ""; rememberDraft(); }
    }
    const status = interview.status === "confirmed" ? "计划已确认并保存。" : "";
    message($("interview-status"), status);
  } catch (error) {
    let notice = error.message;
    if (error.status === 409) {
      try {
        receiveInterview(await api(path));
        notice = "对话已更新。请核对最新的问题或计划后再提交。";
      } catch { notice = "对话已更新，请重新读取后再提交。"; }
    }
    if (input.value.trim()) notice += " 你输入的文字仍在。";
    message($("interview-status"), notice, true);
    $("reload-interview").hidden = false;
  } finally {
    interviewBusy = false;
    controls();
  }
}

function openInterview(goal) {
  interviewGoal = goal;
  interview = null;
  let draft = interviewDrafts.get(goal.id) || "";
  try { draft = sessionStorage.getItem("workbench.goal-draft." + goal.id) ?? draft; } catch { /* In-memory draft is available. */ }
  $("interview-text").value = draft;
  $("interview-history").open = false;
  $("goal-interview").hidden = false;
  message($("goal-message"), "");
  showInterview();
  $("interview-title").focus();
  runInterview();
}

$("interview-text").addEventListener("input", rememberDraft);
$("interview-form").addEventListener("submit", event => {
  event.preventDefault();
  runInterview(interview?.status === "question" ? "answer" : "revise");
});
$("interview-propose").addEventListener("click", () => runInterview("plan"));
$("interview-confirm").addEventListener("click", () => runInterview("confirm"));
$("reload-interview").addEventListener("click", () => runInterview());
$("close-interview").addEventListener("click", () => {
  const id = interviewGoal.id;
  rememberDraft();
  interviewGoal = interview = null;
  $("goal-interview").hidden = true;
  controls();
  [...$("goal-list").querySelectorAll("[data-action=interview]")].find(button => button.dataset.goal === id)?.focus();
});

async function loadGoals() {
  const sequence = ++goalsSequence;
  try {
    const data = await api("/api/goals");
    if (sequence !== goalsSequence) return;
    if (!Array.isArray(data?.goals)) throw new Error("目标列表暂时无法读取。");
    goals = data.goals;
    goalsLoaded = true;
    renderGoals();
  } catch (error) {
    if (sequence !== goalsSequence) return;
    message($("goals-notice"), error.message, true);
    $("reload-goals").hidden = false;
  }
}

const goalFieldNames = ["title", "context", "experience", "interests"];
function openGoalEditor(goal = null) {
  editingGoal = goal;
  $("goal-editor-title").textContent = goal ? "编辑目标" : "新增目标";
  $("goal-profile-fields").hidden = !goal;
  $("save-goal").textContent = goal ? "保存目标" : "创建目标，开始对话";
  for (const name of goalFieldNames) $("goal-" + name).value = goal?.[name] ?? "";
  $("goal-form").hidden = false;
  $("new-goal").setAttribute("aria-expanded", String(!goal));
  message($("goal-message"), "");
  controls();
  $("goal-title").focus();
}

function closeGoalEditor() {
  const id = editingGoal?.id;
  editingGoal = null;
  $("goal-form").hidden = true;
  $("new-goal").setAttribute("aria-expanded", "false");
  controls();
  const previous = [...$("goal-list").querySelectorAll("[data-action=edit]")].find(button => button.dataset.goal === id);
  (previous || $("new-goal")).focus({ preventScroll: true });
}

async function saveGoal(fields, id) {
  ++goalsSequence;
  savingGoal = true;
  controls();
  message($("goal-message"), "正在保存…");
  try {
    const data = await api(id ? "/api/goals/" + encodeURIComponent(id) : "/api/goals", {
      method: id ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields)
    });
    const goal = data?.goal;
    if (!goal?.id) throw new Error("工作台没有返回已保存的目标。");
    goals = [goal, ...goals.filter(item => item.id !== goal.id)];
    renderGoals();
    message($("goal-message"), "目标已保存。");
    return goal;
  } catch (error) {
    message($("goal-message"), error.message, true);
    return false;
  } finally {
    savingGoal = false;
    controls();
  }
}

$("new-goal").addEventListener("click", () => openGoalEditor());
$("cancel-goal").addEventListener("click", () => {
  closeGoalEditor();
  message($("goal-message"), "");
});
$("reload-goals").addEventListener("click", loadGoals);
$("goal-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (savingGoal) return;
  if (!$("goal-title").value.trim()) {
    message($("goal-message"), "请填写目标名称。", true);
    $("goal-title").focus();
    return;
  }
  const fields = {};
  for (const name of editingGoal ? goalFieldNames : ["title"]) {
    const value = $("goal-" + name).value.trim();
    if (!editingGoal || value !== (editingGoal[name] ?? "")) fields[name] = value;
  }
  if (!Object.keys(fields).length) { closeGoalEditor(); return; }
  const created = !editingGoal;
  const goal = await saveGoal(fields, editingGoal?.id);
  if (goal) {
    closeGoalEditor();
    if (created) openInterview(goal);
  }
});
$("goal-list").addEventListener("click", async event => {
  const button = event.target.closest("button[data-goal]");
  if (!button || button.disabled || savingGoal) return;
  const goal = goals.find(item => item.id === button.dataset.goal);
  if (!goal) return;
  if (button.dataset.action === "interview") {
    openInterview(goal);
  } else if (button.dataset.action === "edit") {
    openGoalEditor(goal);
  } else if (await saveGoal({ active: !goal.active }, goal.id)) {
    message($("goal-message"), goal.active ? "目标已暂停。" : "目标已恢复。");
    [...$("goal-list").querySelectorAll("[data-action=toggle]")].find(item => item.dataset.goal === goal.id)?.focus({ preventScroll: true });
  }
});

function localLink(url, title) {
  if (!url) return null;
  try {
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin || !["http:", "https:"].includes(target.protocol)) return null;
    const link = element("a", "action-link", title);
    link.href = target.href;
    return link;
  } catch { return null; }
}

function taskMeta(task) {
  const parts = [];
  if (task.source?.platform === "upload") parts.push("上传视频");
  if (task.source?.platform === "douyin") parts.push("抖音原作");
  const seconds = task.source?.duration_seconds;
  if (Number.isFinite(seconds) && seconds > 0) {
    parts.push(`${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`);
  }
  if (Number.isFinite(task.created_at) && task.created_at > 0) {
    const date = new Date(task.created_at < 1e12 ? task.created_at * 1000 : task.created_at);
    if (!Number.isNaN(date.getTime())) {
      parts.push(date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }));
    }
  }
  return parts.join(" · ");
}

function awaitingUploadNote(task) {
  return task.source?.platform === "upload" && task.status === "ready" && !task.error;
}

function isTaskRunning(task) {
  return awaitingUploadNote(task) || ["queued", "transcribing", "summarizing"].includes(task.status);
}

function isTaskPending(task) {
  return task.status === "failed" || (task.status === "ready" && !awaitingUploadNote(task));
}

function taskTitle(task) {
  return task.source?.title || task.label || (task.source?.platform === "upload" ? "上传的视频" : "视频投递");
}

function renderTask(task, scope) {
  const row = element("li", "task");
  const details = element("div", "task-details");
  details.append(element("h3", "task-title", taskTitle(task)));
  const meta = taskMeta(task);
  if (meta) details.append(element("p", "task-meta", meta));
  if (task.error?.message) details.append(element("p", "task-error", task.error.message));
  const summaryFailure = /summar|摘要|笔记/i.test(task.error?.stage || "");
  const waitingForNote = awaitingUploadNote(task);
  const canSummarize = (task.status === "ready" && !waitingForNote) || (task.status === "failed" && summaryFailure);
  const stateClass = task.status === "failed" || (task.status === "ready" && summaryFailure) ? "is-failed" :
    isTaskRunning(task) ? "is-active" :
    ["ready", "complete"].includes(task.status) ? "is-done" : "";
  const label = task.status === "ready" && summaryFailure ? "笔记生成失败" :
    waitingForNote ? "等待生成笔记" : statuses[task.status] || "状态待更新";
  const state = element("span", "status " + stateClass, label);
  const actions = element("div", "task-actions");
  let homePrivacy;
  for (const link of [localLink(task.transcript_url, "查看时间稿"), localLink(task.reading_url, "阅读笔记")]) {
    if (link) actions.append(link);
  }
  if (canSummarize || task.status === "failed") {
    const button = element("button", "text-btn",
      canSummarize ? (summaryFailure ? "重新生成笔记" : "生成笔记") : "重试");
    button.type = "button";
    button.dataset.task = task.task_id;
    button.dataset.action = canSummarize ? "summarize" : "retry";
    button.disabled = pendingActions.has(task.task_id);
    actions.append(button);
    if (canSummarize) {
      const privacy = element("span", "privacy-note", task.source?.platform === "upload"
        ? "模型会整理时间稿，视频保留在电脑上。" : "模型会整理时间稿。");
      privacy.id = "summary-notice-" + (scope === "history" ? "" : scope + "-") + task.task_id;
      button.setAttribute("aria-describedby", privacy.id);
      if (scope === "history") actions.append(privacy);
      else homePrivacy = privacy;
    }
  }
  row.append(details, state, actions);
  if (homePrivacy) row.append(homePrivacy);
  return row;
}

function rememberActivity(title, detail) {
  recentActions.unshift({ title, detail, time: Date.now() });
  if (recentActions.length > 30) recentActions.pop();
  renderTodayActivity();
}

function activityTimestamp(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const time = new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp);
  return Number.isNaN(time.getTime()) ? null : time;
}

function renderTodayActivity() {
  const now = new Date();
  $("home-date").textContent = homeDate.format(now);
  const today = homeDay.format(now);
  const activity = [...recentActions, ...(wechatActivity || [])].flatMap(event => {
    const time = activityTimestamp(event.time);
    return time && homeDay.format(time) === today ? [{ ...event, time }] : [];
  }).sort((a, b) => b.time - a.time).slice(0, 6);
  $("today-activity").replaceChildren(...activity.map(event => {
    const item = element("li", "home-activity-entry");
    const marker = element("span", "home-activity-icon", "✓");
    marker.setAttribute("aria-hidden", "true");
    const detail = element("div", "home-activity-text");
    detail.append(element("strong", "", event.title), element("small", "", event.detail));
    const time = element("time", "", homeTime.format(event.time));
    time.dateTime = event.time.toISOString();
    item.append(marker, detail, time);
    return item;
  }));
  message($("activity-notice"), wechatActivityUnavailable ? "暂时无法读取微信动态。" :
    activity.length ? "" : wechatActivity ? "今天暂无活动记录。" : "正在读取今日活动…");
}

function updateWechatActivity(data) {
  wechatActivityUnavailable = !data.available;
  wechatActivity = (data.available ? data.entries : []).flatMap(entry => {
    const records = [];
    if (entry.receivedAt) records.push({ title: "收到微信消息", detail: "微信会话", time: entry.receivedAt });
    if (entry.replyAt) records.push({ title: "通过微信发出回复", detail: "微信会话", time: entry.replyAt });
    return records;
  });
  renderTodayActivity();
}

function renderDashboard() {
  const total = tasks.length;
  const pending = tasks.filter(isTaskPending).length;
  const running = tasks.filter(isTaskRunning).length;
  const done = tasks.filter(task => task.status === "complete").length;
  const metrics = [["投递", total], ["待处理", pending], ["正在运行", running], ["已完成", done]];
  $("dashboard-content").hidden = !total;
  message($("dashboard-notice"), total ? "" : "收到投递后，会在这里显示任务统计。");
  $("dashboard-metrics").replaceChildren(...metrics.map(([label, value]) => {
    const card = element("div", "dashboard-metric");
    card.append(element("dt", "", label), element("dd", "", String(value)));
    return card;
  }));
  const counts = chartMode === "sources" ? [
    ["抖音原作", tasks.filter(task => task.source?.platform === "douyin").length],
    ["本地视频", tasks.filter(task => task.source?.platform === "upload").length],
    ["其他或待识别", tasks.filter(task => !["douyin", "upload"].includes(task.source?.platform)).length],
  ] : [["待处理", pending], ["正在运行", running], ["已完成", done], ["其他状态", total - pending - running - done]];
  $("dashboard-bars").replaceChildren(...counts.map(([label, value]) => {
    const item = element("li", "dashboard-bar");
    const bar = element("meter", "", "");
    bar.max = total || 1;
    bar.value = value;
    bar.setAttribute("aria-label", label);
    bar.setAttribute("aria-valuetext", `${value} 项，共 ${total} 项`);
    item.append(element("span", "", label), bar, element("strong", "", String(value)));
    return item;
  }));
}

function renderQueue(id, rows, empty, restoreFocus) {
  const list = $(id);
  const visibleRows = id === "tasks" ? rows : rows.slice(0, 3);
  list.replaceChildren(...visibleRows.map(task => renderTask(task, taskQueues[id])));
  if (id !== "tasks") {
    const scope = taskQueues[id];
    $(scope + "-count").textContent = rows.length;
    message($(scope + "-notice"), rows.length ? "" : empty);
  }
  if (restoreFocus?.id === id) {
    const candidates = Array.from(list.querySelectorAll("button[data-task]"));
    const target = candidates.find(button => button.dataset.task === restoreFocus.task && button.dataset.action === restoreFocus.action);
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else if (restoreFocus.pending) $(id === "tasks" ? "history" : "home-queues").focus({ preventScroll: true });
  }
}

function renderTasks() {
  const signature = JSON.stringify([tasks, [...pendingActions], homeDay.format(new Date())]);
  if (signature === lastList) return;
  lastList = signature;
  const active = document.activeElement;
  const focusedAction = active?.closest("button[data-task]");
  const focusKey = focusedAction && {
    id: focusedAction.closest("ul")?.id, task: focusedAction.dataset.task,
    action: focusedAction.dataset.action, pending: pendingActions.has(focusedAction.dataset.task),
  };
  renderQueue("pending-tasks", tasks.filter(isTaskPending), "当前没有待处理的任务。", focusKey);
  renderQueue("running-tasks", tasks.filter(isTaskRunning), "当前没有正在运行的任务。", focusKey);
  renderQueue("tasks", tasks, "", focusKey);
  renderDashboard();
  renderTodayActivity();
}

async function runTaskAction(event) {
  const button = event.target.closest("button[data-task]");
  if (!button || button.disabled) return;
  const notice = $(event.currentTarget.id === "tasks" ? "history-notice" : "overview-status");
  const id = button.dataset.task;
  const action = button.dataset.action;
  if (pendingActions.has(id)) return;
  message(notice, "");
  pendingActions.add(id);
  renderTasks();
  try {
    await api(`/api/tasks/${encodeURIComponent(id)}/${action}`, { method: "POST" });
    rememberActivity(action === "retry" ? "已重试投递" : "已请求生成笔记", taskTitle(tasks.find(task => task.task_id === id) || {}));
    await refreshTasks();
  } catch (error) {
    message(notice, error.message, true);
  } finally {
    pendingActions.delete(id);
    renderTasks();
  }
}

for (const id of Object.keys(taskQueues)) $(id).addEventListener("click", runTaskAction);
$("dashboard").addEventListener("click", event => {
  const button = event.target.closest("button[data-chart]");
  if (!button || button.dataset.chart === chartMode) return;
  chartMode = button.dataset.chart;
  for (const tab of $("dashboard").querySelectorAll("button[data-chart]")) tab.setAttribute("aria-pressed", String(tab === button));
  renderDashboard();
});

function scheduleRefresh() {
  clearTimeout(timer);
  if (document.hidden) return;
  const active = tasks.some(isTaskRunning);
  timer = setTimeout(refreshTasks, active ? 2400 : 16000);
}

async function refreshTasks() {
  clearTimeout(timer);
  const sequence = ++refreshSequence;
  $("refresh").disabled = true;
  try {
    const data = await api("/api/tasks");
    if (sequence !== refreshSequence) return;
    if (!Array.isArray(data?.tasks)) throw new Error("任务列表暂时无法读取，请刷新重试。");
    tasks = data.tasks;
    renderTasks();
    message($("overview-status"), "");
    message($("history-notice"), tasks.length ? "" : "还没有投递记录。上传视频或粘贴抖音链接后，任务会显示在这里。");
  } catch (error) {
    if (sequence === refreshSequence) {
      message($("history-notice"), error.message, true);
      message($("overview-status"), error.message, true);
      if (!lastList) for (const id of ["pending-notice", "running-notice", "dashboard-notice"]) message($(id), "任务暂不可用。");
    }
  } finally {
    if (sequence === refreshSequence) {
      $("refresh").disabled = false;
      scheduleRefresh();
    }
  }
}

$("refresh").addEventListener("click", refreshTasks);
document.addEventListener("visibilitychange", () => document.hidden ? clearTimeout(timer) : refreshTasks());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && $("goal-form").hidden && !savingGoal) loadGoals();
});
loadGoals();
refreshTasks();
setupSubmissionPanel();
renderTodayActivity();

function enableWechatPanelDrag(panel, handle) {
  const compact = window.matchMedia("(max-width: 46rem)");
  const viewportMargin = 8;
  let drag;

  function position(left, top) {
    const { clientWidth, clientHeight } = document.documentElement;
    const { width, height } = panel.getBoundingClientRect();
    const maxLeft = Math.max(viewportMargin, clientWidth - width - viewportMargin);
    const maxTop = Math.max(viewportMargin, clientHeight - height - viewportMargin);
    panel.style.left = Math.round(Math.min(Math.max(left, viewportMargin), maxLeft)) + "px";
    panel.style.top = Math.round(Math.min(Math.max(top, viewportMargin), maxTop)) + "px";
    panel.style.right = "auto";
  }

  function keepInView() {
    if (compact.matches) {
      for (const side of ["left", "top", "right"]) panel.style.removeProperty(side);
      return;
    }
    if (!panel.open || !panel.style.left) return;
    const { left, top } = panel.getBoundingClientRect();
    position(left, top);
  }

  handle.addEventListener("pointerdown", event => {
    if (compact.matches || drag || !event.isPrimary || event.button !== 0 || event.target.closest("button")) return;
    const { left, top } = panel.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX - left, y: event.clientY - top };
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("is-dragging");
    event.preventDefault();
  });
  handle.addEventListener("pointermove", event => {
    if (!compact.matches && drag?.id === event.pointerId) position(event.clientX - drag.x, event.clientY - drag.y);
  });
  handle.addEventListener("lostpointercapture", event => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    handle.classList.remove("is-dragging");
  });
  window.addEventListener("resize", keepInView);
  if ("ResizeObserver" in window) new ResizeObserver(keepInView).observe(panel);
}

function setupWechatPanel() {
  const bell = $("wechat-bell");
  const panel = $("wechat-panel");
  const badge = $("wechat-unread");
  const list = $("wechat-entries");
  const scroll = $("wechat-scroll");
  const title = $("wechat-title");
  const endpoint = "/api/wechat/conversation";
  const avatarUrl = "/api/wechat/avatar";
  const settingsButton = $("wechat-settings-toggle");
  const settings = $("wechat-settings");
  const capabilityList = $("wechat-capability-list");
  const capabilitySwitches = [...capabilityList.querySelectorAll('input[role="switch"]')];
  const settingsStatus = $("wechat-settings-status");
  const settingsRetry = $("wechat-settings-retry");
  const capabilitiesUrl = "/api/wechat/capabilities";
  const eventLabels = { agent: "Agent", decision: "任务判断", tool: "工具", handoff: "交接", delivery: "发送", error: "错误" };
  const stateLabels = { new: "已接收", tracking: "处理中", assistant_running: "正在执行",
    pending: "等待发送", undelivered: "未送达" };
  const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const clockFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const weekdayFormat = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });
  const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });
  const chatInterval = 5 * 60_000;
  let pollTimer;
  let activeRequest;
  let activityVersion;
  let signature = "";
  let jumpToLatest = false;
  let updatingCapabilities = false;
  let capabilities;

  async function syncCapabilities(control) {
    if (updatingCapabilities) return;
    const saving = Boolean(control);
    const changed = saving && { [control.name]: control.checked };
    const hadFocus = saving && document.activeElement === control;
    updatingCapabilities = true;
    capabilityList.disabled = true;
    settingsRetry.hidden = true;
    message(settingsStatus, saving ? "正在保存设置…" : "正在读取设置…");
    try {
      const request = saving ? { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changed) } : undefined;
      const result = await api(capabilitiesUrl, request);
      if (!capabilitySwitches.every(input => typeof result?.[input.name] === "boolean")) throw new Error("返回的设置不完整。");
      capabilities = result;
      const label = saving && $(control.getAttribute("aria-labelledby")).textContent;
      message(settingsStatus, saving ? `已${capabilities[control.name] ? "开启" : "关闭"}「${label}」。` : "");
    } catch (failure) {
      if (!saving) capabilities = undefined;
      settingsRetry.hidden = false;
      message(settingsStatus, (saving ? "保存设置失败。" : "读取设置失败。") + " " + failure.message, true);
    } finally {
      for (const input of capabilitySwitches) input.checked = capabilities?.[input.name] === true;
      capabilityList.disabled = !capabilities;
      updatingCapabilities = false;
      if (hadFocus && !settings.hidden && panel.open && document.activeElement === document.body) control.focus({ preventScroll: true });
    }
  }

  function showSettings(open) {
    settings.hidden = !open;
    scroll.hidden = open;
    settingsButton.setAttribute("aria-expanded", String(open));
    if (open) {
      capabilityList.scrollTop = 0;
      syncCapabilities();
    }
    refresh();
  }

  function setBadge(snapshot) {
    if (typeof snapshot?.available !== "boolean" || !Number.isSafeInteger(snapshot.unread) || snapshot.unread < 0) {
      throw new Error("暂时无法读取微信会话。");
    }
    const count = snapshot.available ? snapshot.unread : 0;
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : "";
    bell.title = count ? `微信会话，${count} 条未读` : "微信会话";
    bell.setAttribute("aria-label", bell.title);
  }

  function messageTime(timestamp) {
    return activityTimestamp(timestamp)?.getTime() ?? null;
  }

  function timeNode(date, label) {
    const time = element("time", "", label);
    time.dateTime = date.toISOString();
    return time;
  }

  function localDay(date) {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
  }

  function divider(date, today) {
    const stamp = element("div", "wechat-time-divider");
    if (!date) {
      stamp.classList.add("wechat-time-divider--unknown");
      stamp.textContent = "早期消息 · 时间未记录";
      return stamp;
    }
    const daysAgo = today - localDay(date);
    const clock = clockFormat.format(date);
    const prefix = daysAgo === 0 ? "" : daysAgo === 1 ? "昨天" : daysAgo > 1 && daysAgo <= 7 ? weekdayFormat.format(date) : dateFormat.format(date);
    stamp.append(timeNode(date, [prefix, clock].filter(Boolean).join(" ")));
    return stamp;
  }

  function timeline(entries) {
    const messages = [];
    let anchor = -Infinity;
    for (const entry of entries) {
      const received = messageTime(entry.receivedAt);
      const receipt = messageTime(entry.receiptAt);
      const reply = messageTime(entry.replyAt);
      const hasReceipt = entry.receipt && entry.receipt !== entry.reply;
      anchor = received ?? anchor;
      messages.push({ entry, kind: "owner", body: entry.text || "微信投递", at: received, orderTime: anchor });
      if (hasReceipt) messages.push({ entry, kind: "receipt", body: entry.receipt, at: receipt,
        orderTime: receipt ?? anchor, status: entry.receiptState, trace: !entry.reply });
      if (entry.reply) messages.push({ entry, kind: "reply", body: entry.reply, at: reply,
        orderTime: reply ?? Math.max(anchor, receipt ?? anchor), status: entry.replyState, trace: true });
      else if (!hasReceipt && entry.events?.length) messages.push({ entry, kind: "trace", at: null, orderTime: anchor, trace: true });
    }
    return messages.sort((a, b) => a.orderTime - b.orderTime || a.entry.ticket - b.entry.ticket);
  }

  function traceFor(events, expanded) {
    const details = element("details", "wechat-trace");
    details.open = expanded;
    const list = element("ol", "wechat-events");
    for (const event of events) {
      const item = element("li", "");
      const meta = element("div", "wechat-meta", eventLabels[event.type] || "状态");
      const time = messageTime(event.time);
      if (time !== null) meta.append(timeNode(new Date(time), timeFormat.format(time)));
      item.append(meta, element("strong", "wechat-event-label", event.label));
      if (event.detail) item.append(element("p", "wechat-event-detail", event.detail));
      list.append(item);
    }
    details.append(element("summary", "", "处理记录"), list);
    return details;
  }

  function replyBubble(body) {
    const bubble = element("p", "wechat-reply", body);
    const marker = "\n\n来源\n";
    const markerIndex = body.lastIndexOf(marker);
    if (markerIndex === -1) return bubble;
    const start = markerIndex + marker.length;
    const sources = body.slice(start).split("\n");
    if (sources.length > 3) return bubble;
    bubble.textContent = body.slice(0, start);
    for (const [index, source] of sources.entries()) {
      if (index) bubble.append("\n");
      if (/^https?:\/\/[^\s]+$/i.test(source) && !source.includes("〔已隐藏〕") && URL.canParse(source)) {
        const url = new URL(source);
        if (!url.username && !url.password) {
          const link = element("a", "", source);
          link.href = url.href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          bubble.append(link);
          continue;
        }
      }
      bubble.append(source);
    }
    return bubble;
  }

  function renderMessage(message, expanded, appearance) {
    const { entry, kind, body, status, trace } = message;
    const owner = kind === "owner";
    const side = owner ? "owner" : kind === "trace" ? "trace" : "workbench";
    const row = element("li", "wechat-entry wechat-entry--" + side);
    row.dataset.ticket = entry.ticket;
    row.dataset.messageId = entry.ticket + ":" + kind;
    const content = element("div", "wechat-message");
    content.setAttribute("role", "group");
    content.setAttribute("aria-label", owner ? appearance?.ownerName || "你" : "工作台");
    if (body) content.append(kind === "reply" ? replyBubble(body) : element("p", owner ? "wechat-text" : "wechat-reply", body));
    if (status === "pending" || status === "undelivered") content.append(element("span", "wechat-meta", stateLabels[status]));
    if (trace && entry.events?.length) {
      if (kind === "trace" && ["new", "tracking", "assistant_running"].includes(entry.state)) {
        content.append(element("span", "wechat-meta", stateLabels[entry.state]));
      }
      content.append(traceFor(entry.events, expanded));
    }
    row.append(content);
    if (kind !== "trace") {
      const avatar = element("span", "wechat-avatar wechat-avatar--" + side, owner ? "" : "C");
      avatar.setAttribute("aria-hidden", "true");
      if (!owner && appearance?.hasAvatar) {
        const image = element("img", "");
        image.alt = "";
        image.src = avatarUrl;
        image.addEventListener("error", () => image.remove(), { once: true });
        if (appearance.avatarCredit) avatar.title = appearance.avatarCredit;
        avatar.append(image);
      }
      if (owner) row.append(avatar);
      else row.prepend(avatar);
    }
    return row;
  }

  function renderEntries(entries, appearance) {
    const today = localDay(new Date());
    const next = today + ":" + JSON.stringify([entries, appearance]);
    const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 40;
    if (next !== signature) {
      title.textContent = appearance?.ownerName || "微信会话";
      title.title = title.textContent;
      const previous = [...list.querySelectorAll("[data-message-id]")];
      const expanded = new Set(previous.filter(row => row.querySelector("details[open]")).map(row => row.dataset.ticket));
      const focused = document.activeElement?.closest(".wechat-entry")?.dataset.ticket;
      const top = scroll.getBoundingClientRect().top;
      const anchor = previous.find(row => row.getBoundingClientRect().bottom > top);
      const offset = anchor?.getBoundingClientRect().top;
      const groups = [];
      let messages;
      let lastDivider = null;
      for (const chat of timeline(entries)) {
        const date = chat.at === null ? null : new Date(chat.at);
        const startsGroup = date && (!lastDivider || chat.at - lastDivider.getTime() >= chatInterval ||
          localDay(date) !== localDay(lastDivider));
        if (!messages || startsGroup) {
          const group = element("li", "wechat-group");
          messages = element("ol", "wechat-message-list");
          group.append(divider(date, today), messages);
          groups.push(group);
          lastDivider = date;
        }
        messages.append(renderMessage(chat, expanded.has(String(chat.entry.ticket)), appearance));
      }
      list.replaceChildren(...groups);
      const current = [...list.querySelectorAll("[data-message-id]")];
      if (focused) current.find(row => row.dataset.ticket === focused && row.querySelector("summary"))?.querySelector("summary")?.focus({ preventScroll: true });
      const retained = anchor && current.find(row => row.dataset.messageId === anchor.dataset.messageId);
      if (!atEnd && retained) scroll.scrollTop += retained.getBoundingClientRect().top - offset;
      signature = next;
    }
    if (jumpToLatest || atEnd) scroll.scrollTop = scroll.scrollHeight;
    jumpToLatest = false;
  }

  async function refresh() {
    clearTimeout(pollTimer);
    activeRequest?.abort();
    if (document.hidden) return;
    const controller = new AbortController();
    activeRequest = controller;
    const full = panel.open && settings.hidden;
    let marking = false;
    try {
      const data = await api(full ? endpoint : endpoint + "?summary=1", { signal: controller.signal });
      if (controller.signal.aborted || (panel.open && settings.hidden) !== full || document.hidden) return;
      setBadge(data);
      const version = JSON.stringify([data.available, data.latestTicket, data.latestNotification]);
      if (!full) {
        if (activityVersion !== version) {
          const activity = data.available ? await api(endpoint, { signal: controller.signal }) : { available: false, entries: [] };
          if (!controller.signal.aborted && Array.isArray(activity.entries)) {
            updateWechatActivity(activity);
            activityVersion = version;
          }
        }
        return;
      }
      if (!Array.isArray(data.entries)) throw new Error("暂时无法读取会话内容。");
      updateWechatActivity(data);
      activityVersion = version;
      const entries = data.available ? data.entries : [];
      $("wechat-retry").hidden = true;
      message($("wechat-notice"), !data.available ? "暂未连接到微信会话。" : entries.length ? "" : "还没有收到微信消息。");
      renderEntries(entries, data.appearance);
      const through = data.latestNotification;
      if (data.unread && entries.length && Number.isSafeInteger(through) && through > 0) {
        marking = true;
        const seen = await api(endpoint + "/seen", { method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ through }) });
        if (!controller.signal.aborted && panel.open && settings.hidden && !document.hidden) setBadge(seen);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (full) {
        const reason = marking ? "已载入消息，未能标为已读。" : "微信会话更新失败。";
        message($("wechat-notice"), reason + " " + failure.message, true);
        $("wechat-retry").hidden = false;
      } else {
        bell.title = "暂时无法更新微信会话，点击重新读取";
        if (!wechatActivity) {
          wechatActivityUnavailable = true;
          renderTodayActivity();
        }
      }
    } finally {
      if (activeRequest === controller) {
        activeRequest = null;
        if (!document.hidden) pollTimer = setTimeout(refresh, 4000);
      }
    }
  }

  enableWechatPanelDrag(panel, $("wechat-head"));
  bell.addEventListener("click", () => {
    if (panel.open) { panel.close(); return; }
    panel.show();
    bell.setAttribute("aria-expanded", "true");
    jumpToLatest = true;
    refresh();
  });
  $("wechat-close").addEventListener("click", () => panel.close());
  $("wechat-retry").addEventListener("click", refresh);
  settingsButton.addEventListener("click", () => showSettings(settings.hidden));
  for (const input of capabilitySwitches) input.addEventListener("change", () => syncCapabilities(input));
  settingsRetry.addEventListener("click", () => syncCapabilities());
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (settings.hidden) panel.close();
    else {
      showSettings(false);
      settingsButton.focus({ preventScroll: true });
    }
  });
  panel.addEventListener("close", () => {
    showSettings(false);
    bell.setAttribute("aria-expanded", "false");
    if (document.activeElement === document.body || panel.contains(document.activeElement)) bell.focus({ preventScroll: true });
  });
  document.addEventListener("visibilitychange", refresh);
  refresh();
}

setupWechatPanel();
