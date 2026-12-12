const nativeSlots = [
  { id: "wiki", label: "知识库", icon: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6v14" },
  { id: "agent", label: "AI 助手", icon: "M12 2Q13 11 22 12 13 13 12 22 11 13 2 12 11 11 12 2Z" },
  { id: "goals", label: "我的目标", icon: "M21 12a9 9 0 1 1-9-9m4 9a4 4 0 1 1-4-4m0 4 9-9" },
  { id: "history", label: "任务", icon: "M4 6h16M4 12h16M4 18h10" },
];
const views = {
  library: ["资料库", "library"],
  wiki: ["知识库", "wiki"],
  knowledge: ["知识整理", "knowledge-page", "wiki"],
  goals: ["我的目标", "goals-page"],
  agent: ["AI 助手", "agent-page"],
  plugins: ["全部插件", "plugins"],
  history: ["任务", "task-page"],
  batches: ["收藏投递", "task-page", "history"],
  dashboard: ["图表看板", "task-page", "history"],
  settings: ["设置", "settings"],
  storage: ["存储与备份", "storage", "settings"],
};

export function setupWorkspacePages({ $, element, pluginMenu }) {
  const rail = $("workspace-nav");
  const toggle = document.querySelector(".rail-toggle");
  const menus = $("plugin-menus");
  const picker = $("mobile-entry");
  let plugins;
  let preferences = {};
  let currentPlugin;
  let currentPage;
  let section;

  function setMenu(open) {
    rail.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    if (open) (rail.querySelector('a[aria-current="page"]') ?? rail.querySelector("a"))?.focus();
  }
  toggle.addEventListener("click", () => setMenu(!rail.classList.contains("is-open")));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && rail.classList.contains("is-open")) {
      setMenu(false);
      toggle.focus({ preventScroll: true });
    }
  });
  document.addEventListener("pointerdown", event => {
    if (!event.target.closest("#workspace-nav, .rail-toggle")) setMenu(false);
  });
  document.addEventListener("focusin", event => {
    if (!event.target.closest("#workspace-nav, .rail-toggle")) setMenu(false);
  });
  matchMedia("(max-width: 55rem)").addEventListener("change", () => setMenu(false));

  function highlight() {
    const active = views[section]?.[2] ?? section;
    const path = currentPlugin && "/plugins/" + currentPlugin;
    const selected = path ? path + (currentPage ? "/" + currentPage : "") : active ? "/#" + active : "/";
    const mobile = $("mobile-destination").getAttribute("href");
    const shortcutActive = mobile === (path || selected);
    for (const link of document.querySelectorAll("#workspace-nav a, #mobile-nav a, #task-nav a")) {
      const href = link.getAttribute("href");
      const match = link.id === "mobile-destination" ? shortcutActive :
        link.closest("#task-nav") ? href === "/#" + section : href === selected;
      if (match) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    toggle.classList.toggle("is-active", !shortcutActive && selected !== "/" && selected !== "/#library");
    for (const group of menus.children) {
      group.firstElementChild?.classList.toggle("is-active", group.dataset.pluginId === currentPlugin);
    }
  }

  function renderMobileEntry() {
    const slots = plugins.filter(plugin => !plugin.unavailable && plugin.pages.length).map(plugin => ({
      id: nativeSlots.some(item => item.id === plugin.id) || plugin.id.startsWith("plugin:") ? "plugin:" + plugin.id : plugin.id,
      label: plugin.title, href: "/plugins/" + encodeURIComponent(plugin.id),
      finance: plugin.id === "finance" || plugin.title.startsWith("金融"),
    }));
    const entries = [...nativeSlots, ...slots];
    const entry = entries.find(item => item.id === preferences.mobileEntry)
      ?? slots.find(item => item.finance) ?? nativeSlots[0];
    picker.replaceChildren(...entries.map(item => new Option(item.label, item.id)));
    picker.value = entry.id;
    picker.disabled = !preferences.editable;
    $("mobile-destination").href = entry.href || "/#" + entry.id;
    $("mobile-destination").title = entry.label;
    $("mobile-label").textContent = entry.finance ? "金融" : entry.label;
    $("mobile-glyph").setAttribute("d", entry.icon || (entry.finance
      ? "M3 4v16h18M7 15l5-6 3 3 6-8" : "M12 2 22 12 12 22 2 12Z"));
  }

  function save(detail) {
    $("navigation-status").hidden = true;
    document.dispatchEvent(new CustomEvent("home:save-navigation", { detail }));
  }
  picker.addEventListener("change", () => save({ mobileEntry: picker.value }));

  function renderPlugins() {
    if (!plugins) return;
    const focused = document.activeElement?.dataset.pinPlugin;
    const pinned = preferences.pinned ?? plugins.map(plugin => plugin.id);
    const groups = [];
    const cards = [];
    for (const plugin of plugins) {
      const fixed = pinned.includes(plugin.id);
      const group = pluginMenu(plugin);
      group.classList.toggle("mobile-only", !fixed);
      groups.push(group);
      const card = element("section", "plugin-card home-card wb-glass");
      const pin = element("button", "text-btn", fixed ? "取消固定" : "固定到侧栏");
      pin.type = "button";
      pin.dataset.pinPlugin = plugin.id;
      pin.setAttribute("aria-label", pin.textContent + " · " + plugin.title);
      pin.disabled = !preferences.editable;
      pin.onclick = () => save({ pinned: fixed ? pinned.filter(id => id !== plugin.id) : [...pinned, plugin.id] });
      card.append(pluginMenu(plugin), pin);
      if (plugin.unavailable) card.append(element("p", "form-message", "此插件暂不可用。"));
      cards.push(card);
    }
    menus.replaceChildren(...groups);
    $("plugin-list").replaceChildren(...cards);
    $("plugin-list-status").textContent = plugins.length ? "" : "尚未安装带有工作台页面的插件。";
    if (focused) [...$("plugin-list").querySelectorAll("button")].find(button =>
      button.dataset.pinPlugin === focused)?.focus({ preventScroll: true });
    renderMobileEntry();
    highlight();
  }

  document.addEventListener("home:navigation-error", event => {
    const status = $("navigation-status");
    status.hidden = false;
    status.classList.add("error");
    status.textContent = "导航设置未保存。" + event.detail.message;
  });
  document.addEventListener("home:preferences", event => {
    preferences = event.detail;
    renderPlugins();
  });
  document.addEventListener("workbench:board", event => {
    const taskCount = event.detail.pendingCount;
    for (const badge of document.querySelectorAll("[data-task-count]")) {
      badge.hidden = !taskCount;
      badge.textContent = taskCount > 99 ? "99+" : String(taskCount);
      badge.setAttribute("aria-label", taskCount + " 项待处理");
    }
    const availability = $("batch-availability");
    availability.hidden = event.detail.searchEnabled === true;
    availability.textContent = "当前未启用收藏投递。";
  });

  // The page and the shortcut dialog share the existing controls and their handlers.
  function syncSettings() {
    const dialog = $("wb-settings");
    if (!dialog) return;
    const content = $("settings-content");
    if (section === "settings" && !content.children.length) {
      content.append(...dialog.querySelectorAll(":scope > section"));
      document.dispatchEvent(new Event("workbench:settings"));
    } else if (section !== "settings" && content.children.length) {
      dialog.append(...content.children);
    }
  }
  document.addEventListener("DOMContentLoaded", syncSettings, { once: true });

  function render(id, pageId) {
    currentPlugin = id;
    currentPage = pageId;
    const hash = location.hash.slice(1);
    const key = hash.startsWith("wiki/") ? "wiki" : hash;
    section = !id && Object.hasOwn(views, key) ? key : "";
    const [title, target = "top"] = views[section] ?? [];
    if (!id && hash && !section) history.replaceState(history.state, "", location.pathname + location.search);
    for (const main of document.querySelectorAll(".workspace-shell > main")) {
      // Storage mounts and closes its own confirmation dialog on workbench:route.
      if (main.id !== "storage") main.hidden = main.id !== (id ? "plugin-workspace" : target);
    }
    $("task-records").hidden = section !== "history";
    $("dashboard").hidden = section !== "dashboard";
    $("task-batches").hidden = section !== "batches";
    syncSettings();
    highlight();
    return title;
  }
  return {
    render, setMenu,
    setPlugins(items) { plugins = items; renderPlugins(); },
    showError(reload) {
      const retry = element("button", "text-btn", "重试读取插件菜单");
      retry.type = "button";
      retry.addEventListener("click", reload, { once: true });
      $("plugin-list-status").replaceChildren("暂时无法读取已安装插件。", retry);
    },
  };
}
