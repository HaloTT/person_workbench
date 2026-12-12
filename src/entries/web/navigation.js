import { setupWechatComposer, wechatComposerMarkup } from "./wechat-compose.js";
import { setupWechatTasks, wechatTaskMarkup } from "./wechat-tasks.js";
import { followLiveRegions } from "./plugin-live.js";
import { workspaceFetch } from "./workspace-request.js";

export const $ = (id) => document.getElementById(id);

export function message(element, value, error = false) {
  element.hidden = !value;
  element.classList.toggle("error", error);
  if (element.textContent !== value) element.textContent = value;
}

export function requestError(code, data) {
  if (code === 401) location.replace("/");
  const detail = typeof data?.error === "string" ? data.error : data?.error?.message ?? data?.message;
  return Object.assign(new Error(typeof detail === "string" && detail ? detail : `请求失败（HTTP ${code}）。`), { status: code });
}

export async function api(path, options = {}) {
  const response = await workspaceFetch(path, { ...options, cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw requestError(response.status, result);
  return result;
}

export function element(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export function localLink(url, title) {
  if (!url) return null;
  try {
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin || !["http:", "https:"].includes(target.protocol)) return null;
    const link = element("a", "action-link", title);
    link.href = target.href;
    return link;
  } catch { return null; }
}

export function activityTimestamp(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  const time = new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp);
  return Number.isNaN(time.getTime()) ? null : time;
}

const wechatMarkup = `
  <dialog id="wechat-panel" class="wechat-panel wb-glass" aria-labelledby="wechat-title">
    <header id="wechat-head" class="wechat-head">
      <button id="wechat-close" class="wechat-close" type="button" aria-label="关闭微信会话" autofocus>×</button>
      <h2 id="wechat-title">微信会话</h2>
      <small id="wechat-health-label" title="最近一次成功轮询时间（北京时间）"></small>
      <button id="wechat-settings-toggle" class="wechat-settings-toggle" type="button" aria-label="微信助手设置" aria-controls="wechat-settings" aria-expanded="false" title="微信助手设置"><span aria-hidden="true">⚙︎</span></button>
    </header>
    ${wechatTaskMarkup}
    <section id="wechat-settings" class="wechat-settings" aria-labelledby="wechat-settings-title" hidden>
      <div class="wechat-settings-heading">
        <h3 id="wechat-settings-title">微信助手能力</h3>
        <p>更改会自动保存，对新发给微信助手的消息生效。</p>
      </div>
      <fieldset id="wechat-capability-list" class="wechat-capability-list" aria-labelledby="wechat-settings-title" disabled>
        <label class="wechat-capability" for="wechat-conversation">
          <span><strong id="wechat-conversation-label">日常对话与文字处理</strong><small id="wechat-conversation-description">聊天、起草、改写、翻译和整理文字。</small></span>
          <input id="wechat-conversation" name="conversation" type="checkbox" role="switch" aria-labelledby="wechat-conversation-label" aria-describedby="wechat-conversation-description">
        </label>
        <label class="wechat-capability" for="wechat-conversation-history">
          <span><strong id="wechat-conversation-history-label">近期对话记忆</strong><small id="wechat-conversation-history-description">参考近期微信对话和已共享偏好。可说「接着网页对话《标题》聊」。</small></span>
          <input id="wechat-conversation-history" name="conversationHistory" type="checkbox" role="switch" aria-labelledby="wechat-conversation-history-label" aria-describedby="wechat-conversation-history-description">
        </label>
        <label class="wechat-capability" for="wechat-plugin-tools">
          <span><strong id="wechat-plugin-tools-label">插件工具</strong><small id="wechat-plugin-tools-description">允许微信助手查询插件，或按本人明确要求办理。网页授权单独管理。</small></span>
          <input id="wechat-plugin-tools" name="pluginTools" type="checkbox" role="switch" aria-labelledby="wechat-plugin-tools-label" aria-describedby="wechat-plugin-tools-description">
        </label>
        <label class="wechat-capability" for="wechat-wiki-auto-save">
          <span><strong id="wechat-wiki-label">自动保存有出处的问答到 Wiki</strong><small id="wechat-wiki-description">默认关闭。仍可在本人微信回复「保存问答 #编号」或「撤销保存 #编号」。</small></span>
          <input id="wechat-wiki-auto-save" name="wikiAutoSave" type="checkbox" role="switch" aria-labelledby="wechat-wiki-label" aria-describedby="wechat-wiki-description">
        </label>
        <label class="wechat-capability" for="wechat-web-search">
          <span><strong id="wechat-web-search-label">联网搜索</strong><small id="wechat-web-search-description">查询公开网页上的最新信息，并附上来源。</small></span>
          <input id="wechat-web-search" name="webSearch" type="checkbox" role="switch" aria-labelledby="wechat-web-search-label" aria-describedby="wechat-web-search-description">
        </label>
        <label class="wechat-capability" for="wechat-video-submission">
          <span><strong id="wechat-video-submission-label">微信视频投递</strong><small id="wechat-video-submission-description">接收抖音分享链接、录屏和视频文件。</small></span>
          <input id="wechat-video-submission" name="videoSubmission" type="checkbox" role="switch" aria-labelledby="wechat-video-submission-label" aria-describedby="wechat-video-submission-description">
        </label>
        <label class="wechat-capability" for="wechat-video-lookup">
          <span><strong id="wechat-video-lookup-label">视频笔记与结果查询</strong><small id="wechat-video-lookup-description">查投递进度、笔记摘要和片段时间码，或重新领取附件。</small></span>
          <input id="wechat-video-lookup" name="videoLookup" type="checkbox" role="switch" aria-labelledby="wechat-video-lookup-label" aria-describedby="wechat-video-lookup-description">
        </label>
        <label class="wechat-capability" for="wechat-goal-lookup">
          <span><strong id="wechat-goal-lookup-label">工作台目标查询</strong><small id="wechat-goal-lookup-description">查看正在关注的目标和已确认的计划。</small></span>
          <input id="wechat-goal-lookup" name="goalLookup" type="checkbox" role="switch" aria-labelledby="wechat-goal-lookup-label" aria-describedby="wechat-goal-lookup-description">
        </label>
        <label class="wechat-capability" for="wechat-assistant-status">
          <span><strong id="wechat-assistant-status-label">助手任务进度</strong><small id="wechat-assistant-status-description">查询已经提交的助手任务状态和结果。</small></span>
          <input id="wechat-assistant-status" name="assistantStatus" type="checkbox" role="switch" aria-labelledby="wechat-assistant-status-label" aria-describedby="wechat-assistant-status-description">
        </label>
        <label class="wechat-capability" for="wechat-development">
          <span><strong id="wechat-development-label">开发任务</strong><small id="wechat-development-description">接受明确委托，在隔离的本地源码副本生成开发草案。</small></span>
          <input id="wechat-development" name="development" type="checkbox" role="switch" aria-labelledby="wechat-development-label" aria-describedby="wechat-development-description">
        </label>
      </fieldset>
      <p id="wechat-settings-status" class="wechat-settings-status" role="status" hidden></p>
      <button id="wechat-settings-retry" class="text-btn" type="button" hidden>重新读取设置</button>
    </section>
    <div id="wechat-scroll" class="wechat-scroll">
      <p id="wechat-notice" class="wechat-notice" role="status">正在读取会话…</p>
      <button id="wechat-retry" class="text-btn" type="button" hidden>重新读取</button>
      <ol id="wechat-entries" class="wechat-entries" aria-label="微信消息和回复"></ol>
    </div>
    ${wechatComposerMarkup}
  </dialog>
`;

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

export function openAgent(fresh = false) {
  window.dispatchEvent(new CustomEvent("agent:open", { detail: { fresh } }));
}

function enableAgentLauncher(button) {
  let drag;
  let moved = false;
  let touchTap;
  button.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    const { left, top, width, height } = button.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
      centerX: left + width / 2, centerY: top + height / 2 };
    moved = false;
    touchTap = undefined;
    if (event.pointerType === "mouse") button.setPointerCapture(event.pointerId);
  });
  window.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!moved) {
      if (Math.hypot(dx, dy) < 6) return;
      moved = true;
      if (!button.hasPointerCapture(event.pointerId)) button.setPointerCapture(event.pointerId);
      button.classList.add("is-dragging");
    }
    button.style.setProperty("--agent-x", `${drag.centerX + dx}px`);
    button.style.setProperty("--agent-y", `${drag.centerY + dy}px`);
  }, { passive: true });
  function finishDrag(event) {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    if (!moved) {
      if (event.type === "pointerup" && event.pointerType === "touch" && button.contains(event.target)) {
        touchTap = { id: event.pointerId, time: event.timeStamp };
        openAgent();
      }
      return;
    }
    const { left, top, width, height } = button.getBoundingClientRect();
    button.style.setProperty("--agent-x", `${left + width / 2}px`);
    button.style.setProperty("--agent-y", `${top + height / 2}px`);
    button.classList.remove("is-dragging");
  }
  window.addEventListener("pointerup", finishDrag);
  window.addEventListener("pointercancel", finishDrag);
  button.addEventListener("click", event => {
    if (event.detail === 0) { openAgent(); return; }
    if (moved || (touchTap && (event.pointerId === touchTap.id ||
        (!event.pointerType && event.timeStamp - touchTap.time < 500)))) return;
    openAgent();
  });
}

