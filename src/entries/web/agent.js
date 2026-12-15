import { $, api, element } from "./workspace-ui.js";
import { agentLauncher as ball, openAgent } from "./agent-launcher.js";
import { agentCopyButton, renderAgentMarkdown } from "./agent-markdown.js";
import { setupAgentTools } from "./agent-tools.js";
import { setupAgentAttachments } from "./agent-attachments.js";

const page = $("agent-page");
const noteLink = document.querySelector("a[data-agent-note]");
const noteId = noteLink?.dataset.agentNote;
const pageOpen = () => page?.hidden === false;
const panel = element("dialog", "agent-float");
panel.id = "agent-panel";
if (noteId) panel.classList.add("reading-agent");
panel.setAttribute("aria-label", "Agent 对话");
ball.setAttribute("aria-controls", panel.id);
const view = element("div", "agent-view");
panel.append(view);
document.body.append(panel);

const icons = {
  attach: "M20.5 11.5 12 20a6 6 0 1 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7l-9.5 9.5a2 2 0 0 1-2.8-2.8l8.4-8.5",
  history: "M3 12a9 9 0 1 0 2-5.7L3 9m0-5v5h5m4-2v5l3 2",
  new: "M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M10 14l1-4 8-8 3 3-8 8-4 1Z",
  expand: "M14 4h6v6m-6 0 6-6M10 20H4v-6m6 0-6 6",
  close: "m6 6 12 12M6 18 18 6",
  more: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  tools: "M3 7h3m4 0h11M3 17h10m4 0h4M6 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0m7 10a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  up: "M12 20V4m-7 7 7-7 7 7",
  stop: "M6 6h12v12H6z",
  notes: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  goal: "M21 12a9 9 0 1 1-9-9M16 12a4 4 0 1 1-4-4m0 4 9-9m-4 0v4h4",
  tasks: "M9 5H5v16h14V5h-4M9 3h6v4H9zM8 13l3 3 5-5"
};
const icon = key => `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor"
  stroke-width="${key === "more" ? 3.5 : 1.75}" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`;
const iconButton = (id, key, label) => `<button type="button" class="ag-icon" id="ag-${id}" aria-label="${label}" title="${label}">${icon(key)}</button>`;
const star = ball.querySelector("svg").outerHTML;
view.innerHTML = `
  <aside class="ag-history" aria-label="对话历史">
    <header><strong>历史对话</strong>${iconButton("back", "close", "收起历史")}</header>
    <input id="ag-find" type="search" aria-label="搜索历史对话" placeholder="搜索标题和内容" maxlength="120" autocomplete="off">
    <div class="ag-filter"><button id="ag-recent" aria-pressed="true">最近</button><button id="ag-archived" aria-pressed="false">已归档</button></div>
    <div id="ag-list"></div>
  </aside>
  <section class="ag-main">
    <header class="ag-head">
      ${iconButton("history", "history", "历史对话")}
      <h2 id="ag-title">Agent 对话</h2>
      ${iconButton("new", "new", "新建对话")}
      ${iconButton("more", "more", "管理对话")}
      ${iconButton("expand", "expand", noteId ? "展开对话" : "独立页面打开")}
      ${iconButton("close", "close", "收起对话")}
    </header>
    <div id="ag-operations" class="ag-pop" hidden>
      <button id="ag-rename">重命名</button><button id="ag-pin">置顶</button>
      <button id="ag-archive">归档</button><button id="ag-delete">删除对话</button>
    </div>
    <div class="ag-body" id="ag-scroll">
      <div class="ag-welcome" id="ag-welcome">
        <span class="ag-star">${star}</span>
        <h3 id="ag-welcome-title"></h3>
        <p id="ag-welcome-hint"></p>
        <div class="ag-prompts" id="ag-video-prompts" hidden>
          <button data-prompt="请概括这段视频的核心观点，并列出对应的时间码。">${icon("notes")}概括视频要点</button>
          <button data-prompt="视频里用了哪些例子？分别说明了什么？">${icon("goal")}梳理视频中的例子</button>
          <button data-prompt="哪些片段最值得回看？请给出时间码和理由。">${icon("history")}找出值得回看的片段</button>
        </div>
        <div class="ag-prompts" id="ag-general-prompts">
          <button data-prompt="从我的知识库里查找">${icon("notes")}查找笔记和原片</button>
          <button data-prompt="根据我当前的目标，帮我安排这周的学习计划。">${icon("goal")}安排本周计划</button>
          <button data-prompt="最近哪些视频任务还需要我处理？">${icon("tasks")}查看待处理任务</button>
        </div>
      </div>
      <div id="ag-messages" role="log" aria-label="对话消息" aria-live="polite"></div>
    </div>
    <div class="ag-footer">
      <div id="ag-loading" role="status" hidden>正在读取对话…</div>
      <div id="ag-error" role="alert" hidden><span></span><button id="ag-reload">重新连接</button></div>
      <button id="ag-restore" hidden>恢复对话后继续提问</button>
      <form id="ag-compose">
        <div id="ag-context"></div>
        <div id="ag-files-attached"></div>
        <textarea id="ag-input" rows="1" maxlength="12000" aria-label="向 Agent 提问" placeholder="发消息，输入 @ 引用资料"></textarea>
        <div class="ag-controls">
          ${iconButton("attach", "attach", "添加附件")}
          <button type="button" id="ag-add" title="引用工作台资料" aria-label="引用资料">@</button>
          <button type="button" id="ag-settings">${icon("tools")}<span>工具</span></button>
          <span id="ag-model">Codex</span>
          <button id="ag-send" aria-label="发送" type="submit">${icon("up")}</button>
        </div>
      </form>
      <div id="ag-options" class="ag-pop" hidden></div>
      <div id="ag-picker" class="ag-pop" hidden>
        <header><strong>引用资料</strong>${iconButton("dismiss", "close", "关闭资料选择")}</header>
        <input type="search" id="ag-filter" aria-label="搜索引用资料" placeholder="视频、目标、知识页、对话或插件">
        <div id="ag-files"></div>
      </div>
    </div>
  </section>`;

