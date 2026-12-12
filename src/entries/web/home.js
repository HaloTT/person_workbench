import { $, api, element as el } from "./navigation.js";
import { appendItem, bounds, columns, compact, move, newId, preset, rectangles } from "./home-grid.js";
import { boardBody, button, catalogFor, icon, updateList, widgetContent, widgetHeading } from "./home-widgets.js";

const root = $("home-composer");
const phone = matchMedia("(max-width: 46rem)");
const drafts = new Map();
const modal = el("dialog", "hc-dialog wb-glass");
modal.setAttribute("aria-labelledby", "hc-dialog-title");
document.body.append(modal);
const titlebar = el("header", "hc-top");
const notice = el("div", "hc-notice");
notice.setAttribute("role", "status");
const grid = el("div", "hc-grid");
const hiddenList = el("div", "hc-hidden");
root.replaceChildren(titlebar, notice, grid, hiddenList);

let layout, revision, selected, catalog, board, backup, saving, editable, drag;
const historySteps = [];
const activePage = () => layout.pages.find(p => p.id === selected);
const currentItems = () => activePage().items;
const positions = () => rectangles(currentItems(), phone.matches, catalog);
const findItem = id => currentItems().find(item => item.id === id);
const findNode = id => grid.querySelector('[data-item="' + id + '"]');
const atHome = () => location.pathname === "/" && !location.hash;
const label = item => item.title || catalog.get(item.type)?.title || "暂不可用";
const date = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric", weekday: "long", timeZone: "Asia/Shanghai" });

function message(text = "", action) {
  notice.hidden = !text;
  notice.replaceChildren(text);
  if (action) notice.append(action);
}
function popup(heading) {
  if (modal.open) modal.close();
  const bar = el("header", "hc-heading");
  const name = el("h2", "", heading);
  name.id = "hc-dialog-title";
  const close = button("×", () => modal.close(), "hc-plain hc-close");
  close.setAttribute("aria-label", "关闭");
  bar.append(name, close);
  const inner = el("div", "hc-pane");
  modal.replaceChildren(bar, inner);
  return inner;
}
function field(container, caption, type, value, max) {
  const wrap = el("label", "hc-field", caption);
  const input = el("input", "");
  input.type = type;
  if (type === "number") {
    input.min = 1;
    input.max = max;
    input.required = true;
  } else input.maxLength = max;
  input.value = value;
  wrap.append(input);
  container.append(wrap);
  return input;
}
function choose(container, caption, options, value) {
  const label = el("label", "hc-field", caption);
  const select = el("select", "");
  for (const [key, text] of options) select.add(new Option(text, key));
  select.value = value;
  label.append(select);
  container.append(label);
  return select;
}
function confirmChange(title, detail, apply) {
  const box = popup(title);
  box.append(el("p", "hc-hint", detail), button("确认", () => { modal.close(); apply(); }, "hc-solid"));
  modal.showModal();
}

function sendPreferences() {
  document.dispatchEvent(new CustomEvent("home:preferences", {
    detail: { pinned: layout?.pinned, mobileEntry: layout?.mobileEntry, editable: editable && !saving && !backup },
  }));
}
function rememberView() {
  if (atHome()) history.replaceState({ ...history.state, homePage: selected }, "", location.href);
}
function snapshot() {
  return { layout: structuredClone(layout), selected };
}
function restore(state) {
  ({ layout, selected } = state);
  rememberView();
  render();
}
function edit() {
  if (backup || saving || !editable) return;
  backup = snapshot();
  historySteps.length = 0;
  message();
  sendPreferences();
  render();
}
function change(mutate, focus) {
  if (!backup || saving) return;
  historySteps.push(snapshot());
  if (historySteps.length > 40) historySteps.shift();
  mutate();
  rememberView();
  message();
  render();
  if (focus) {
    const node = findNode(focus);
    node?.querySelector(".hc-config")?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "nearest" });
  }
}

function undo() {
  if (!backup || saving || !historySteps.length) return;
  restore(historySteps.pop());
}
function cancel() {
  const state = backup;
  backup = null;
  historySteps.length = 0;
  restore(state);
  message();
  sendPreferences();
}

