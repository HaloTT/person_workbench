export const wechatTaskMarkup = `
  <nav class="wechat-sections" aria-label="微信助手">
    <button type="button" data-wechat-section="chat" aria-pressed="true">会话</button>
    <button type="button" data-wechat-section="tasks" aria-pressed="false">待处理</button>
    <button type="button" data-wechat-section="notifications" aria-pressed="false">通知记录</button>
    <button type="button" data-wechat-section="health" aria-pressed="false">收件状态</button>
  </nav>
  <section id="wechat-operations" class="wechat-scroll wechat-operations" hidden>
    <form id="wechat-event-search" role="search" hidden>
      <input type="search" maxlength="200" aria-label="按插件或事件编号查询" placeholder="插件或事件编号">
      <button class="text-btn" type="submit">查询</button>
    </form>
    <p id="wechat-operations-feedback" role="status" hidden></p>
    <p id="wechat-operations-status" role="status" hidden></p>
    <button id="wechat-operations-retry" class="text-btn" type="button" hidden>重新读取</button>
    <div id="wechat-operations-items"></div>
    <div id="wechat-event-pages" hidden>
      <button class="text-btn" type="button" id="wechat-event-previous">上一页</button>
      <button class="text-btn" type="button" id="wechat-event-next">下一页</button>
    </div>
  </section>`;

const timeFormat = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium" });
const time = value => Number.isFinite(value) && value > 0 && Number.isFinite(new Date(value).getTime()) ? timeFormat.format(value) : "未知";
const deliveryStates = { sent: "微信已确认发送", paused: "已暂停", expired: "已过期", queued: "已入队", unknown: "状态未知" };
const steps = { card: "图卡", image: "图片", text: "正文", render: "合图", attachment: "附件", note: "笔记" };
const stages = { confirmed: "发送确认", retry: "等待重试", paused: "已暂停", resumed: "恢复发送", expired: "已过期" };
const receivers = { connected: "收件正常", retrying: "正在重连", rebind: "请重新绑定", starting: "正在启动",
  stopped: "收件已停止", stale: "收件状态未更新" };
const plugins = { running: "启动成功", failed: "启动失败", stopped: "已停止", starting: "启动中" };

function eventName(id) {
  try {
    const [plugin, event] = JSON.parse(id.slice("plugin:".length));
    return plugin + " · " + event;
  } catch { return id; }
}

