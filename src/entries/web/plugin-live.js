import { workspaceFetch } from "./workspace-request.js";

const regionSelector = "[data-workbench-live]";
const scheduleSelector = "[data-workbench-refresh-after]";
const retryAfter = 10_000;

function refreshAfter(root) {
  const value = Number(root.querySelector(scheduleSelector)?.dataset.workbenchRefreshAfter);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(Math.max(value, 1000), 2_147_483_647) : null;
}

function updateRegions(doc, response) {
  const updates = new Map([...response.querySelectorAll(regionSelector)].map(node => [node.dataset.workbenchLive, node]));
  for (const region of doc.querySelectorAll(regionSelector)) {
    const next = updates.get(region.dataset.workbenchLive);
    if (next && !next.hasAttribute("data-workbench-live-unavailable") && region.innerHTML !== next.innerHTML) {
      region.replaceChildren(...next.childNodes);
    }
  }
}

export function followLiveRegions(frame, target) {
  let timer;
  let request;
  let due;
  const clear = () => {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  };
  function schedule() {
    clearTimeout(timer);
    if (due !== undefined && !document.hidden) timer = setTimeout(refresh, Math.max(0, due - performance.now()));
  }
  function setDelay(ms) {
    due = ms === null ? undefined : performance.now() + ms;
    schedule();
  }
  function framePage() {
    const doc = frame.contentDocument;
    if (!doc) return null;
    const current = new URL(doc.URL);
    return current.origin === target.origin && current.pathname === target.pathname ? doc : null;
  }
  async function refresh() {
    if (document.hidden) return;
    const doc = framePage();
    if (!doc) return;
    const href = doc.querySelector(scheduleSelector)?.getAttribute("href");
    const url = new URL(href || doc.URL, doc.URL);
    if (url.origin !== target.origin || url.pathname !== target.pathname) return;
    url.hash = "";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    request = controller;
    due = undefined;
    const stillCurrent = () => request === controller && framePage() === doc;
    try {
      const res = await workspaceFetch(url, { cache: "no-store", redirect: "error", signal: controller.signal });
      if (!res.ok) throw Object.assign(new Error("更新失败。"), { status: res.status });
      const html = await res.text();
      if (!stillCurrent()) return;
      // Parse into an inert template owned by the sandboxed document, never into the workbench shell.
      const template = doc.createElement("template");
      template.innerHTML = html;
      if (!template.content.querySelector(scheduleSelector)) throw new Error("收到了无效的更新页面。");
      updateRegions(doc, template.content);
      setDelay(refreshAfter(template.content));
    } catch (error) {
      if (!stillCurrent()) return;
      const signedOut = error.status === 401 || error.status === 403;
      const status = doc.querySelector("[data-workbench-live-status]");
      if (status) status.textContent = signedOut ? "刷新已停止，请重新打开工作台。" : "更新暂时失败，正在重试。";
      setDelay(signedOut ? null : retryAfter);
    } finally {
      clearTimeout(timeout);
      if (request === controller) request = undefined;
    }
  }
  function onLoad() {
    clear();
    const doc = framePage();
    setDelay(doc ? refreshAfter(doc) : null);
  }
  frame.addEventListener("load", onLoad);
  document.addEventListener("visibilitychange", schedule);
  return () => {
    clear();
    frame.removeEventListener("load", onLoad);
    document.removeEventListener("visibilitychange", schedule);
  };
}