export function openWechatTasks(kind, id) {
  document.dispatchEvent(new CustomEvent("workbench:open-wechat-tasks", { detail: { kind, id } }));
}

export function setupWechatPanel({ onActivity, onActivityUnavailable } = {}) {
  document.querySelector('[data-wechat-panel]').innerHTML = wechatMarkup;
  const launcher = $("wechat-launcher");
  const panel = $("wechat-panel");
  const badge = $("wechat-unread");
  const list = $("wechat-entries");
  const scroll = $("wechat-scroll");
  const title = $("wechat-title");
  const endpoint = "/api/wechat/conversation";
  const compose = $("wechat-compose");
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
  const composer = setupWechatComposer(compose, {
    message,
    send({ file, source, id, text }) {
      if (!file) return api(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, text }) });
      return api(endpoint + "/attachment", { method: "POST", headers: {
        "Content-Type": "application/octet-stream", "X-Wechat-Message-Id": id,
        "X-Wechat-Attachment-Source": source, "X-Wechat-Filename": encodeURIComponent(file.name),
      }, body: file });
    },
    onSent() {
      jumpToLatest = true;
      refresh();
    },
  });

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

  const tasks = setupWechatTasks({ $, api, element, message, refresh, show: showSection });

  function showSection(section, target) {
    const open = section === "settings";
    tasks.select(section, target);
    settings.hidden = !open;
    scroll.hidden = section !== "chat";
    compose.hidden = scroll.hidden;
    if (scroll.hidden) composer.suspend();
    else if (panel.open) composer.update();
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
    launcher.title = count ? `微信会话，${count} 条未读` : "微信会话";
    launcher.setAttribute("aria-label", launcher.title);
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

  function timeline(entries, outgoing) {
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
    for (const item of outgoing.slice().reverse()) {
      const at = messageTime(item.time);
      messages.push({ entry: {}, id: item.id, kind: "manual", body: item.text, at, orderTime: at ?? anchor,
        status: item.state, attachment: item.attachment });
    }
    return messages.sort((a, b) => a.orderTime - b.orderTime ||
      (a.entry.ticket ?? Infinity) - (b.entry.ticket ?? Infinity));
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
    if (entry.ticket !== undefined) row.dataset.ticket = entry.ticket;
    row.dataset.messageId = message.id ?? entry.ticket + ":" + kind;
    const content = element("div", "wechat-message");
    content.setAttribute("role", "group");
    content.setAttribute("aria-label", owner ? appearance?.ownerName || "你" : "工作台");
    if (message.attachment) {
      const label = { image: "照片", file: "文件", voice: "语音录音" }[message.attachment];
      const bubble = element("p", "wechat-reply wechat-attachment-bubble");
      bubble.append(element("strong", "", label), element("span", "", body));
      content.append(bubble);
    } else if (body) content.append(kind === "reply" ? replyBubble(body) : element("p", owner ? "wechat-text" : "wechat-reply", body));
    if (kind === "manual") {
      const label = { pending: "等待发送到微信", sent: "已发送到微信", undelivered: "发送到微信失败" }[status];
      if (label) content.append(element("span", "wechat-meta", label));
    } else if (status === "pending" || status === "undelivered") {
      content.append(element("span", "wechat-meta", stateLabels[status]));
    }
    if (trace && entry.events?.length) {
      if (kind === "trace" && ["new", "tracking", "assistant_running"].includes(entry.state)) {
        content.append(element("span", "wechat-meta", stateLabels[entry.state]));
      }
      content.append(traceFor(entry.events, expanded));
    }
    if (kind === "reply" && entry.ticket && entry.text && entry.reply && !/工作台登录|登录码|备用码|\/session\/open/u.test(entry.text + entry.reply)) {
      const button = element("button", "text-btn wechat-continue", "在 Agent 中继续");
      button.type = "button";
      button.onclick = () => window.dispatchEvent(new CustomEvent("agent:open", { detail: { ticket: entry.ticket } }));
      content.append(button);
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

  function renderEntries(entries, outgoing, appearance) {
    const today = localDay(new Date());
    const next = today + ":" + JSON.stringify([entries, outgoing, appearance]);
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
      for (const chat of timeline(entries, outgoing)) {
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
    const full = panel.open && !scroll.hidden;
    const operations = panel.open && tasks.update(controller.signal);
    let marking = false;
    try {
      const data = await api(full ? endpoint : endpoint + "?summary=1", { signal: controller.signal });
      if (controller.signal.aborted || (panel.open && !scroll.hidden) !== full || document.hidden) return;
      setBadge(data);
      const version = JSON.stringify([data.available, data.latestTicket, data.latestNotification]);
      if (!full) {
        if (onActivity && activityVersion !== version) {
          const activity = data.available ? await api(endpoint, { signal: controller.signal }) : { available: false, entries: [] };
          if (!controller.signal.aborted && Array.isArray(activity.entries)) {
            onActivity(activity);
            activityVersion = version;
          }
        }
        return;
      }
      if (!Array.isArray(data.entries)) throw new Error("暂时无法读取会话内容。");
      onActivity?.(data);
      activityVersion = version;
      const entries = data.available ? data.entries : [];
      const outgoing = data.outgoing ?? [];
      $("wechat-retry").hidden = true;
      message($("wechat-notice"), !data.available ? "暂未连接到微信会话。" : entries.length || outgoing.length ? "" : "还没有收到微信消息。");
      renderEntries(entries, outgoing, data.appearance);
      const through = data.latestNotification;
      if (data.unread && entries.length && Number.isSafeInteger(through) && through > 0) {
        marking = true;
        const seen = await api(endpoint + "/seen", { method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body: JSON.stringify({ through }) });
        if (!controller.signal.aborted && panel.open && !scroll.hidden && !document.hidden) setBadge(seen);
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (full) {
        const reason = marking ? "已载入消息，未能标为已读。" : "微信会话更新失败。";
        message($("wechat-notice"), reason + " " + failure.message, true);
        $("wechat-retry").hidden = false;
      } else {
        launcher.title = "暂时无法更新微信会话，点击重新读取";
        onActivityUnavailable?.();
      }
    } finally {
      await operations;
      if (activeRequest === controller) {
        activeRequest = null;
        if (!document.hidden) pollTimer = setTimeout(refresh, 4000);
      }
    }
  }

  enableWechatPanelDrag(panel, $("wechat-head"));
  window.addEventListener("agent:open", () => {
    setMenu(false);
    panel.close();
  });
  function openPanel(section, target) {
    setMenu(false);
    window.dispatchEvent(new Event("wechat:open"));
    if (!panel.open) panel.show();
    launcher.setAttribute("aria-expanded", "true");
    if (section === "chat") jumpToLatest = true;
    showSection(section, target);
  }
  document.addEventListener("workbench:open-wechat-tasks", event => openPanel("tasks", event.detail));
  launcher.addEventListener("click", () => {
    if (panel.open) panel.close();
    else openPanel("chat");
  });
  $("wechat-close").addEventListener("click", () => panel.close());
  $("wechat-retry").addEventListener("click", refresh);
  settingsButton.addEventListener("click", () => showSection(settings.hidden ? "settings" : "chat"));
  for (const input of capabilitySwitches) input.addEventListener("change", () => syncCapabilities(input));
  settingsRetry.addEventListener("click", () => syncCapabilities());
  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    if (!scroll.hidden) {
      if (!composer.dismissTools()) panel.close();
    }
    else {
      showSection("chat");
      settingsButton.focus({ preventScroll: true });
    }
  });
  panel.addEventListener("close", () => {
    composer.suspend();
    showSection("chat");
    launcher.setAttribute("aria-expanded", "false");
    if (document.activeElement === document.body || panel.contains(document.activeElement)) launcher.focus({ preventScroll: true });
  });
  document.addEventListener("visibilitychange", refresh);
  refresh();
}

const agentLauncher = $("agent-launcher");
const agentPage = $("agent-page");
enableAgentLauncher(agentLauncher);

const rail = document.querySelector(".workspace-rail");
const toggle = document.querySelector(".rail-toggle");
const menus = $("plugin-menus");
const pluginRegion = $("plugin-workspace");
const pageStatus = $("plugin-status");
const retry = $("plugin-retry");
const homeTitle = document.title;
const pluginPath = /^\/plugins\/([^/]+)(?:\/([a-z0-9-]+))?\/?$/u;
let pluginNavigation;
let activeFrame;
let pendingFrame;
let stopLiveRegions;
let frameTimeout;
let framePath;
let workspaceKeyListener;
const workspaceKeyEvents = ["keydown", "keyup"];

export function onWorkspaceKey(listener) {
  workspaceKeyListener = listener;
  for (const type of workspaceKeyEvents) document.addEventListener(type, listener);
}

export function workspacePluginPages() {
  return (pluginNavigation?.plugins ?? []).filter(plugin => !plugin.unavailable).flatMap(plugin =>
    plugin.pages.map((page, index) => ({
      title: page.title, plugin: plugin.title, id: page.id, overview: index === 0 && plugin.pages.length > 1,
      path: `/plugins/${encodeURIComponent(plugin.id)}/${page.id}`,
    })));
}

function setMenu(open) {
  rail.classList.toggle("is-open", open);
  toggle.setAttribute("aria-expanded", String(open));
}
toggle.addEventListener("click", () => setMenu(toggle.getAttribute("aria-expanded") !== "true"));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && rail.classList.contains("is-open") && toggle.getClientRects().length) {
    setMenu(false);
    toggle.focus();
  }
});
rail.addEventListener("click", event => {
  if (event.target.closest("a")) setMenu(false);
});