async function post(next) {
  const result = await api("/api/home", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ layout: next, revision }),
  });
  revision = result.revision;
}
function showFailure(error) {
  if (error.status === 409) {
    message("另一台设备已更新首页，尚未覆盖。", button("载入最新布局", () => {
      if (!backup) return load();
      confirmChange("载入最新布局", "当前未保存的布局改动将被放弃。", () => { cancel(); load(); });
    }, "hc-plain"));
  } else message(error instanceof TypeError ? "网络连接失败，请重试。" : error.message);
}
async function save() {
  if (!backup || saving) return;
  saving = true;
  grid.inert = hiddenList.inert = true;
  toolbar();
  try {
    await post(layout);
    backup = null;
    historySteps.length = 0;
    message();
  } catch (error) { showFailure(error); }
  finally {
    grid.inert = hiddenList.inert = false;
    saving = false;
    render();
    sendPreferences();
  }
}

document.addEventListener("home:save-navigation", async event => {
  if (!editable || backup || saving) return sendPreferences();
  const next = { ...layout };
  for (const key of ["pinned", "mobileEntry"]) if (event.detail[key] !== undefined) next[key] = event.detail[key];
  saving = true;
  toolbar();
  try {
    await post(next);
    layout = next;
    message();
  } catch (error) {
    showFailure(error);
    document.dispatchEvent(new CustomEvent("home:navigation-error", {detail:{message: error.message}}));
  }
  finally {
    saving = false;
    toolbar();
    sendPreferences();
  }
});

function selectPage(id) {
  selected = id;
  rememberView();
  render();
}
function showPages() {
  const box = popup("切换首页");
  for (const page of layout.pages) {
    const option = button(page.name, () => { modal.close(); selectPage(page.id); }, "hc-option");
    if (page.id === layout.defaultId) option.append(el("small", "", "默认"));
    option.setAttribute("aria-pressed", String(page.id === selected));
    box.append(option);
  }
  const tools = el("div", "hc-actions");
  tools.append(button("新建首页", () => pageForm("new"), "hc-solid", "plus"),
    button("管理当前首页", () => pageForm("rename")));
  box.append(tools);
  modal.showModal();
}
function pageForm(mode) {
  const page = activePage();
  const existing = mode === "rename";
  const copy = mode === "copy";
  const box = popup(existing ? "管理当前首页" : copy ? "复制首页" : "新建首页");
  if (!existing && layout.pages.length >= 20) {
    box.append(el("p", "hc-hint", "已达到 20 套首页上限，请先移除不需要的布局。"));
    modal.showModal();
    return;
  }
  const form = el("form", "hc-form");
  const name = field(form, "首页名称", "text", existing ? page.name : copy ? page.name.slice(0, 36) + " 副本" : "", 40);
  name.required = true;
  name.placeholder = "例如，学习计划";
  const template = !existing && !copy && choose(form, "起始布局", [
    ["empty", "空白首页"], ["daily", "日常 · 投递与阅读"], ["read", "阅读 · 笔记与知识"], ["tasks", "进度 · 任务与统计"],
  ], "empty");
  const check = el("label", "hc-check");
  const defaultPage = el("input", "");
  defaultPage.type = "checkbox";
  defaultPage.disabled = defaultPage.checked = existing && layout.defaultId === page.id;
  check.append(defaultPage, "设为默认首页");
  form.append(check);
  const footer = el("div", "hc-actions");
  if (existing) {
    footer.append(button("复制首页", () => pageForm("copy")));
    if (layout.pages.length > 1) footer.append(button("删除", () => {
      confirmChange("删除这套首页", "仅移除这套布局，资料和插件都会保留。", () => {
        edit();
        change(() => {
          layout.pages = layout.pages.filter(p => p.id !== page.id);
          if (layout.defaultId === page.id) layout.defaultId = layout.pages[0].id;
          selected = layout.defaultId;
        });
      });
    }, "hc-plain hc-danger"));
  }
  const submit = el("button", "hc-btn hc-solid", existing ? "应用" : "创建");
  footer.append(submit);
  form.append(footer, el("small", "hc-hint", "完成编辑后，点「保存首页」同步到其他设备。"));
  name.oninput = () => name.setCustomValidity("");
  form.onsubmit = event => {
    event.preventDefault();
    if (!name.value.trim()) {
      name.setCustomValidity("请填写首页名称");
      return name.reportValidity();
    }
    modal.close();
    edit();
    change(() => {
      if (existing) page.name = name.value.trim();
      else {
        const items = copy ? page.items.map(i => ({ ...structuredClone(i), id: newId() })) : preset(template.value, catalog);
        selected = newId();
        layout.pages.push({ id: selected, name: name.value.trim(), items });
      }
      if (defaultPage.checked) layout.defaultId = selected;
    });
  };
  box.append(form);
  modal.showModal();
  name.focus();
  name.select();
}