const ui = name => $("ag-" + name);
const input = ui("input");
const scroll = ui("scroll");
new ResizeObserver(() => {
  view.style.setProperty("--ag-popup-room", Math.max(160, scroll.clientHeight - 4) + "px");
}).observe(scroll);
const wide = matchMedia("(min-width: 1030px)");
const visible = () => panel.open || pageOpen();
const drafts = new Map();
const settings = setupAgentTools({ ui, change, selectChat, popover });
const uploads = setupAgentAttachments({ button: ui("attach"), container: ui("files-attached"), input, onChange: updateInput });
let allChats = [];
const confirmed = new Set();
let tasks = [];
let chat = null;
let chats = [];
let running = [];
let context = [];
let loaded = false;
let pending = false;
let archived = false;
let sequence = 0;
let timer, searchTimer, unsent;
let lastMessages = "";
let files = [];
let readingNote = page && location.hash === "#agent" && new URLSearchParams(location.search).get("agent-note");
if (readingNote) history.replaceState(null, "", "/#agent");
const active = () => chat?.turns.at(-1)?.state === "running";
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function report(text = "", retry = false) {
  ui("error").hidden = !text;
  ui("error").firstElementChild.textContent = text;
  ui("reload").hidden = !retry;
}

function popover(name) {
  for (const [id, trigger] of [["options", "settings"], ["operations", "more"], ["picker", "add"]]) {
    const open = id === name && ui(id).hidden;
    ui(id).hidden = !open;
    ui(trigger).setAttribute("aria-expanded", String(open));
  }
}

function historyPanel(open) {
  view.classList.toggle("show-history", open);
  ui("history").setAttribute("aria-expanded", String(open));
  popover();
}