function menuLink(href, title, className) {
  const link = document.createElement("a");
  link.href = href;
  link.className = className;
  link.textContent = title;
  return link;
}

function pluginMenu(plugin) {
  const encoded = encodeURIComponent(plugin.id);
  const base = "/plugins/" + encoded;
  const group = element("div", "rail-group");
  group.dataset.pluginId = encoded;
  const parent = menuLink(base, plugin.title, "rail-link");
  const icon = element("span", "rail-icon", "◇");
  icon.setAttribute("aria-hidden", "true");
  parent.prepend(icon);
  group.append(parent);
  if (plugin.pages.length) {
    const links = element("div", "rail-submenu");
    for (const page of plugin.pages) links.append(menuLink(base + "/" + page.id, page.title, "rail-sublink"));
    group.append(links);
  }
  return group;
}

function showStatus(text, canRetry = false) {
  message($("plugin-message"), text);
  pageStatus.hidden = !text;
  retry.hidden = !canRetry;
}

function discardPendingFrame() {
  stopLiveRegions?.();
  stopLiveRegions = undefined;
  clearTimeout(frameTimeout);
  pendingFrame?.remove();
  pendingFrame = undefined;
}

function showPluginFrame(path, title, { ownerForm, liveRegions }) {
  if (path === framePath) return;
  discardPendingFrame();
  framePath = path;
  showStatus("正在读取插件页面…");
  if (activeFrame) activeFrame.inert = true;
  const frame = element("iframe", "plugin-frame plugin-frame--pending");
  pendingFrame = frame;
  frame.title = title;
  frame.inert = true;
  frame.sandbox.add("allow-forms", "allow-top-navigation-by-user-activation");
  // Owner forms and host-managed updates need same-origin access. Plugin scripts stay disabled.
  if (ownerForm || liveRegions) frame.sandbox.add("allow-same-origin");
  frame.addEventListener("load", () => {
    if (pendingFrame !== frame) return;
    clearTimeout(frameTimeout);
    activeFrame?.remove();
    pendingFrame = undefined;
    activeFrame = frame;
    frame.id = "plugin-frame";
    frame.classList.remove("plugin-frame--pending");
    frame.inert = false;
    showStatus("");
  }, { once: true });
  if (ownerForm || liveRegions) frame.addEventListener("load", () => {
    if (activeFrame !== frame || !workspaceKeyListener) return;
    for (const type of workspaceKeyEvents) frame.contentDocument?.addEventListener(type, workspaceKeyListener);
  });
  if (liveRegions) stopLiveRegions = followLiveRegions(frame, new URL(path, location.href));
  frameTimeout = setTimeout(() => {
    discardPendingFrame();
    framePath = undefined;
    showStatus("读取插件页面超时。", true);
  }, 15000);
  frame.src = path;
  pluginRegion.append(frame);
}