export function setupWechatTasks({ $, api, element, message, show, refresh }) {
  const area = $("wechat-operations");
  const list = $("wechat-operations-items");
  const feedback = $("wechat-operations-feedback");
  const status = $("wechat-operations-status");
  const retry = $("wechat-operations-retry");
  const label = $("wechat-health-label");
  const form = $("wechat-event-search");
  const pages = $("wechat-event-pages");
  const previous = $("wechat-event-previous");
  const next = $("wechat-event-next");
  const tabs = [...document.querySelectorAll("[data-wechat-section]")];
  let current = "chat";
  let target;
  let signature;
  let query = "";
  let nextCursor;
  const cursors = [];
  for (const tab of tabs) tab.addEventListener("click", () => show(tab.dataset.wechatSection));
  retry.addEventListener("click", refresh);

  function changePage() {
    signature = undefined;
    area.scrollTop = 0;
    list.replaceChildren();
    pages.hidden = true;
    message(status, "正在读取通知记录…");
    message(feedback, "");
    refresh();
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    query = form.querySelector("input").value.trim();
    cursors.length = 0;
    changePage();
  });
  previous.addEventListener("click", () => { cursors.pop(); changePage(); });
  next.addEventListener("click", () => { cursors.push(nextCursor); changePage(); });

  function select(section, item) {
    current = section;
    target = item;
    for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.wechatSection === section));
    area.hidden = !["tasks", "notifications", "health"].includes(section);
    form.hidden = section !== "notifications";
    retry.hidden = pages.hidden = true;
    list.replaceChildren();
    area.scrollTop = 0;
    signature = undefined;
    message(status, "正在读取…");
    message(feedback, "");
  }

  function retryButton(item) {
    const button = element("button", "text-btn", "重试发送");
    button.type = "button";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api("/api/wechat/notifications/retry", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: item.id, version: item.version }) });
        message(feedback, "已重新入队，将沿用原消息编号。");
        document.dispatchEvent(new Event("workbench:wechat-tasks-changed"));
      } catch (error) {
        message(feedback, error.message, true);
        button.disabled = false;
      }
      refresh();
    });
    return button;
  }

  function taskItem(item) {
    const row = element("article", "wechat-operation");
    row.dataset.key = item.kind + ":" + item.id;
    row.tabIndex = -1;
    row.append(element("h3", "", item.title), element("p", "wechat-operation-detail", item.detail));
    if (item.commands?.length) {
      row.append(element("p", "wechat-operation-hint", "请在已绑定的本人微信私聊中发送以下指令。"));
      for (const command of item.commands) {
        const copy = element("button", "text-btn", "复制「" + command + "」");
        copy.type = "button";
        copy.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(command);
            message(feedback, "已复制，请在微信私聊中粘贴并发送。");
          } catch {
            const input = element("input", "");
            input.readOnly = true;
            input.setAttribute("aria-label", "微信指令");
            input.value = command;
            copy.replaceWith(input);
            input.select();
            message(feedback, "浏览器无法自动复制，请手动复制已选指令。");
          }
        });
        row.append(copy);
      }
    }
    if (item.retry) row.append(retryButton(item));
    return row;
  }

  function notificationItem(item) {
    const row = element("details", "wechat-operation");
    row.dataset.key = item.id;
    const title = element("summary", "");
    title.append(element("strong", "", eventName(item.id)), element("span", "wechat-delivery-" + item.status, deliveryStates[item.status]));
    row.append(title);
    if (item.reason) row.append(element("p", "", item.reason));
    const lines = ["触发 · " + time(item.triggeredAt), "入队 · " + time(item.queuedAt)];
    for (const event of item.events) {
      const step = steps[event.step] ?? "";
      const code = event.code === null ? "" : "（微信返回码 " + event.code + "）";
      lines.push(step + stages[event.stage] + code + " · " + time(event.time));
    }
    if (item.status === "sent" && !item.sentAt) lines.push("微信确认时间 · 未知");
    if (item.resumeUntil) lines.push("图文补发截止 · " + time(item.resumeUntil));
    if (item.expiresAt) lines.push("有效期至 · " + time(item.expiresAt));
    row.append(element("p", "wechat-operation-detail", lines.join("\n")));
    if (item.retry) row.append(retryButton(item));
    return row;
  }

  function healthItems(health) {
    const overview = element("article", "wechat-operation");
    overview.append(element("h3", "", receivers[health.status] ?? "收件状态未知"),
      element("p", "", "上次成功轮询 · " + time(health.success)));
    if (health.reason) overview.append(element("p", "error", health.reason));
    const rows = [overview, element("h3", "", "插件后台")];
    for (const plugin of health.plugins) {
      const row = element("article", "wechat-operation");
      row.append(element("strong", "", plugin.id + " · " + (plugins[plugin.status] ?? "未知")),
        element("p", "", "最近成功启动 · " + time(plugin.success)));
      if (plugin.reason) row.append(element("p", "error", plugin.reason));
      rows.push(row);
    }
    if (!health.plugins.length) rows.push(element("p", "wechat-operation-hint", "本次收件进程尚无插件启动记录。"));
    return rows;
  }

  function render(result) {
    retry.hidden = true;
    const snapshot = JSON.stringify(result);
    const unavailable = !result.available || (current === "health" && !result.health);
    if (unavailable) message(status, result.available ? "暂无轮询记录，请检查收件进程。" : "暂无记录，请检查微信绑定和收件进程。");
    else if (current === "health") message(status, "时间均为北京时间。插件状态按最近一次启动记录显示。");
    else if (current === "tasks") message(status, result.items.length ? "" : "没有待处理的微信事项。");
    else message(status, result.items.length ? "北京时间 · 发送确认仅代表微信已接收，阅读情况未知。" : "没有匹配的插件通知。");
    if (signature === snapshot) return;
    signature = snapshot;
    const expanded = new Set([...list.querySelectorAll("details[open]")].map(item => item.dataset.key));
    const focused = document.activeElement?.closest(".wechat-operation")?.dataset.key;
    const rows = unavailable ? [] : current === "health" ? healthItems(result.health) :
      result.items.map(current === "tasks" ? taskItem : notificationItem);
    for (const row of rows) if (expanded.has(row.dataset.key)) row.open = true;
    list.replaceChildren(...rows);
    nextCursor = result.next;
    pages.hidden = current !== "notifications" || !(cursors.length || nextCursor);
    previous.disabled = !cursors.length;
    next.disabled = !nextCursor;
    if (target) {
      const selected = rows.find(row => row.dataset.key === target.kind + ":" + target.id);
      if (selected) {
        selected.focus({ preventScroll: true });
        selected.scrollIntoView({ block: "nearest" });
      } else message(feedback, "这条待办已更新，请核对当前列表。");
      target = null;
    } else if (focused) {
      rows.find(row => row.dataset.key === focused)?.querySelector("summary,button")?.focus({ preventScroll: true });
    }
  }

  async function load(endpoint, signal) {
    const section = current;
    const display = section === "health" ? endpoint === "health" : endpoint !== "health";
    try {
      const result = await api("/api/wechat/" + endpoint, { signal });
      if (signal.aborted || current !== section) return;
      if (endpoint === "health") {
        const health = result.health;
        label.textContent = health ? (receivers[health.status] ?? "状态未知") + " · " + time(health.success) : "收件状态未知";
        label.classList.toggle("error", Boolean(health && health.status !== "connected"));
      }
      if (display) render(result);
    } catch (error) {
      if (signal.aborted || current !== section) return;
      if (endpoint === "health") label.textContent = "暂时无法读取收件状态";
      if (display) {
        message(status, "读取失败。" + error.message, true);
        retry.hidden = false;
      }
    }
  }
  function update(signal) {
    const requests = [load("health", signal)];
    if (current === "tasks") requests.push(load("tasks", signal));
    if (current === "notifications") {
      const page = new URLSearchParams();
      if (query) page.set("q", query);
      if (cursors.length) page.set("before", cursors.at(-1));
      requests.push(load("notifications?" + page, signal));
    }
    return Promise.all(requests);
  }
  return { select, update };
}