function updateInput() {
  input.style.height = "auto";
  if (visible()) input.style.height = input.scrollHeight + "px";
  const stop = active();
  const mode = ui("mode").value;
  uploads.setDisabled(!loaded || pending || mode !== "chat");
  ui("send").disabled = pending || !loaded || (!stop && (!input.value.trim() || uploads.blocked()));
  const label = stop ? "停止回答" : "发送";
  if (ui("send").title !== label) {
    ui("send").title = label;
    ui("send").setAttribute("aria-label", label);
    ui("send").innerHTML = icon(stop ? "stop" : "up");
  }
  ui("settings").querySelector("span").textContent = ui("web").checked && mode === "chat" ? "允许联网" : "工具";
  ui("model").dataset.task = String(mode !== "chat");
  ui("model").textContent = mode === "chat" ? (ui("fallback").checked ? "Codex / 豆包" : "Codex")
    : mode === "development" ? "开发方案" : "后台撰写";
  ui("add").disabled = !loaded || mode !== "chat" || !ui("workspace").checked;
  input.placeholder = mode === "chat" ? "发消息，输入 @ 引用资料" : mode === "development" ? "描述要开发的工作台功能" : "输入完整的后台文字任务";
}

const currentNote = ref => ref.type === "task" && ref.id === noteId;

function noteContext() {
  // Keep unrelated history and an explicitly removed reference out of the current note.
  if (!noteId || (chat && !chat.turns.at(-1)?.context.some(currentNote))) return [];
  return [{ type: "task", id: noteId, title: $("title")?.textContent.trim() || "当前视频笔记" }];
}

function drawContext() {
  const askingVideo = context.some(currentNote);
  ui("welcome-title").textContent = askingVideo ? "想了解视频里的哪段内容？" : "今天想聊点什么？";
  ui("welcome-hint").textContent = askingVideo ? "可以问视频要点，也可以查找原话和时间码。" : "可以从工作台的资料开始，也可以直接提问。";
  ui("video-prompts").hidden = !askingVideo;
  ui("general-prompts").hidden = askingVideo;
  ui("context").replaceChildren(...context.map(item => {
    const chip = element("button", "ag-chip", item.title + "  ×");
    chip.type = "button";
    chip.title = "移除引用「" + item.title + "」";
    chip.onclick = () => { context = context.filter(ref => ref !== item); drawContext(); input.focus(); };
    return chip;
  }));
}

function saveDraft() {
  drafts.set(chat?.id, { text: input.value, context, web: ui("web").checked, workspace: ui("workspace").checked,
    fallback: ui("fallback").checked, settings: settings.draft(), uploads: uploads.snapshot() });
}

function loadDraft(draft = {}) {
  context = draft.context ?? noteContext();
  input.value = draft.text ?? "";
  ui("workspace").checked = draft.workspace ?? true;
  ui("web").checked = draft.web ?? false;
  ui("fallback").checked = draft.fallback ?? false;
  settings.restore(draft.settings);
  uploads.restore(draft.uploads);
  drawContext();
  updateInput();
}

function renderList() {
  const items = chats.filter(item => Boolean(item.archived) === archived);
  const list = ui("list");
  const buttons = items.map(item => {
    const row = element("button", "ag-row");
    row.title = item.title;
    row.setAttribute("aria-current", String(chat?.id === item.id));
    row.append(element("span", "", item.title), element("small", "",
      (item.pinned ? "置顶 · " : "") + (item.busy ? "正在回答" : date.format(item.updated))));
    row.onclick = () => selectChat(item.id);
    return row;
  });
  list.replaceChildren(...(buttons.length ? buttons : [element("p", "", ui("find").value ? "没有匹配的对话" : "暂无对话")]));
}

