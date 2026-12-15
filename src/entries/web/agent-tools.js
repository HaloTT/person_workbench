import { element } from "./workspace-ui.js";
import { renderAgentMarkdown, agentCopyButton } from "./agent-markdown.js";

const states = { done: "已完成", pending: "等待确认", executing: "执行中", cancelled: "已取消", failed: "未完成", expired: "已过期",
  queued: "已排队", running: "正在处理", stopped: "已停止", paused: "已暂停", no_draft: "未生成草案" };
const kinds = { video: "视频笔记与片段核对", assistant: "后台文字任务", development: "开发任务" };

function button(text, handler, style = "") {
  const item = element("button", style, text);
  item.type = "button";
  item.onclick = handler;
  return item;
}

export function setupAgentTools({ ui, change, selectChat, popover }) {
  const options = ui("options");
  options.innerHTML = `
    <div class="ag-tabs" aria-label="Agent 工具">
      <button data-tab="access">权限</button>
      <button data-tab="memory">长期记忆</button>
      <button data-tab="jobs">后台任务</button>
      <button id="ag-tool-close" aria-label="关闭工具" title="关闭工具">×</button>
    </div>
    <section id="ag-access">
      <label>运行方式<select id="ag-mode"><option value="chat">自动对话</option><option value="assistant">后台撰写</option><option value="development">开发方案</option></select></label>
      <label>思考强度<select id="ag-effort"><option value="auto">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label>
      <label><input type="checkbox" id="ag-workspace" checked>查询笔记、知识库、任务和目标</label>
      <label><input type="checkbox" id="ag-operations-enabled" checked>允许提出操作，确认后执行</label>
      <label><input type="checkbox" id="ag-web">联网查证公开信息</label>
      <label><input type="checkbox" id="ag-use-history" checked>使用本会话最近 8 轮问答</label>
      <label><input type="checkbox" id="ag-use-memory" checked>使用长期记忆</label>
      <label hidden><input type="checkbox" id="ag-fallback">Codex 失败时允许转给豆包</label>
      <small>对话和选用资料会发给模型。选择图片或扫描 PDF 后即由 Codex 识别。开发任务只生成待审阅的源码草案。</small>
      <strong>插件授权 · 全部对话</strong>
      <div id="ag-plugins"></div>
    </section>
    <section id="ag-memory" hidden>
      <small>启用记忆的对话会参考已保存内容。每条记忆都可以单独共享给本人微信助手。</small>
      <textarea id="ag-memory-text" aria-label="记忆内容" rows="2" maxlength="500" placeholder="例如，回答尽量简短，保留资料出处"></textarea>
      <div class="ag-memory-actions"><select id="ag-category" aria-label="记忆类别">
        <option>偏好</option><option>目标</option><option>经验</option><option>其他</option></select>
        <button id="ag-memory-save" class="ag-primary">保存记忆</button></div>
      <div id="ag-memories"></div>
    </section>
    <section id="ag-jobs" hidden></section>`;
  let data = { jobs: [], plugins: [], memories: [] };
  let previous;
  const tabs = options.querySelectorAll("[data-tab]");
  function tab(name) {
    for (const item of tabs) {
      const current = name === item.dataset.tab;
      item.setAttribute("aria-pressed", String(current));
      ui(item.dataset.tab).hidden = !current;
    }
    options.scrollTop = 0;
  }
  for (const item of tabs) item.onclick = () => tab(item.dataset.tab);
  ui("tool-close").onclick = () => { popover(); ui("settings").focus({ preventScroll: true }); };
  tab("access");

  function permissions() {
    const workspace = ui("workspace").checked;
    ui("operations-enabled").disabled = !workspace;
    ui("mode").disabled = !workspace || !ui("operations-enabled").checked;
    if (ui("mode").disabled) ui("mode").value = "chat";
    for (const key of ["effort", "fallback", "web", "use-memory"]) ui(key).disabled = ui("mode").value !== "chat";
  }

  function request() {
    const mode = ui("mode").value;
    return { mode, operations: ui("workspace").checked && ui("operations-enabled").checked,
      effort: ui("effort").value, memory: mode === "chat" && ui("use-memory").checked, history: ui("use-history").checked };
  }
  function draft() {
    return { ...request(), operations: ui("operations-enabled").checked, memory: ui("use-memory").checked };
  }
  function restore(value = {}) {
    ui("mode").value = value.mode || "chat";
    ui("operations-enabled").checked = value.operations ?? true;
    ui("effort").value = value.effort || "auto";
    ui("use-memory").checked = value.memory ?? true;
    ui("use-history").checked = value.history ?? true;
    permissions();
  }

  function showMemory(text) {
    if (options.hidden) popover("options");
    tab("memory");
    ui("memory-text").value = text.slice(0, 500);
    ui("memory-text").focus();
  }
  ui("memory-save").onclick = async () => {
    const text = ui("memory-text").value.trim();
    if (!text) { ui("memory-text").focus(); return; }
    if (await change("memorySave", { value: { text, category: ui("category").value } }, true)) {
      ui("memory-text").value = "";
    }
  };

  function renderMemory(item) {
    const row = element("div", "ag-record");
    row.append(element("strong", "", item.category), element("p", "", item.text),
      button(item.shared ? "停止共享" : "共享给微信", () => {
        if (!item.shared && !window.confirm("允许本人微信助手在已开启近期记忆的私聊中使用这一条记忆？")) return;
        change("memoryShare", { value: { id: item.id, shared: !item.shared } }, true);
      }), button("删除", () => {
        if (window.confirm("删除这条记忆？历史消息仍然保留。")) change("memoryDelete", { value: { id: item.id } }, true);
      }));
    return row;
  }

  function renderPlugin(plugin) {
    const row = element("div", "ag-record");
    const label = element("label", "");
    const input = element("input", "");
    input.type = "checkbox";
    input.checked = plugin.enabled;
    input.onchange = async () => {
      input.disabled = true;
      const enabled = input.checked;
      const ok = await change("pluginGrant", { value: { plugin: plugin.plugin, version: plugin.version, enabled } }, true);
      if (!ok) input.checked = !enabled;
      input.disabled = false;
    };
    label.append(input, plugin.plugin);
    if (plugin.offline) {
      row.append(label, element("small", "", "已离线，仍可取消授权。"));
      return row;
    }
    const detail = element("details", "");
    detail.append(element("summary", "", plugin.tools.length + " 项工具 · 写入前逐次确认"));
    for (const t of plugin.tools) detail.append(element("small", "", (t.effect === "write" ? "写入 · " : "查询 · ") + t.name));
    row.append(label, detail);
    return row;
  }

  function renderJob(job, compact) {
    const row = element("div", "ag-record ag-job");
    row.append(element("strong", "", kinds[job.kind] + " · " + states[job.state]));
    if (compact) row.append(element("p", "ag-job-summary", job.text.slice(0, 110)));
    row.append(element("small", "", job.error || job.progress));
    if (!compact && job.result) {
      row.append(renderAgentMarkdown(job.result), agentCopyButton(job.result, "复制结果"));
    }
    if (compact) {
      row.append(button("打开对话", () => selectChat(job.chat)));
      if (job.chat !== data.chat?.id) return row;
    }
    if (["running", "queued"].includes(job.state)) row.append(button("停止任务", () =>
      change("jobStop", { id: job.chat, value: job.id }, compact)));
    if (["stopped", "paused", "failed"].includes(job.state)) row.append(button("继续任务", () => {
      if (job.kind !== "development" || window.confirm("继续执行已确认的开发方案？仍然只生成独立源码草案。")) {
        change("jobResume", { id: job.chat, value: job.id }, compact);
      }
    }));
    return row;
  }

  function update(next) {
    data = next;
    const key = JSON.stringify([data.chat?.id, data.jobs, data.plugins, data.memories]);
    if (previous === key) return;
    previous = key;
    for (const [id, rows, render, empty] of [
      ["memories", data.memories, renderMemory, "还没有保存的记忆。"],
      ["plugins", data.plugins, renderPlugin, "暂无在线工具。请检查微信收件器和已安装插件。"],
      ["jobs", data.jobs, job => renderJob(job, true), "暂无任务。在权限中选择后台撰写或开发方案，发送要求后核对并确认。"]
    ]) ui(id).replaceChildren(...(rows.length ? rows.map(row => render(row)) : [element("small", "", empty)]));
  }

  function decorate(row, actions, turn, archived) {
    for (const card of turn.card ? [turn.card, ...(turn.card.others ?? [])] : []) {
      const box = element("section", "ag-confirm");
      const job = data.jobs.find(item => item.id === card.id);
      box.append(element("strong", "", card.title), element("span", "ag-state", job ? "已确认" : states[card.state]),
        element("p", "", card.detail));
      if (card.state === "pending" && !archived) {
        const decide = action => change(action, { operation: card.id, turn: turn.id });
        box.append(button("确认执行", () => decide("confirm"), "ag-primary"), button("取消操作", () => decide("cancel")));
      }
      if (card.receipt) box.append(element("small", "", card.receipt));
      if (job) box.append(renderJob(job, false));
      row.append(box);
    }
    if (!turn.answer || archived || turn.card || turn.wechat) return;
    actions.append(button("记住", () => showMemory(turn.answer)));
    if (turn.sources.some(s => /^\/(?:notes\/[^/]+\/#t=|#wiki\/source\/)/.test(s.href))) {
      if (turn.saved) actions.append(element("span", "", "已保存到知识库"));
      else actions.append(button("存入知识库", () => {
        if (window.confirm("将这条问题、回答和可核验的原文引用保存到本机知识库？")) change("saveAnswer", { turn: turn.id });
      }));
    }
  }

  return { update, decorate, request, draft, restore, permissions, tab, plugins: () => data.plugins };
}
