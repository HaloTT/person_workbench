import { $, message, api, element, localLink, activityTimestamp, openWorkspaceRoute, setupWechatPanel } from "./navigation.js";
import { goalEvidencePanel } from "./goal-evidence.js";
import { goalProgressPanel } from "./goal-progress.js";
import { setupWorkspaceShortcuts } from "./workspace-shortcuts.js";
import { setupBatches, discoveryProgress } from "./batches.js";
import { setupUploadPreparation } from "./upload-preparation.js";
import { formatRemaining, trackProgressTime } from "./progress-time.js";
import { createResumableUploader } from "./resumable-upload.js";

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
let checkingResume = false;
let uploadController;
let recentUploadRate;
let resumeSelection;
const recoverBySelection = new Set();
const resumable = createResumableUploader();
let postingLink = false;
let tasks = [];
let board;
let historyFilter = "all";
let historyPage = 1;
let lastList = "";
let timer;
let refreshSequence = 0;
let goals = [];
let goalsLoaded = false;
let goalsRequest;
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

function controls() {
  preparation.sync();
  $("choose-file").disabled = uploading || checkingResume;
  $("file-input").disabled = uploading || checkingResume;
  $("upload-resume-start").disabled = uploading || checkingResume;
  $("transfer-pause").hidden = !uploading;
  $("transfer-pause").disabled = Boolean(uploadController?.signal.aborted);
  $("submit-link").disabled = postingLink;
  const goalEditorOpen = !$("goal-form").hidden || Boolean(interviewGoal);
  $("new-goal").disabled = !goalsLoaded || savingGoal || goalEditorOpen;
  $("goal-fields").disabled = savingGoal;
  $("reload-goals").disabled = savingGoal;
  for (const control of $("goal-list").querySelectorAll("button:not(.goal-progress button), fieldset.goal-progress")) {
    control.disabled = savingGoal || goalEditorOpen;
  }
  $("interview-text").readOnly = interviewBusy;
  for (const button of $("interview-form").querySelectorAll("button")) button.disabled = interviewBusy;
  $("reload-interview").disabled = interviewBusy;
  $("close-interview").disabled = interviewBusy;
}

function size(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return `${bytes.toFixed(unit === 0 || bytes >= 100 ? 0 : 1)} ${units[unit]}`;
}

function updateResume() {
  const entry = resumable.recent();
  $("upload-resume").hidden = !entry || uploading;
  if (entry) {
    $("upload-resume-details").textContent = `${entry.name} · 已确认 ${size(entry.offset)} / ${size(entry.size)}`;
  }
}

function uploadProgress(total) {
  const speed = $("transfer-speed");
  const remainingTime = $("transfer-remaining");
  let offset = 0;
  let tracker;

  function onProgress(bytes) {
    const percent = Math.min(100, Math.floor(bytes / total * 100));
    $("transfer-bar").value = percent;
    $("transfer-percent").textContent = percent + "%";
    $("transfer-bytes").textContent = size(bytes) + " / " + size(total);
    tracker?.update(bytes - offset);
  }

  function onStatus(text) {
    tracker?.stop();
    tracker = undefined;
    speed.textContent = text;
    remainingTime.textContent = "";
    remainingTime.hidden = true;
  }

  function onOffset(bytes) {
    onStatus(bytes ? "正在续传…" : "正在上传…");
    offset = bytes;
    onProgress(bytes);
    if (bytes === total) return;
    tracker = trackProgressTime(total - offset, ({ remaining, rate, stalled, sampledNow, complete }) => {
      if (complete) return;
      if (sampledNow && rate) recentUploadRate = { rate, measuredAt: performance.now() };
      speed.textContent = stalled ? "正在等待上传进度…" : rate ? size(rate) + "/s" : "正在计算速度…";
      remainingTime.textContent = remaining ? `预计还需 ${formatRemaining(remaining)}` : "";
      remainingTime.hidden = !remaining;
    });
  }

  onProgress(0);
  onStatus("正在连接…");
  return { onProgress, onStatus, onOffset };
}