function clock(seconds) {
  const mins = Math.floor(seconds / 60);
  return String(mins).padStart(2, "0") + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

function sourceLink(source) {
  const time = Number.isFinite(source.start) ? " · " + clock(source.start) + "–" + clock(source.end) : "";
  const label = (source.title || "查看来源") + time;
  let url;
  try { url = new URL(source.href, location.href); } catch { /* Keep a text citation. */ }
  if (!source.href || !url || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    return element("span", "ag-source", label);
  }
  const link = element("a", "ag-source", label);
  link.href = url.href;
  if (noteId && url.origin === location.origin && url.pathname === "/notes/" + noteId + "/" && /^#t=\d+(?:\.\d+)?$/.test(url.hash)) {
    link.href = url.hash;
    link.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      closePanel();
      if (location.hash === url.hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
    };
    return link;
  }
  link.target = "_blank";
  link.rel = "noreferrer noopener";
  return link;
}

function renderTurn(turn, latest) {
  const row = element("article", "ag-turn");
  const ask = element("div", "ag-question", turn.text);
  for (const item of turn.context) ask.append(element("small", "", "@ " + item.title));
  for (const item of turn.attachments ?? []) ask.append(element("small", "", "附件 · " + item.name));
  if (turn.wechat) ask.append(element("small", "", "来自微信 · #" + turn.wechat));
  row.append(ask);
  const head = element("div", "ag-byline");
  head.innerHTML = star;
  head.append(element("strong", "", turn.wechat ? "微信助手" : "Agent"), element("time", "", date.format(turn.created)));
  row.append(head);
  const running = turn.state === "running";
  if (turn.progress.length) {
    const details = element("details", "ag-progress");
    details.classList.toggle("running", running);
    details.append(element("summary", "", running ? turn.progress.at(-1) : "查看处理过程"));
    for (const step of turn.progress) details.append(element("div", "", step));
    row.append(details);
  }
  if (turn.answer) row.append(renderAgentMarkdown(turn.answer));
  if (turn.sources.length) {
    const sources = element("div", "ag-sources");
    sources.append(element("strong", "", "参考来源"), ...turn.sources.map(sourceLink));
    row.append(sources);
  }
  if (turn.state === "failed" || turn.state === "stopped") row.append(element("p", "ag-info", turn.error || "已停止回答"));
  const actions = element("div", "ag-actions");
  if (turn.answer) actions.append(agentCopyButton(turn.answer, "复制回答"));
  settings.decorate(row, actions, turn, chat.archived);
  if (latest && !running && !chat.archived && !turn.card && !turn.wechat) {
    const retry = element("button", "", turn.answer ? "重新回答" : "重试");
    retry.onclick = () => send(turn.text, turn.context, false, turn.attachments?.map(item => item.id), turn.mode);
    actions.append(retry);
  }
  row.append(actions);
  return row;
}

function renderChat() {
  const messages = ui("messages");
  const activity = JSON.stringify([chat?.archived, chat?.turns.map(t => [t.card?.state, t.card?.others?.map(card => card.state), t.saved]),
    tasks.filter(job => job.chat === chat?.id).map(job => [job.id, job.updated, job.state, job.progress])]);
  const key = JSON.stringify([chat?.id, activity, chat?.turns.at(-1)]);
  const changed = messages.dataset.chat !== (chat?.id ?? "");
  ui("title").textContent = chat?.title || "Agent 对话";
  ui("more").hidden = !chat;
  ui("pin").textContent = chat?.pinned ? "取消置顶" : "置顶";
  ui("archive").textContent = chat?.archived ? "恢复" : "归档";
  ui("compose").hidden = Boolean(chat?.archived);
  ui("restore").hidden = !chat?.archived;
  ui("welcome").hidden = Boolean(chat);
  if (key !== lastMessages) {
    const follow = changed || scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 90;
    const turns = chat?.turns || [];
    const last = turns.at(-1);
    const expanded = messages.lastElementChild?.querySelector("details")?.open;
    if (!changed && messages.dataset.activity === activity && messages.children.length === turns.length && last) {
      const node = renderTurn(last, true);
      const progress = node.querySelector("details");
      if (expanded && progress) progress.open = true;
      messages.lastElementChild.replaceWith(node);
    } else {
      messages.replaceChildren(...turns.map(turn => renderTurn(turn, turn === last)));
    }
    messages.dataset.chat = chat?.id ?? "";
    messages.dataset.activity = activity;
    lastMessages = key;
    if (follow) scroll.scrollTop = scroll.scrollHeight;
  }
  updateInput();
}

function schedule(delay) {
  clearTimeout(timer);
  if (document.hidden || (!visible() && !running.length)) return;
  timer = setTimeout(() => refresh(), delay ?? (active() ? 1100 : running.length ? 2400 : 15000));
}

function applyData(data, keepEditor = false) {
  const different = chat?.id !== data.chat?.id;
  ui("loading").hidden = true;
  for (const id of confirmed) {
    if (!data.running.includes(id)) {
      confirmed.delete(id);
      document.dispatchEvent(new Event("workbench:home"));
    }
  }
  if (different && !keepEditor) saveDraft();
  if (!visible() && running.some(id => !data.running.includes(id))) {
    ball.classList.add("unread");
  }
  const listChanged = different || !loaded || JSON.stringify(data.chats) !== JSON.stringify(chats);
  loaded = true;
  chat = data.chat;
  chats = data.chats;
  if (!ui("find").value.trim()) allChats = chats;
  tasks = data.jobs;
  settings.update(data);
  running = data.running;
  ui("fallback").parentElement.hidden = !data.fallbackAvailable;
  if (different && !keepEditor) loadDraft(drafts.get(chat?.id));
  if (!data.fallbackAvailable) ui("fallback").checked = false;
  ball.classList.toggle("busy", Boolean(running.length));
  if (listChanged) renderList();
  renderChat();
  schedule();
}

function post(payload) {
  return api("/api/agent", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload) });
}