function renderRoute() {
  const [, id, pageId] = pluginPath.exec(location.pathname) || [];
  const wasPlugin = document.body.classList.contains("plugin-shell");
  const wasWiki = !$("wiki").hidden;
  const wasLibrary = !$("library").hidden;
  const wasAgent = !agentPage.hidden;
  const wiki = !id && /^#wiki(?:\/|$)/.test(location.hash);
  const agent = !id && location.hash === "#agent";
  const library = !id && location.hash === "#library";
  const storage = !id && location.hash === "#storage";
  $("wiki").hidden = !wiki;
  $("library").hidden = !library;
  $("top").hidden = wiki || library || storage || agent;
  agentPage.hidden = !agent;
  agentLauncher.hidden = agent;
  document.body.classList.toggle("agent-shell", agent);
  document.body.classList.toggle("plugin-shell", Boolean(id));
  const plugin = pluginNavigation?.plugins.find(item => encodeURIComponent(item.id) === id);
  const page = pageId ? plugin?.pages.find(item => item.id === pageId) : plugin?.pages[0];
  const selected = id ? page && `/plugins/${id}/${page.id}` : wiki ? "/#wiki" : `/` + location.hash;
  for (const link of rail.querySelectorAll("a[aria-current]")) link.removeAttribute("aria-current");
  for (const link of rail.querySelectorAll("a")) {
    if (link.getAttribute("href") === selected) link.setAttribute("aria-current", "page");
  }
  for (const group of menus.querySelectorAll(".rail-group")) group.firstElementChild.classList.toggle("is-active", group.dataset.pluginId === id);
  const title = page ? `${page.title} · ${plugin.title}` : wiki ? "知识库" : library ? "资料库" : agent ? "Agent 对话" : "";
  document.title = title ? `${title} · 个人工作台` : homeTitle;
  if (wasAgent !== agent) window.dispatchEvent(new Event("agent:route"));
  if (library && !wasLibrary) document.dispatchEvent(new Event("workbench:library"));
  if (wiki || wasWiki) document.dispatchEvent(new Event("workbench:wiki"));
  if (!id) {
    discardPendingFrame();
    activeFrame?.remove();
    activeFrame = undefined;
    framePath = undefined;
    if (!$("top").hidden && (wasPlugin || wasWiki || wasLibrary || wasAgent)) document.dispatchEvent(new Event("workbench:home"));
  } else if (page) {
    const ownerForm = pluginNavigation.remoteSession && page.remoteForm === true;
    const base = ownerForm ? "/api" : pluginNavigation.frameBase ?? "/api";
    showPluginFrame(`${base}/plugins/${id}/pages/${page.id}${location.search}${location.hash}`, page.title,
      { ownerForm, liveRegions: page.liveRegions === true });
  } else if (pluginNavigation) {
    discardPendingFrame();
    activeFrame?.remove();
    activeFrame = undefined;
    framePath = undefined;
    showStatus(plugin?.unavailable ? "插件工作台暂不可用。" : "该插件暂无工作台页面。");
  }
  document.dispatchEvent(new Event("workbench:route"));
}

