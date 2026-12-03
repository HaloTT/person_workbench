const rail = document.querySelector(".workspace-rail");
const toggle = document.querySelector(".rail-toggle");
const menus = document.getElementById("plugin-menus");
const frame = document.getElementById("plugin-frame");
const pageStatus = document.getElementById("plugin-status");
const logout = document.getElementById("remote-logout");
const [, , currentId, currentPage] = location.pathname.split("/");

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
  const active = currentId === encoded;
  const group = document.createElement("div");
  group.className = "rail-group";
  const parent = menuLink(base, plugin.title, active ? "rail-link is-active" : "rail-link");
  const icon = document.createElement("span");
  icon.className = "rail-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "◇";
  parent.prepend(icon);
  group.append(parent);
  if (plugin.pages.length) {
    const links = document.createElement("div");
    links.className = "rail-submenu";
    for (const page of plugin.pages) {
      const link = menuLink(base + "/" + page.id, page.title, "rail-sublink");
      if (active && (currentPage || plugin.pages[0].id) === page.id) link.setAttribute("aria-current", "page");
      links.append(link);
    }
    group.append(links);
  }
  return group;
}

try {
  const response = await fetch("/api/workbench/plugins");
  if (response.status === 401) location.replace("/");
  if (!response.ok) throw new Error();
  const { plugins, remoteSession, frameBase = "/api" } = await response.json();
  logout.hidden = !remoteSession;
  menus.replaceChildren(...plugins.map(pluginMenu));
  if (frame) {
    const plugin = plugins.find(item => encodeURIComponent(item.id) === currentId);
    const page = currentPage ? plugin?.pages.find(item => item.id === currentPage) : plugin?.pages[0];
    if (page) {
      document.title = page.title + " · " + plugin.title + " · 个人工作台";
      frame.title = page.title;
      const ownerForm = remoteSession && page.remoteForm === true;
      // The owner form needs the login cookie on each request. Scripts remain disabled.
      if (ownerForm) frame.sandbox.add("allow-same-origin");
      frame.src = (ownerForm ? "/api" : frameBase) + "/plugins/" + currentId + "/pages/" + page.id + location.search;
      frame.hidden = false;
      pageStatus.hidden = true;
    } else {
      pageStatus.textContent = plugin?.unavailable ? "插件工作台暂不可用。" : "该插件暂无工作台页面。";
    }
  }
} catch {
  if (pageStatus) pageStatus.textContent = "暂时无法读取插件页面。";
  else menus.textContent = "暂时无法读取插件菜单。";
}