function addWidget() {
  const box = popup("添加组件");
  if (currentItems().length >= 48) {
    box.append(el("p", "hc-hint", "每套首页最多 48 个组件。"));
    modal.showModal();
    return;
  }
  const search = el("input", "hc-search");
  search.type = "search";
  search.placeholder = "搜索组件或插件";
  search.setAttribute("aria-label", search.placeholder);
  const list = el("div", "hc-picker");
  for (const def of catalog.values()) {
    const action = button("", () => {
      modal.close();
      edit();
      let id;
      change(() => { id = appendItem(currentItems(), def, catalog); });
      findNode(id)?.querySelector(".hc-config")?.focus();
    }, "hc-choice", def.id);
    const caption = el("span", "hc-caption");
    caption.append(el("strong", "", def.title), el("small", "", [def.plugin, def.description].filter(Boolean).join(" · ")));
    action.append(caption, icon("plus"));
    list.append(action);
  }
  const empty = el("p", "hc-hint", "没有匹配的组件");
  empty.hidden = true;
  search.oninput = () => {
    for (const item of list.children) item.hidden = !item.textContent.toLowerCase().includes(search.value.trim().toLowerCase());
    empty.hidden = Boolean(list.querySelector("button:not([hidden])"));
  };
  box.append(search, list, empty);
  modal.showModal();
}

function configure(item) {
  const def = catalog.get(item.type);
  const box = popup("设置组件");
  const form = el("form", "hc-form");
  const name = field(form, "显示标题", "text", item.title, 60);
  name.placeholder = def?.title || "标题";
  const filter = def?.filterLabel && field(form, def.filterLabel, "text", item.filter, 160);
  const limit = def?.limit && field(form, "最多显示条数", "number", item.limit, item.type === "notes" ? 15 : 20);
  const small = phone.matches;
  const rect = positions().find(r => r.id === item.id);
  const { minW, maxW, minH, maxH } = bounds(def, small);
  const sizes = (a,b) => Array.from({length:b-a+1}, (_,i) => [a+i, String(a+i)]);
  const dims = el("div", "hc-dims");
  const width = choose(dims, "宽度（列）", sizes(minW, maxW), rect.w);
  const height = choose(dims, "高度（行）", sizes(minH, maxH), rect.h);
  form.append(dims);
  const controls = el("div", "hc-actions hc-position");
  for (const [label, dx, dy] of [["上移",0,-1],["下移",0,1],["左移",-1,0],["右移",1,0]]) {
    const action = button(label, () => {
      modal.close();
      change(() => move(currentItems(), item.id, { x: rect.x + dx, y: rect.y + dy }, small, catalog), item.id);
    });
    action.disabled = rect.x + dx < 0 || rect.x + rect.w + dx > columns(small) || rect.y + dy < 0;
    controls.append(action);
  }
  form.append(controls);
  if (small) {
    form.append(el("small", "hc-hint", "手机可单独调整位置、大小和显隐。标题与筛选在各端共享。"));
    form.append(button("仅在手机隐藏", () => {
      modal.close();
      change(() => {
        item.mobile = { x:rect.x, y:rect.y, w:rect.w, h:rect.h, hidden:true };
        compact(currentItems(), true, catalog);
      });
    }));
  }
  const actions = el("div", "hc-actions");
  actions.append(button("移除组件", () => {
    modal.close();
    change(() => {
      const items = currentItems();
      items.splice(items.indexOf(item), 1);
      compact(items, false, catalog);
      compact(items, true, catalog);
    });
  }, "hc-plain hc-danger"));
  actions.append(el("button", "hc-btn hc-solid", "完成"));
  form.append(actions);
  form.onsubmit = event => {
    event.preventDefault();
    modal.close();
    change(() => {
      item.title = name.value.trim();
      if (filter) item.filter = filter.value.trim();
      if (limit) item.limit = Number(limit.value);
      if (rect.w !== Number(width.value) || rect.h !== Number(height.value)) {
        move(currentItems(), item.id, { w: Number(width.value), h: Number(height.value) }, small, catalog);
      }
    }, item.id);
  };
  box.append(form);
  modal.showModal();
}