async function refresh(id = chat?.id, switching = false) {
  if (pending) return;
  if (switching || !loaded) ui("loading").hidden = false;
  if (switching) {
    pending = true;
    clearTimeout(timer);
    clearTimeout(searchTimer);
    ui("compose").inert = true;
    ui("find").disabled = true;
    updateInput();
  }
  const current = ++sequence;
  const query = ui("find").value.trim();
  try {
    const params = new URLSearchParams();
    if (id) params.set("id", id);
    if (readingNote) params.set("note", readingNote);
    const data = await (query ? post({ action: "search", id, value: query })
      : api("/api/agent" + (params.size ? "?" + params : "")));
    if (current !== sequence) return;
    if (!loaded || !ui("reload").hidden) report();
    if (switching && (!pageOpen() || !wide.matches)) historyPanel(false);
    applyData(data);
    if (readingNote) {
      readingNote = null;
      if (data.reference) addReference(data.reference);
      else report("这份笔记已不可用，请重新选择资料。");
    }
  } catch (error) {
    if (current !== sequence) return;
    if (switching) historyPanel(false);
    if (error.status === 404 && id) {
      drafts.delete(id);
      report(error.message);
      if (chat?.id === id) {
        chat = null;
        loadDraft();
        renderChat();
      }
      schedule(1);
      return;
    }
    report(error.message || "读取对话失败。", true);
    if (loaded && ![401, 403].includes(error.status)) schedule(5000);
  } finally {
    if (current === sequence) ui("loading").hidden = true;
    if (switching) {
      pending = false;
      ui("compose").inert = false;
      ui("find").disabled = false;
      updateInput();
    }
  }
}

function selectChat(id) {
  if (pending) return;
  popover();
  report();
  if (id) return refresh(id, true);
  ++sequence;
  if (chat) saveDraft();
  chat = null;
  ui("find").value = "";
  loadDraft();
  drafts.delete(undefined);
  renderChat();
  filterList(false);
  refresh();
  if (!pageOpen() || !wide.matches) historyPanel(false);
  input.focus({ preventScroll: true });
}

function filterList(showArchive) {
  archived = showArchive;
  ui("recent").setAttribute("aria-pressed", String(!archived));
  ui("archived").setAttribute("aria-pressed", String(archived));
  renderList();
}

async function change(action, fields = {}, keepOptions = false) {
  if (pending || (!loaded && action !== "importWechat")) return false;
  pending = true;
  clearTimeout(timer);
  ++sequence;
  if (!keepOptions) popover();
  report();
  updateInput();
  try {
    const id = chat?.id;
    const data = await post({ action, id, ...fields });
    if (action === "confirm") confirmed.add(id);
    ui("find").value = "";
    applyData(data, action === "send");
    if (action === "delete") drafts.delete(id);
    filterList(Boolean(chat?.archived));
    return true;
  } catch (error) {
    if (keepOptions) popover();
    report(error.message || "暂时无法连接，请重试。", true);
    schedule(5000);
    return false;
  } finally {
    pending = false;
    updateInput();
  }
}