function choose(files) {
  if (uploading || checkingResume || !files?.length) return;
  if (files.length !== 1) {
    message($("upload-message"), "请一次选择一个视频。", true);
    return;
  }
  const file = files[0];
  if (!file.size) {
    message($("upload-message"), "这个文件为空，请重新选择。", true);
    return;
  }
  void preparation.select(file);
}

function showReceipt(id, text, result) {
  const target = $(id);
  message(target, text);
  const reading = localLink(result?.reading_url, "阅读笔记");
  if (reading) target.append(reading);
  else {
    const progress = element("button", "text-btn", "查看任务进度");
    progress.type = "button";
    progress.onclick = () => {
      $("submission-panel").close("action");
      openWorkspaceRoute("/#history");
    };
    target.append(progress);
  }
}

async function submitVideoFile(file, options) {
  if (uploading || checkingResume) return false;
  uploading = true;
  uploadController = new AbortController();
  controls();
  updateResume();
  $("transfer").hidden = false;
  $("transfer-title").textContent = file.name;
  const progress = uploadProgress(file.size);
  message($("upload-message"), "");
  try {
    await resumable.upload(file, { ...options, ...progress, signal: uploadController.signal });
    resetTaskFilter();
    progress.onProgress(file.size);
    progress.onStatus("已上传");
    showReceipt("upload-message", "视频已接收，将自动转录并生成阅读笔记。");
    await refreshTasks();
    return true;
  } catch (error) {
    const paused = error.status === 499;
    progress.onStatus(paused ? "已暂停" : "上传未完成");
    const retry = [0, 401, 403, 408, 409, 429, 499].includes(error.status) || error.status >= 500;
    message($("upload-message"), error.message + (retry ? " 已确认的进度会保留，可点击「继续上传」。" : ""), !paused);
    return false;
  } finally {
    uploading = false;
    uploadController = undefined;
    controls();
    updateResume();
  }
}

function latestUploadRate() {
  if (recentUploadRate && performance.now() - recentUploadRate.measuredAt < 5 * 60_000) return recentUploadRate.rate;
}

const preparation = setupUploadPreparation({
  upload: submitVideoFile, size, latestUploadRate,
  canUpload: () => !uploading && !checkingResume,
  rememberCompressed: resumable.rememberCompressed, loadCompressed: resumable.loadCompressed,
});

async function resumeSavedUpload(entry) {
  checkingResume = true;
  controls();
  message($("upload-message"), "正在查找上次的上传进度…");
  let file;
  try {
    if (await resumable.recover(entry)) {
      $("transfer").hidden = true;
      showReceipt("upload-message", "视频已接收。");
      await refreshTasks();
    } else {
      file = await resumable.fileFor(entry);
      if (!file) {
        recoverBySelection.add(entry.id);
        message($("upload-message"), "请再次点击「继续上传」并选择原来上传的同一份视频。", true);
      }
    }
  } catch (error) {
    message($("upload-message"), error.message + " 请稍后继续上传。", true);
  } finally {
    checkingResume = false;
    controls();
    updateResume();
  }
  if (file) await submitVideoFile(file, { entry });
}

$("upload-resume-start").addEventListener("click", () => {
  const entry = resumable.recent();
  if (!entry || uploading || checkingResume || preparation.isBusy()) return;
  if (recoverBySelection.has(entry.id) || (!resumable.canRead(entry) && entry.offset < entry.size)) {
    resumeSelection = entry;
    $("upload-resume-file").click();
  } else void resumeSavedUpload(entry);
});

$("transfer-pause").addEventListener("click", () => {
  uploadController?.abort();
  controls();
});

$("upload-resume-file").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file && resumeSelection && !preparation.isBusy()) void submitVideoFile(file, { entry: resumeSelection });
});
updateResume();