function resetPage() {
  confirmChange("恢复默认布局", "当前首页将换成日常布局，可在保存前撤销。", () => {
    edit();
    change(() => { activePage().items = preset("daily", catalog); });
  });
}
function toolbar() {
  const heading = el("div", "hc-identity");
  const page = activePage();
  const headline = el("h1", "");
  if (editable) {
    const menu = button(page.name, showPages, "hc-switch");
    menu.append(icon("down"));
    menu.title = "切换和管理首页";
    menu.disabled = Boolean(saving);
    menu.setAttribute("aria-haspopup", "dialog");
    headline.append(menu);
  } else headline.textContent = "工作台首页";
  heading.append(headline, el("p", "", date.format(Date.now())));
  const actions = el("div", "hc-actions");
  if (backup) {
    const back = button("撤销", undo, "hc-plain");
    back.disabled = !historySteps.length;
    actions.append(button("添加组件", addWidget, "", "plus"), back,
      button("恢复默认", resetPage, "hc-plain"), button("取消", cancel, "hc-plain"),
      button(saving ? "保存中…" : "保存首页", save, "hc-solid"));
  } else if (editable) actions.append(button("编辑首页", edit, "", "edit"));
  else if (saving) actions.append(el("small", "hc-hint", "正在保存…"));
  if (saving) actions.inert = true;
  titlebar.replaceChildren(heading, actions);
  root.classList.toggle("hc-editing", Boolean(backup));
}

function handle(label, symbol, style, click) {
  const btn = button("", click, style, symbol);
  btn.setAttribute("aria-label", label);
  btn.title = label;
  return btn;
}
function applyPositions(rects) {
  for (const rect of rects) {
    const tile = findNode(rect.id);
    tile.style.gridColumn = (rect.x + 1) + " / span " + rect.w;
    tile.style.gridRow = (rect.y + 1) + " / span " + rect.h;
  }
}
function render() {
  if (!layout || !atHome()) return;
  toolbar();
  const nodes = document.createDocumentFragment();
  hiddenList.replaceChildren();
  const rects = positions();
  for (const rect of rects) {
    const item = findItem(rect.id);
    const def = catalog.get(item.type);
    const tile = el("section", "hc-box wb-glass");
    tile.dataset.item = item.id;
    tile.dataset.kind = item.type.includes("/") ? "plugin" : item.type;
    tile.setAttribute("aria-label", label(item));
    const heading = widgetHeading(def, item);
    const body = el("div", "hc-body");
    if (backup) {
      heading.querySelector("a")?.remove();
      const settings = () => configure(item);
      const grip = handle("移动" + label(item), "grip", "hc-grip", settings);
      const resize = handle("缩放" + label(item), "resize", "hc-resize", settings);
      grip.onpointerdown = event => startDrag(event, item, rect, false);
      resize.onpointerdown = event => startDrag(event, item, rect, true);
      heading.prepend(grip);
      heading.append(handle("设置" + label(item), "settings", "hc-config", settings));
      tile.append(resize);
      body.inert = true;
    }
    tile.append(heading, body);
    nodes.append(tile);
    widgetContent(body, item, def, board, drafts);
  }
  grid.replaceChildren(nodes);
  applyPositions(rects);
  if (!rects.length) {
    const empty = el("div", "hc-empty wb-glass");
    empty.append(icon("links"), el("h2", "", "从一个组件开始"));
    const actions = el("div", "hc-actions");
    actions.append(button("添加组件", addWidget, "hc-solid", "plus"), button("恢复默认布局", resetPage));
    empty.append(actions);
    grid.append(empty);
  }
  if (backup && phone.matches) {
    const hidden = currentItems().filter(i => i.mobile?.hidden);
    if (hidden.length) hiddenList.append(el("h3", "", "手机上已隐藏"));
    for (const item of hidden) {
      hiddenList.append(button("显示 · " + label(item), () => change(() => {
        delete item.mobile;
      }, item.id)));
    }
  }
}