async function send(text, refs, clear, attachmentIds, mode) {
  if (!text.trim() || pending || active() || !loaded) return;
  const config = settings.request();
  if (!clear) config.mode = mode || "chat";
  if (clear && uploads.blocked()) return;
  const normal = config.mode === "chat";
  const message = { ...config, text: text.trim(), context: ui("workspace").checked && normal ? refs : [],
    attachments: attachmentIds ?? (clear ? uploads.ids() : []),
    tools: { workspace: ui("workspace").checked, web: normal && ui("web").checked }, useFallback: normal && ui("fallback").checked };
  const key = JSON.stringify([chat?.id, message]);
  if (unsent?.key !== key) unsent = { key, turn: crypto.randomUUID() };
  const draft = input.value;
  if (!await change("send", { ...message, turn: unsent.turn })) return;
  unsent = null;
  if (clear && input.value === draft) input.value = "";
  if (clear) {
    drafts.delete(undefined);
    uploads.clear();
    if (!normal) { ui("mode").value = "chat"; settings.permissions(); }
  }
  updateInput();
  scroll.scrollTop = scroll.scrollHeight;
  if (matchMedia("(pointer: fine)").matches) input.focus({ preventScroll: true });
}

function addReference(item) {
  if (context.some(ref => ref.id === item.id && ref.type === item.type)) return;
  if (context.length === 5) { report("每次最多引用 5 项资料。"); return; }
  context.push(item);
  drawContext();
}

function renderFiles() {
  const term = ui("filter").value.trim().toLowerCase();
  const choices = files.filter(item => item.title.toLowerCase().includes(term));
  ui("files").replaceChildren(...choices.map(item => {
    const label = { task: "视频", goal: "目标", wiki: "知识页", plugin: "插件", chat: "对话" }[item.type];
    const row = element("button", "", label + " · " + item.title);
    row.onclick = () => { addReference(item); popover(); input.focus({ preventScroll: true }); };
    return row;
  }));
  if (!choices.length) ui("files").textContent = "没有匹配的资料";
}

async function picker() {
  if (!loaded || !ui("workspace").checked) return;
  popover("picker");
  if (ui("picker").hidden) return;
  ui("filter").value = "";
  ui("filter").focus({ preventScroll: true });
  ui("files").textContent = "正在读取…";
  try {
    const [{ tasks }, { goals }, wiki] = await Promise.all([api("/api/tasks"), api("/api/goals"), api("/api/wiki").catch(() => null)]);
    files = [...goals.map(({ id, title }) => ({ type: "goal", id, title })),
      ...settings.plugins().filter(p => p.enabled && !p.offline).map(p => ({ type: "plugin", id: p.plugin, title: p.plugin })),
      ...allChats.filter(row => row.id !== chat?.id).map(({ id, title }) => ({ type: "chat", id, title })),
      ...(wiki?.pages ?? []).map(p => ({ type: "wiki", id: p.name, title: p.name })),
      ...tasks.map(task => ({
      type: "task", id: task.task_id, title: task.note_title || task.source?.title || task.label || "视频投递"
    }))];
    renderFiles();
  } catch (error) { ui("files").textContent = error.message; }
}

function closePanel() {
  if (!panel.open) return;
  panel.close();
  noteLink?.setAttribute("aria-expanded", "false");
  ball.setAttribute("aria-expanded", "false");
  popover();
}

function openPanel({ detail = {} }) {
  if (panel.open && !detail.fresh && !detail.ticket) { closePanel(); return; }
  if (!pageOpen() && !panel.open) {
    if (noteId && matchMedia("(max-width: 600px), (max-height: 500px)").matches) panel.showModal();
    else panel.show();
    noteLink?.setAttribute("aria-expanded", "true");
    ball.setAttribute("aria-expanded", "true");
    historyPanel(false);
    if (ball.classList.contains("unread")) scroll.scrollTop = scroll.scrollHeight;
  }
  ball.classList.remove("unread");
  if (detail.ticket && !pending) {
    change("importWechat", { ticket: detail.ticket });
  } else if (detail.fresh && !pending) {
    selectChat();
    if (detail.reference) addReference(detail.reference);
  } else refresh();
  updateInput();
  input.focus({ preventScroll: true });
}