async function editVideoStorage(method, retentionDays) {
  const days = $("video-retention-days");
  const save = $("video-storage-save");
  const notice = $("video-storage-message");
  if (!days) return;
  days.disabled = save.disabled = true;
  message(notice, method === "GET" ? "正在读取保存期限…" : "正在保存…");
  try {
    const result = await api("/api/settings/video-storage", method === "GET" ? {} : {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ retention_days: retentionDays }),
    });
    days.value = result.retention_days;
    message(notice, method === "PATCH" ? "已保存原片保留期限。" : "");
    if (method === "PATCH" && location.hash === "#storage") document.dispatchEvent(new Event("workbench:storage"));
  } catch (error) {
    message(notice, error.message, true);
  } finally {
    days.disabled = save.disabled = !days.value;
  }
}

document.addEventListener("workbench:settings", () => editVideoStorage("GET"));
document.addEventListener("click", event => {
  if (event.target.closest?.(".wb-settings-toggle")) void editVideoStorage("GET");
});
document.addEventListener("submit", event => {
  if (event.target.id !== "video-storage-form") return;
  event.preventDefault();
  void editVideoStorage("PATCH", $("video-retention-days").valueAsNumber);
});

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

$("link-form").addEventListener("submit", (event) => {
  event.preventDefault();
  submitLink();
});

async function submitLink(onAccepted) {
  if (postingLink) return;
  const shareText = $("share-text").value.trim();
  if (!shareText) { $("share-text").focus(); return; }
  postingLink = true;
  controls();
  message($("link-message"), "正在提交…");
  $("video-lookup-sources").hidden = true;
  try {
    const result = await api("/api/submissions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ share_text: shareText })
    });
    if (result.lookup) {
      message($("link-message"), result.lookup.question || result.lookup.answer || "这次没有找到能核实的公开来源。");
      const sources = $("video-lookup-sources");
      sources.replaceChildren(...result.lookup.sources.map((url, index) => {
        const item = element("li");
        item.append(discoveryLink(url, `公开来源 ${index + 1}`));
        return item;
      }));
      sources.hidden = !sources.children.length;
      return;
    }
    resetTaskFilter();
    if ($("share-text").value.trim() === shareText) $("share-text").value = "";
    onAccepted?.();
    if (!result.discovery) showReceipt("link-message", "链接已接收。", result);
    if (result.discovery) {
      currentDiscovery = result.discovery.id;
      $("submission-panel").close("action");
      openWorkspaceRoute("/#history");
    }
    await refreshTasks();
  } catch (error) {
    message($("link-message"), error.message, true);
  } finally {
    postingLink = false;
    controls();
  }
}

let currentDiscovery;
let pendingSearchFocus;
const discoveryDrafts = new Map();
const pendingDiscoveryActions = new Set();
const discoveryLabels = { running: "正在搜索或生成笔记", clarification: "等待确认", complete: "部分来源未能处理", failed: "处理失败", no_match: "暂无符合条件的视频" };
const discoveryStages = { search: "正在搜索公开发言", source: "正在核对视频来源", transcript: "正在取得时间稿", summary: "正在整理阅读笔记" };
const batches = setupBatches(refreshTasks);

function syncDiscoveryAvailability(available) {
  batches.setEnabled(available === true);
  $("link-form").querySelector("label").textContent = available ? "一句话请求或视频链接" : "抖音分享链接或文案";
  $("share-text").placeholder = available ? "例如：找某位嘉宾最近的公开访谈，整理成阅读笔记给我。" : "粘贴抖音分享文案或原作链接。";
}

function discoveryLink(url, text) {
  const link = element("a", "", text);
  link.href = url;
  if (url.startsWith("https://")) { link.target = "_blank"; link.rel = "noopener noreferrer"; }
  return link;
}

function discoveryButton(id, action, label) {
  const button = element("button", "text-btn", label);
  button.type = "button";
  button.dataset.discoveryAction = action;
  button.dataset.discovery = String(id);
  button.disabled = pendingDiscoveryActions.has(String(id));
  return button;
}