function startDrag(event, item, rect, resize) {
  if (!event.isPrimary || event.button !== 0 || drag || saving) return;
  const target = event.currentTarget;
  const tile = findNode(item.id);
  const styles = getComputedStyle(grid);
  const stepX = (grid.clientWidth + parseFloat(styles.columnGap)) / columns(phone.matches);
  const stepY = parseFloat(styles.gridAutoRows) + parseFloat(styles.rowGap);
  const initialY = event.pageY;
  const original = positions();
  const phoneMode = phone.matches;
  target.setPointerCapture(event.pointerId);
  let preview, start, timer, lastPoint;
  function update(point) {
    const dx = point.clientX - event.clientX;
    const dy = point.clientY + window.scrollY - initialY;
    if (!start && Math.abs(dx) + Math.abs(dy) < 6) return;
    start = true;
    tile.classList.add("hc-moving");
    const x = Math.round(dx / stepX), y = Math.round(dy / stepY);
    const patch = resize ? { w: rect.w + x, h: rect.h + y } : { x: rect.x + x, y: rect.y + y };
    preview = structuredClone(currentItems());
    move(preview, item.id, patch, phoneMode, catalog);
    applyPositions(rectangles(preview, phoneMode, catalog));
  }
  function scroll() {
    const dy = lastPoint.clientY < 80 ? -12 : lastPoint.clientY > innerHeight - 80 ? 12 : 0;
    if (!dy) return;
    const previous = window.scrollY;
    window.scrollBy(0, dy);
    if (window.scrollY !== previous) {
      update(lastPoint);
      timer = requestAnimationFrame(scroll);
    }
  }
  target.onpointermove = point => {
    lastPoint = point;
    update(point);
    cancelAnimationFrame(timer);
    if (start) timer = requestAnimationFrame(scroll);
  };
  function finish(commit) {
    cancelAnimationFrame(timer);
    drag = null;
    target.onpointermove = target.onpointerup = target.onlostpointercapture = null;
    tile.classList.remove("hc-moving");
    if (!start) return;
    target.addEventListener("click", e => e.stopImmediatePropagation(), { capture:true, once:true });
    if (!commit) applyPositions(original);
    else change(() => { activePage().items = preview; }, item.id);
  }
  drag = { cancel: () => finish(false) };
  target.onpointerup = () => finish(true);
  target.onlostpointercapture = drag.cancel;
}

let lastCompleted;
function updateVisible(forceNotes = false) {
  if (!layout || drag || !atHome()) return;
  for (const item of currentItems()) {
    const body = findNode(item.id)?.querySelector(".hc-body");
    if (!body) continue;
    if (["stats", "pending", "running", "chart", "activity"].includes(item.type)) {
      if (!body.contains(document.activeElement)) boardBody(body, item.type, board, item.limit);
    } else if (item.type === "quick") body.querySelector(".hc-batch").hidden = $("batch-link").hidden;
    else if (forceNotes && item.type === "notes") updateList(body, item);
  }
}
document.addEventListener("workbench:board", event => {
  board = event.detail;
  const completed = board.stats?.complete;
  updateVisible(lastCompleted !== undefined && lastCompleted !== completed);
  lastCompleted = completed;
});
document.addEventListener("workbench:plugins-loaded", () => {
  if (!layout) return;
  for (const item of currentItems().filter(i => i.type === "links")) {
    const body = findNode(item.id)?.querySelector(".hc-body");
    if (body) widgetContent(body, item, catalog.get(item.type), board, drafts);
  }
});
document.addEventListener("workbench:route", () => {
  if (!layout || !atHome()) return;
  const wanted = history.state?.homePage || layout.defaultId;
  if (!grid.children.length) render();
  else if (!backup && selected !== wanted && layout.pages.some(p => p.id === wanted)) selectPage(wanted);
  else updateVisible(true);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && drag) drag.cancel();
  if (backup && atHome() && !modal.open && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    undo();
  }
});
phone.addEventListener("change", () => {
  drag?.cancel();
  if (modal.open) modal.close();
  render();
});
window.addEventListener("beforeunload", event => {
  if (backup && historySteps.length) {
    event.preventDefault();
    event.returnValue = true;
  }
});
function fresh(home, name) {
  return { version: 1, defaultId: "daily", pages: [{ id: "daily", name, items: home }] };
}
async function load() {
  message("正在读取首页…");
  try {
    const result = await api("/api/home");
    editable = true;
    catalog = catalogFor(result.widgets);
    layout = result.layout ?? fresh(preset("daily", catalog), "日常");
    revision = result.revision;
    selected = layout.pages.some(p => p.id === history.state?.homePage) ? history.state.homePage : layout.defaultId;
    message();
  } catch (error) {
    editable = false;
    catalog = catalogFor([]);
    layout = fresh(preset("tasks", catalog), "概览");
    selected = layout.defaultId;
    if (error.status === 403) message();
    else message("暂时无法读取个人布局。", button("重试", load, "hc-plain"));
  }
  render();
  rememberView();
  sendPreferences();
}
load();