function setRoute() {
  if (!page) return;
  if (page.hidden && view.parentNode === page) {
    panel.append(view);
    popover();
    historyPanel(false);
  } else if (!page.hidden && view.parentNode !== page) {
    closePanel();
    page.append(view);
    ball.classList.remove("unread");
    historyPanel(wide.matches);
    refresh();
    updateInput();
  }
}

window.addEventListener("agent:open", openPanel);
window.addEventListener("agent:route", setRoute);
window.addEventListener("wechat:open", closePanel);
wide.addEventListener("change", () => historyPanel(wide.matches && pageOpen()));
document.addEventListener("visibilitychange", () => { if (!document.hidden && (visible() || running.length)) refresh(); });
view.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing) return;
  if (view.querySelector(".ag-pop:not([hidden])")) popover();
  else if (view.classList.contains("show-history")) historyPanel(false);
  else if (panel.open) { closePanel(); ball.focus({ preventScroll: true }); }
  else return;
  event.preventDefault();
});
document.addEventListener("pointerdown", event => {
  if (!event.target.closest(".ag-pop, #ag-settings, #ag-more, #ag-add")) popover();
});
ui("new").onclick = () => selectChat();
ui("close").onclick = () => { closePanel(); ball.focus({ preventScroll: true }); };
if (noteLink) {
  noteLink.setAttribute("aria-controls", panel.id);
  noteLink.setAttribute("aria-expanded", "false");
  noteLink.onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openAgent();
  };
  panel.addEventListener("cancel", event => { event.preventDefault(); closePanel(); });
  ui("expand").onclick = () => {
    const expanded = panel.classList.toggle("expanded");
    ui("expand").title = expanded ? "还原浮窗" : "展开对话";
    ui("expand").setAttribute("aria-label", ui("expand").title);
    updateInput();
  };
} else {
  ui("expand").onclick = async () => (await import("./navigation.js")).openWorkspaceRoute("/#agent");
}
ui("history").onclick = () => historyPanel(!view.classList.contains("show-history"));
ui("back").onclick = () => historyPanel(false);
ui("find").oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refresh(), 250);
};
ui("recent").onclick = () => filterList(false);
ui("archived").onclick = () => filterList(true);
ui("more").onclick = () => popover("operations");
ui("rename").onclick = () => {
  const value = window.prompt("对话标题（最多 100 字）", chat.title)?.trim();
  if (value) change("rename", { value });
};
ui("pin").onclick = () => change("pin", { value: !chat.pinned });
ui("archive").onclick = ui("restore").onclick = () => change("archive", { value: !chat.archived });
ui("delete").onclick = () => {
  if (window.confirm("删除「" + chat.title + "」和全部消息？关联后台任务也会停止并移除，已生成的源码草案和已保存的记忆保留。")) change("delete");
};
ui("settings").onclick = () => { settings.tab("access"); popover("options"); };
ui("options").onchange = event => {
  if (event.target === ui("mode") && event.target.value !== "chat" && (uploads.snapshot().length || context.length)) {
    event.target.value = "chat";
    popover();
    report("请先移除附件和引用，再选择后台撰写或开发方案。");
  }
  settings.permissions();
  if (!ui("workspace").checked) { context = []; drawContext(); }
  updateInput();
};
ui("add").onclick = picker;
ui("filter").oninput = renderFiles;
ui("dismiss").onclick = () => { popover(); input.focus(); };
ui("reload").onclick = () => refresh();
ui("compose").onsubmit = event => {
  event.preventDefault();
  if (active()) change("stop", { turn: chat.turns.at(-1).id });
  else send(input.value, context, true);
};
input.oninput = event => {
  if (!event.isComposing && event.data === "@" && !ui("add").disabled &&
      /(?:^|\s)@$/.test(input.value.slice(0, input.selectionStart))) {
    input.setRangeText("", input.selectionStart - 1, input.selectionStart, "end");
    picker();
  }
  updateInput();
};
input.onkeydown = event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
      !matchMedia("(pointer: coarse)").matches) {
    event.preventDefault();
    if (!active()) ui("compose").requestSubmit();
  }
};
for (const button of view.querySelectorAll("[data-prompt]")) {
  button.onclick = () => { input.value = button.dataset.prompt; updateInput(); input.focus(); };
}
loadDraft();
renderChat();
setRoute();