function renderDiscoveryTask(task) {
  const row = element("li", "task");
  row.dataset.discoveryRow = String(task.id);
  const details = element("div", "task-details");
  details.append(element("h3", "task-title", task.query), element("p", "task-meta", `视频搜索 #搜${task.id}`));
  const extra = element("div", "task-discovery-detail");
  const actions = element("div", "task-actions");
  if (task.question) {
    const input = element("textarea");
    input.rows = 2;
    input.maxLength = 1600;
    input.dataset.discoveryDraft = String(task.id);
    input.setAttribute("aria-label", `任务 ${task.id} 的澄清回复`);
    input.value = discoveryDrafts.get(String(task.id)) ?? "";
    extra.append(element("p", "task-meta", task.question), input);
    actions.append(discoveryButton(task.id, "answer", "继续解析"));
  }
  batches.renderItems(extra, task);
  for (const [index, url] of (task.candidates ?? []).entries()) {
    const link = discoveryLink(url, `待核实首发日期的候选 ${index + 1}`);
    link.className = "action-link";
    extra.append(link);
    if (task.status !== "complete") {
      const button = discoveryButton(task.id, "choose", `解析候选 ${index + 1}`);
      button.dataset.candidate = String(index + 1);
      actions.append(button);
    }
  }
  if (task.error) extra.append(element("p", "task-error", task.error));
  if (extra.childElementCount) details.append(extra);
  const failed = task.notes?.filter(note => note.error).length || 0;
  if (task.status === "failed" && !failed) actions.append(discoveryButton(task.id, "retry", "重试"));
  if (task.status !== "running" && failed > 1) actions.append(discoveryButton(task.id, "retry", "重试全部失败项"));
  const color = task.status === "running" ? "is-active" : task.status === "failed" || failed ? "is-failed" :
    task.status === "complete" ? "is-done" : "";
  const label = discoveryProgress(task) || discoveryStages[task.stage] || discoveryLabels[task.status];
  row.append(details, element("span", `status ${color}`, label), actions);
  return row;
}

$("tasks").addEventListener("input", event => {
  const id = event.target.dataset.discoveryDraft;
  if (id) discoveryDrafts.set(id, event.target.value);
});

$("tasks").addEventListener("click", async event => {
  const button = event.target.closest("button[data-discovery-action]");
  if (!button || button.disabled) return;
  const id = button.dataset.discovery;
  if (pendingDiscoveryActions.has(id)) return;
  const action = button.dataset.discoveryAction;
  const input = button.closest("li").querySelector("textarea");
  const answer = input?.value.trim();
  if (action === "answer" && !answer) { input.focus(); return; }
  pendingDiscoveryActions.add(id);
  button.disabled = true;
  try {
    const result = await api(`/api/video-discoveries/${id}/${action}`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ answer, candidate: Number(button.dataset.candidate) }) });
    currentDiscovery = result.id;
    if (action === "answer") discoveryDrafts.delete(id);
    button.blur();
    await refreshTasks();
  } catch (error) {
    message($("history-notice"), error.message, true);
  } finally {
    pendingDiscoveryActions.delete(id);
    button.disabled = false;
    renderTasks();
  }
});

function askAgent(type, id, title) {
  const button = element("button", "text-btn", "问 Agent");
  button.type = "button";
  button.setAttribute("aria-label", "问 Agent「" + title + "」");
  button.addEventListener("click", () => window.dispatchEvent(new CustomEvent("agent:open", {
    detail: { fresh: true, reference: { type, id, title } }
  })));
  return button;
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
    actions.append(askAgent("goal", goal.id, goal.title));
    row.append(details, state, actions);
    const evidence = goalEvidencePanel(goal.id, expanded.has(goal.id));
    if (goal.plan) row.append(goalProgressPanel(goal, evidence));
    row.append(evidence);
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
    const status = interview.status === "confirmed" ? "计划已确认并保存。关闭对话后可在目标下选择当前阶段。" : "";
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
  return awaitingUploadNote(task) || ["queued", "transcribing", "summarizing"].includes(task.status) ||
    ["pending", "processing"].includes(task.video_archive?.state);
}

function taskTitle(task) {
  return task.note_title || task.source?.title || task.label || (task.source?.platform === "upload" ? "上传的视频" : "视频投递");
}