export function openWorkspaceRoute(path, focus = true) {
  const url = new URL(path, location.href);
  if (url.origin !== location.origin || (url.pathname !== "/" && !pluginPath.test(url.pathname))) return;
  setMenu(false);
  if (url.href !== location.href) history.pushState(null, "", url.href);
  renderRoute();
  const target = !agentPage.hidden ? agentPage : !$("wiki").hidden ? $("wiki") : url.hash && document.getElementById(url.hash.slice(1));
  if (target) target.scrollIntoView();
  else window.scrollTo(0, 0);
  if (focus) {
    (url.pathname === "/" ? target || $("top") : pluginRegion).focus({ preventScroll: true });
  }
  return true;
}

document.addEventListener("click", event => {
  const link = event.target.closest(".workspace-rail a, a.brand, #wiki a[href^='/#']");
  if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey ||
      (link.target && link.target !== "_self")) return;
  if (openWorkspaceRoute(link.href, Boolean(toggle.getClientRects().length))) event.preventDefault();
});
window.addEventListener("popstate", renderRoute);
window.addEventListener("hashchange", renderRoute);

const logout = $("remote-logout");
logout.addEventListener("submit", async event => {
  event.preventDefault();
  const button = logout.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  try {
    const response = await workspaceFetch(logout.action, { method: "POST" });
    if (!response.ok || !response.redirected) throw new Error("退出未完成。");
    location.replace("/");
  } catch {
    button.disabled = false;
    window.alert("暂时无法退出工作台，请重试。");
  }
});

async function loadPluginNavigation() {
  try {
    pluginNavigation = await api("/api/workbench/plugins");
    logout.hidden = !pluginNavigation.remoteSession;
    menus.replaceChildren(...pluginNavigation.plugins.map(pluginMenu));
    renderRoute();
    document.dispatchEvent(new Event("workbench:plugins-loaded"));
  } catch {
    const retryMenu = element("button", "text-btn", "重试读取插件菜单");
    retryMenu.type = "button";
    retryMenu.addEventListener("click", loadPluginNavigation, { once: true });
    menus.replaceChildren(retryMenu);
    showStatus("暂时无法读取插件页面。", true);
  } finally {
    toggle.disabled = false;
  }
}

retry.addEventListener("click", () => pluginNavigation ? renderRoute() : loadPluginNavigation());
renderRoute();
document.addEventListener("DOMContentLoaded", () => window.dispatchEvent(new Event("agent:route")), { once: true });
loadPluginNavigation();
