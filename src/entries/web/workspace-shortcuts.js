import { $, element, onWorkspaceKey, openAgent, openWorkspaceRoute, workspacePluginPages } from "./navigation.js";

const searchText = value => value.normalize("NFKC").toLowerCase();

function openWechat(showSettings = false) {
  if (!$("wechat-panel").open) $("wechat-launcher").click();
  if (showSettings && $("wechat-settings").hidden) $("wechat-settings-toggle").click();
  if (!showSettings && $("wechat-scroll").hidden) document.querySelector('[data-wechat-section="chat"]').click();
  $(showSettings ? "wechat-settings-toggle" : "wechat-close").focus();
}

export function setupWorkspaceShortcuts({ createGoal, refreshTasks, submitLink }) {
  const panel = $("submission-panel");
  const opener = $("open-shortcuts");
  const search = $("submission-search");
  const list = $("submission-commands");
  const guide = $("shortcut-guide");
  const isApple = /Mac|iPhone|iPad/u.test(navigator.userAgent);
  const modifier = isApple ? "Meta" : "Control";
  const keyLabel = key => isApple ? `⌘⌥ ${key}` : `Ctrl Alt ${key}`;
  let mode;
  let submissionOnly = false;
  let previousFocus = opener;
  let choices = [];
  let visible = [];
  let selected = 0;

  const actions = [
    { mode: "link", mark: "↗", style: "command-link", label: "视频解析", hint: "描述要找的视频，或粘贴链接", terms: "投递 抖音 B站 YouTube douyin url link" },
    { mode: "upload", mark: "▶", style: "command-upload", label: "选择本地视频", hint: "从设备上传视频或录屏", terms: "文件 upload video" },
    { mark: "✦", style: "command-agent", label: "新建 Agent 对话", run: () => openAgent(true), terms: "聊天 助手 提问 chat AI" },
    { key: "1", mark: "≡", style: "command-history", label: "最近任务", hint: "查看任务状态与阅读笔记", route: "/#history", terms: "历史 history tasks" },
    { key: "2", mark: "▥", style: "command-dashboard", label: "图表看板", hint: "查看任务与投递来源分布", route: "/#dashboard", terms: "统计 dashboard chart" },
    { key: "3", mark: "◎", label: "我的目标", route: "/#goals", terms: "goal 学习 知识" },
    { key: "4", mark: "▤", label: "微信会话", run: () => openWechat(), terms: "微信助手 聊天 消息 wechat" },
    { key: "5", mark: "⚙", label: "工作台设置", run: () => $("settings").hidden ? document.querySelector(".wb-settings-toggle").click() : $("settings").focus(), terms: "界面 主题 深色 浅色 透明度 视频与存储 原片保留 settings" },
    { mark: "▥", label: "搜资料", hint: "找片段、我的笔记、问答与推荐对照", terms: "资料库 搜索 检索 知识 library", run: () => {
      openWorkspaceRoute("/#library");
      $("library-query").focus();
    } },
    { mark: "▤", label: "知识库", hint: "查主题、问资料或审阅知识更新", route: "/#wiki", terms: "wiki 知识图谱 来源 问答" },
    { mark: "▤", label: "知识整理", route: "/#knowledge", terms: "主题 来源检查 待核实" },
    { mark: "⊞", label: "全部插件", route: "/#plugins", terms: "插件 固定 手机 导航" },
    { mark: "＋", label: "新增目标", run: createGoal, terms: "新建 创建 goal" },
    { mark: "↻", label: "刷新任务", run: () => {
      if (!$("task-records").hidden) refreshTasks();
      else openWorkspaceRoute("/#history");
    }, terms: "更新 reload refresh" },
    { mark: "⚙", label: "微信助手设置", run: () => openWechat(true), terms: "能力 开关 wechat settings" },
    { mark: "⌂", label: "工作台首页", route: "/", terms: "返回 home" },
  ];

  function commands() {
    let key = 6;
    const favorites = $("batch-link").hidden ? [] : [{ mark: "☷", label: "收藏投递", hint: "预览收藏夹并勾选作品", route: "/#batches", terms: "批次 抖音" }];
    return [...actions, ...favorites, ...workspacePluginPages().map(page => ({
      key: page.overview || key > 9 ? undefined : String(key++),
      mark: "◇", label: page.title, hint: page.plugin, route: page.path, terms: page.id,
    }))];
  }

  function renderGuide() {
    $("shortcut-guide-list").replaceChildren(...commands().filter(action => action.key).map(action => {
      const row = element("div");
      const key = element("dd");
      key.append(element("kbd", "", keyLabel(action.key)));
      row.append(element("dt", "", action.label), key);
      return row;
    }));
  }

  function openGuide() {
    if (!guide.hidden) return;
    renderGuide();
    guide.hidden = false;
    guide.showPopover?.();
  }

  function closeGuide() {
    if (guide.hidden) return;
    guide.hidePopover?.();
    guide.hidden = true;
  }

  function highlight(index) {
    selected = index;
    for (const { option } of choices) option.setAttribute("aria-selected", String(option === visible[index]?.option));
    if (visible[index]) search.setAttribute("aria-activedescendant", visible[index].option.id);
    else search.removeAttribute("aria-activedescendant");
  }

  function filter() {
    const query = searchText(search.value.trim());
    const hasLink = /https?:\/\//iu.test(query);
    for (const { action, option, terms } of choices) {
      option.hidden = hasLink ? action.mode !== "link" :
        !query.split(/\s+/u).every(word => terms.includes(word));
    }
    visible = choices.filter(({ option }) => !option.hidden);
    $("submission-empty").hidden = visible.length > 0;
    search.setAttribute("aria-expanded", String(visible.length > 0));
    list.scrollTop = 0;
    highlight(0);
  }

  function loadChoices() {
    const items = commands().filter(action => !submissionOnly || action.mode || action.route === "/#batches");
    choices = items.map((action, index) => {
      const option = element("li", "submission-command");
      option.id = `workspace-command-${index}`;
      option.setAttribute("role", "option");
      const mark = element("span", `command-mark ${action.style ?? ""}`, action.mark);
      mark.setAttribute("aria-hidden", "true");
      const text = element("span", "command-text");
      text.append(element("strong", "", action.label));
      if (action.hint) text.append(element("small", "", action.hint));
      const key = element("kbd", "", action.key ? keyLabel(action.key) : "↵");
      key.setAttribute("aria-hidden", "true");
      if (action.key) {
        option.dataset.directShortcut = "";
        option.setAttribute("aria-keyshortcuts", `${modifier}+Alt+${action.key}`);
      }
      option.append(mark, text, key);
      return { action, option, terms: searchText(`${action.label} ${action.hint ?? ""} ${action.terms} ${action.label.replace(/\s+/gu, "")}`) };
    });
    list.replaceChildren(...choices.map(({ option }) => option));
    filter();
  }

  function show(next = "menu") {
    mode = next;
    const menu = mode === "menu";
    $("submission-menu").hidden = !menu;
    $("submission-forms").hidden = menu;
    $("submission-back").hidden = menu;
    $("submission-title").textContent = menu && !submissionOnly ? "快捷操作" : "新建投递";
    $("submission-upload").hidden = mode !== "upload";
    $("submission-link").hidden = mode !== "link";
    if (menu) {
      loadChoices();
      search.focus();
    } else if (mode === "link") {
      if (/https?:\/\//iu.test(search.value)) $("share-text").value = search.value;
      $("share-text").focus();
    } else {
      ($("choose-file").disabled ? $("submission-back") : $("choose-file")).focus();
    }
    panel.scrollTop = 0;
  }

  function open(next = "menu", submit = false) {
    if (panel.open) return;
    closeGuide();
    previousFocus = document.activeElement;
    search.value = "";
    submissionOnly = submit;
    panel.showModal();
    show(next);
  }

  function select(action) {
    if (!action) return;
    closeGuide();
    if (action.mode) return show(action.mode);
    if (panel.open) panel.close("action");
    if (action.route) openWorkspaceRoute(action.route);
    else action.run();
  }

  if (isApple) $("submission-key").textContent = "⌘ K";
  opener.setAttribute("aria-keyshortcuts", `${modifier}+K`);
  opener.addEventListener("click", () => open());
  for (const button of [$("open-submission"), $("mobile-submission")]) {
    button.addEventListener("click", () => open("menu", true));
  }
  document.addEventListener("home:submit", ({ detail }) => {
    if (panel.open || !["link", "upload"].includes(detail?.mode)) return;
    open(detail.mode, true);
    if (detail.mode === "link" && detail.text?.trim()) {
      $("share-text").value = detail.text;
      if ($("link-form").reportValidity()) submitLink(detail.onAccepted);
    }
  });
  document.addEventListener("workbench:board", () => {
    if (!panel.open || mode !== "menu") return;
    const hasBatch = choices.some(item => item.action.route === "/#batches");
    if (hasBatch !== !$("batch-link").hidden) loadChoices();
  });
  $("submission-close").addEventListener("click", () => panel.close());
  $("submission-back").addEventListener("click", () => show());
  search.addEventListener("input", filter);
  search.addEventListener("keydown", event => {
    if (event.isComposing || !visible.length || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      select(visible[selected].action);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const step = event.key === "ArrowUp" ? -1 : 1;
      highlight((selected + step + visible.length) % visible.length);
      visible[selected].option.scrollIntoView({ block: "nearest" });
    }
  });
  list.addEventListener("click", event => {
    const option = event.target.closest(".submission-command");
    select(visible.find(choice => choice.option === option)?.action);
  });
  panel.addEventListener("click", event => { if (event.target === panel) panel.close(); });
  panel.addEventListener("close", () => {
    if (!panel.returnValue) previousFocus?.focus({ preventScroll: true });
    panel.returnValue = "";
  });
  document.addEventListener("workbench:plugins-loaded", () => {
    if (panel.open && mode === "menu") loadChoices();
    if (!guide.hidden) renderGuide();
  });
  window.addEventListener("blur", closeGuide);
  document.addEventListener("visibilitychange", closeGuide);
  document.addEventListener("pointerdown", closeGuide);
  onWorkspaceKey(event => {
    if (event.type === "keyup") {
      if (!guide.hidden && (event.key === "Alt" || !event.altKey)) {
        if (event.key === "Alt") event.preventDefault();
        closeGuide();
      }
      return;
    }
    if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey || event.getModifierState("AltGraph")) return;
    const modal = document.querySelector("dialog:modal");
    if (modal && modal !== panel) return;
    const editing = event.target !== search && event.target.closest?.("input,textarea,select,[contenteditable]");
    if (event.key === "Alt" && !event.ctrlKey && !event.metaKey && (!panel.open || mode === "menu")) {
      if (!editing) event.preventDefault();
      openGuide();
      return;
    }
    if (event.key === "Escape" && !guide.hidden) {
      event.preventDefault();
      closeGuide();
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (!event.altKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      open();
      return;
    }
    if (!event.altKey || (panel.open && mode !== "menu") || editing) return;
    const digit = /^Digit([1-9])$/u.exec(event.code)?.[1];
    const action = digit && commands().find(command => command.key === digit);
    if (!action) return;
    event.preventDefault();
    select(action);
  });
}