function renderTask(task, scope, upgradeId) {
  const row = element("li", "task");
  row.dataset.noteTask = task.task_id;
  const details = element("div", "task-details");
  details.append(element("h3", "task-title", taskTitle(task)));
  const meta = taskMeta(task);
  if (meta) details.append(element("p", "task-meta", meta));
  if (task.error?.message) details.append(element("p", "task-error", task.error.message));
  const archive = task.video_archive;
  if (archive?.state === "ready") details.append(element("p", "task-meta", archive.mode === "pip"
    ? "画中画成片 · 长期保存" : "常规压缩成片 · 长期保存"));
  if (archive?.state === "failed") details.append(element("p", "task-error", "成片处理失败 · " + archive.error));
  if (["pending", "processing"].includes(archive?.state)) details.append(element("p", "task-meta", "正在准备长期保存的成片"));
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
  if (scope === "history") {
    actions.append(askAgent("task", task.task_id, taskTitle(task)));
    if (upgradeId) actions.append(discoveryButton(upgradeId, "upgrade", "用完整版重做"));
  }
  if (canSummarize || task.status === "failed" || archive?.state === "failed") {
    const button = element("button", "text-btn",
      canSummarize ? (summaryFailure ? "重新生成笔记" : "生成笔记") : archive?.state === "failed" ? "重试成片处理" : "重试");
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
  const remove = element("button", "text-btn task-delete", "移出任务");
  remove.type = "button";
  remove.dataset.task = task.task_id;
  remove.dataset.action = "delete";
  remove.setAttribute("aria-label", "移出任务：" + taskTitle(task));
  remove.disabled = pendingActions.has(task.task_id);
  actions.append(remove);
  row.append(details, state, actions);
  if (homePrivacy) row.append(homePrivacy);
  return row;
}

function rememberActivity(title, detail) {
  recentActions.unshift({ title, detail, time: Date.now() });
  if (recentActions.length > 30) recentActions.pop();
  renderTodayActivity();
}

function renderTodayActivity() {
  const now = new Date();
  $("home-date").textContent = homeDate.format(now);
  const today = homeDay.format(now);
  const activity = [...recentActions, ...(board?.activity || []), ...(wechatActivity || [])].flatMap(event => {
    const time = activityTimestamp(event.time);
    return time && homeDay.format(time) === today ? [{ ...event, time }] : [];
  }).sort((a, b) => b.time - a.time).slice(0, 6);
  $("today-activity").replaceChildren(...activity.map(event => {
    const item = element("li", "home-activity-entry");
    const marker = element("span", "home-activity-icon", "•");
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
  if (!board) return;
  const { total, pending, running, complete: done, douyin, upload, other, archiveRunning, archiveFailed } = board.stats;
  message($("archive-metrics"), archiveRunning || archiveFailed ?
    `成片另计 · ${archiveRunning} 条处理中，${archiveFailed} 条需要重试` : "");
  const metrics = [["投递", total], ["待处理", pending], ["正在运行", running], ["已完成", done]];
  $("dashboard-content").hidden = !total;
  message($("dashboard-notice"), total ? "" : "收到投递后，会在这里显示任务统计。");
  $("dashboard-metrics").replaceChildren(...metrics.map(([label, value]) => {
    const card = element("div", "dashboard-metric");
    card.append(element("dt", "", label), element("dd", "", String(value)));
    return card;
  }));
  const counts = chartMode === "sources" ? [
    ["抖音原作", douyin], ["本地视频", upload], ["其他或待识别", other],
  ] : [["待处理", pending], ["正在运行", running], ["已完成", done]];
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

function inboxRow(item) {
  const { wechat, discovery } = item;
  const row = element("li", "task task-inbox");
  const details = element("div", "task-details");
  const title = wechat ? wechat.title : discovery.query;
  const detail = wechat ? wechat.detail : discovery.question || discovery.error || "视频搜索 #搜" + discovery.id;
  details.append(element("h3", "task-title", title), element("p", "task-meta", detail));
  const actions = element("div", "task-actions");
  const button = element("button", "text-btn", wechat ? "查看详情" : discovery.question ? "去回答" : "查看搜索");
  button.type = "button";
  button.setAttribute("aria-label", button.textContent + " · " + title);
  button.addEventListener("click", async () => {
    if (wechat) {
      const { openWechatTasks } = await import("./navigation.js");
      openWechatTasks(wechat.kind, wechat.id);
    } else {
      await showTaskPage(discovery.status === "running" ? "running" : "pending", 1, discovery.id);
    }
  });
  actions.append(button);
  const label = wechat ? "微信待办" : discoveryLabels[discovery.status] || "待处理";
  row.append(details, element("span", "status", label), actions);
  return row;
}

function renderQueue(id, rows, empty, restoreFocus) {
  const list = $(id);
  list.replaceChildren(...rows.map(task => {
    if (task.wechat || (task.discovery && id !== "tasks")) return inboxRow(task);
    if (task.discovery) return renderDiscoveryTask(task.discovery);
    return renderTask(task, taskQueues[id], task.upgradeId);
  }));
  if (id !== "tasks") {
    const scope = taskQueues[id];
    $(scope + "-count").textContent = board[scope + "Count"];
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
  if (!board) return;
  const signature = JSON.stringify([board, [...pendingActions], [...pendingDiscoveryActions], homeDay.format(new Date())]);
  if (signature === lastList) return;
  lastList = signature;
  const active = document.activeElement;
  const activeDraft = active?.dataset?.discoveryDraft;
  const focusedRow = active?.dataset?.discoveryRow;
  const focusedNote = active?.dataset?.noteTask;
  const activeDiscovery = active?.dataset?.discovery;
  const discoveryAction = active?.dataset?.discoveryAction;
  const selection = activeDraft && [active.selectionStart, active.selectionEnd];
  const focusedAction = active?.closest("button[data-task]");
  const focusKey = focusedAction && {
    id: focusedAction.closest("ul")?.id, task: focusedAction.dataset.task,
    action: focusedAction.dataset.action, pending: pendingActions.has(focusedAction.dataset.task),
  };
  renderQueue("pending-tasks", board.pending, "当前没有待处理的任务。", focusKey);
  renderQueue("running-tasks", board.running, "当前没有正在运行的任务。", focusKey);
  renderQueue("tasks", board.history, "", focusKey);
  for (const button of $("task-filters").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === board.filter));
  }
  $("history-total").textContent = "共 " + board.total + " 项";
  $("history-pages").hidden = board.pages < 2;
  $("history-page").textContent = `第 ${board.page} / ${board.pages} 页`;
  $("history-prev").disabled = board.page === 1;
  $("history-next").disabled = board.page === board.pages;
  if (activeDraft) {
    const input = $("tasks").querySelector(`textarea[data-discovery-draft="${activeDraft}"]`);
    input?.focus({ preventScroll: true });
    if (selection) input?.setSelectionRange(...selection);
  } else if (focusedRow || focusedNote) {
    const row = [...$("tasks").children].find(item => focusedRow
      ? item.dataset.discoveryRow === focusedRow : item.dataset.noteTask === focusedNote);
    if (row) {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
    }
  } else if (active?.dataset?.batchKey && active.closest("[data-discovery-row]")) {
    const button = [...$("tasks").querySelectorAll("button[data-batch-key]")].find(control => control.dataset.batchKey === active.dataset.batchKey);
    button?.focus({ preventScroll: true });
  } else if (discoveryAction) {
    const button = [...$("tasks").querySelectorAll("button[data-discovery-action]")].find(control =>
      control.dataset.discovery === activeDiscovery && control.dataset.discoveryAction === discoveryAction &&
      control.dataset.candidate === active.dataset.candidate);
    if (button && !button.disabled) button.focus({ preventScroll: true });
  }
  renderDashboard();
  renderTodayActivity();
}

function showHistoryNotice() {
  const notice = $("history-notice");
  const completion = board.current?.status === "complete" ? board.current : null;
  const results = completion?.notes?.filter(note => note.note_id) ?? [];
  if (!results.length) {
    message(notice, $("tasks").childElementCount ? "" : board.filter === "all" ?
      "还没有投递记录。新建投递后，任务会显示在这里。" : "当前筛选下没有任务。");
    return;
  }
  const label = completion.notes.some(note => note.error) ? discoveryProgress(completion) + "，可逐条补救。" :
    results.every(note => note.reused) ? "已复用已有笔记。" : "视频笔记已完成。";
  message(notice, `#搜${completion.id} ${label}`);
  for (const note of results) {
    if (board.history.some(task => task.task_id === note.note_id)) continue;
    const link = localLink(`/notes/${note.note_id}/`, note.title || "阅读笔记");
    if (link) notice.append(" ", link);
  }
}

async function runTaskAction(event) {
  const button = event.target.closest("button[data-task]");
  if (!button || button.disabled) return;
  const notice = $(event.currentTarget.id === "tasks" ? "history-notice" : "overview-status");
  const id = button.dataset.task;
  const action = button.dataset.action;
  if (pendingActions.has(id)) return;
  const task = tasks.find(item => item.task_id === id);
  const title = taskTitle(task || {});
  const deleting = action === "delete";
  if (deleting) {
    const detail = isTaskRunning(task || {}) ? "正在进行的解析会停止。已上传的原片仍按保留期限清理。"
      : task?.status === "complete" ? "笔记、反馈和视频会保留，仍可从「设置 → 管理存储与备份」查看。" : "已上传的原片仍按保留期限清理。";
    if (!window.confirm(`将「${title}」移出任务？\n${detail}`)) return;
  }
  message(notice, "");
  pendingActions.add(id);
  renderTasks();
  try {
    const path = `/api/tasks/${encodeURIComponent(id)}`;
    if (deleting) {
      await api(path, { method: "DELETE" });
    } else {
      await api(path + "/" + action, { method: "POST" });
    }
    rememberActivity(deleting ? "已移出解析任务" : action === "retry" ? "已重试投递" : "已请求生成笔记", title);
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
  const active = board?.runningCount || board?.stats?.running || board?.stats?.archiveRunning;
  const watching = !$("task-page").hidden || !$("top").hidden;
  timer = setTimeout(refreshTasks, active && watching ? 2400 : 16000);
}

function resetTaskFilter() {
  pendingSearchFocus = undefined;
  historyFilter = "all";
  historyPage = 1;
  currentDiscovery = undefined;
}

function taskLocation() {
  const params = new URLSearchParams(location.pathname === "/" ? location.search : "");
  params.delete("tasks");
  params.delete("page");
  if (historyFilter !== "all") params.set("tasks", historyFilter);
  if (historyPage > 1) params.set("page", historyPage);
  return "/" + (params.size ? "?" + params : "") + "#history";
}

async function showTaskPage(filter, page, focus) {
  historyFilter = filter;
  historyPage = page;
  pendingSearchFocus = currentDiscovery = focus;
  taskRoute = taskLocation();
  openWorkspaceRoute(taskRoute);
  await refreshTasks();
}

function focusSearchResult(focus) {
  const note = board.current?.notes?.[0]?.note_id;
  const row = $("tasks").querySelector(`[data-discovery-row="${focus}"]`)
    || (note && [...$("tasks").children].find(item => item.dataset.noteTask === note));
  if (row) {
    row.tabIndex = -1;
    (row.querySelector("textarea") || row).focus();
  } else {
    $("history").scrollIntoView();
  }
}

for (const link of document.querySelectorAll(".home-queues .home-all")) {
  const filter = link.closest(".home-card").querySelector(".tasks").id.split("-")[0];
  link.href = "/?tasks=" + filter + "#history";
  link.addEventListener("click", event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showTaskPage(filter, 1);
  });
}
$("task-filters").addEventListener("click", event => {
  const filter = event.target.closest("button")?.dataset.filter;
  if (filter) showTaskPage(filter, 1);
});
$("history-prev").addEventListener("click", () => showTaskPage(board.filter, board.page - 1));
$("history-next").addEventListener("click", () => showTaskPage(board.filter, board.page + 1));
document.addEventListener("workbench:wechat-tasks-changed", () => refreshTasks());

async function refreshTasks() {
  clearTimeout(timer);
  const sequence = ++refreshSequence;
  const focus = pendingSearchFocus;
  $("refresh").disabled = true;
  try {
    const params = new URLSearchParams({ filter: historyFilter, page: historyPage });
    if (Number.isSafeInteger(focus)) params.set("search", focus);
    if (currentDiscovery) params.set("current", currentDiscovery);
    const data = await api("/api/task-board?" + params);
    if (sequence !== refreshSequence) return;
    if (!Array.isArray(data?.history)) throw new Error("任务列表暂时无法读取，请刷新重试。");
    board = data;
    historyFilter = board.filter;
    historyPage = board.page;
    tasks = [...data.history, ...data.pending, ...data.running].filter(task => task.task_id);
    if (location.pathname === "/" && location.hash === "#history") {
      taskRoute = taskLocation();
      history.replaceState(history.state, "", taskRoute);
    }
    syncDiscoveryAvailability(data.searchEnabled);
    renderTasks();
    document.dispatchEvent(new CustomEvent("workbench:board", { detail: board }));
    message($("overview-status"), data.wechatError ? "暂时无法读取微信待办，已显示其他任务。" : "", data.wechatError);
    showHistoryNotice();
    if (focus) {
      pendingSearchFocus = undefined;
      if (location.pathname === "/" && location.hash === "#history") focusSearchResult(focus);
    }
    return true;
  } catch (error) {
    if (sequence === refreshSequence) {
      message($("history-notice"), error.message, true);
      message($("overview-status"), error.message, true);
      if (!board) message($("batch-availability"), error.message, true);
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
function refreshHome() {
  if (document.hidden) return clearTimeout(timer);
  if (!$("goals-page").hidden && $("goal-form").hidden && !savingGoal) goalsRequest = loadGoals();
  refreshTasks();
}
document.addEventListener("visibilitychange", refreshHome);
document.addEventListener("workbench:home", refreshHome);
let taskRoute;
function restoreTaskPage() {
  taskRoute = $("task-records").hidden ? undefined : location.pathname + location.search + location.hash;
  if (!taskRoute) return;
  pendingSearchFocus = undefined;
  const params = new URLSearchParams(location.search);
  const filter = params.get("tasks");
  historyFilter = ["pending", "running", "complete"].includes(filter) ? filter : "all";
  historyPage = /^[1-9]\d{0,8}$/.test(params.get("page")) ? Number(params.get("page")) : 1;
}
restoreTaskPage();
let lastView = document.querySelector(".workspace-shell > main:not([hidden])");
document.addEventListener("workbench:route", () => {
  const view = document.querySelector(".workspace-shell > main:not([hidden])");
  const changed = lastView !== view;
  lastView = view;
  if (!$("task-records").hidden && taskRoute !== location.pathname + location.search + location.hash) {
    restoreTaskPage();
    refreshTasks();
  } else if ($("task-records").hidden) {
    taskRoute = undefined;
    if (changed && (view === $("top") || view === $("goals-page") || view === $("task-page"))) refreshHome();
  }
});
refreshHome();
renderTodayActivity();
setupWechatPanel({
  onActivity: updateWechatActivity,
  onActivityUnavailable() {
    if (wechatActivity) return;
    wechatActivityUnavailable = true;
    renderTodayActivity();
  },
});
setupWorkspaceShortcuts({
  submitLink,
  refreshTasks,
  async createGoal() {
    openWorkspaceRoute("/#goals");
    if (!goalsLoaded) await goalsRequest;
    if (location.pathname !== "/" || location.hash !== "#goals") return;
    if (interviewGoal) $("interview-text").focus();
    else if (!$("goal-form").hidden) $("goal-title").focus();
    else $("new-goal").click();
  },
});
