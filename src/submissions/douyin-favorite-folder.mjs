import { launchLocalChromium } from "./local-chromium.mjs";

const directoryPath = "/aweme/v1/web/collects/list/";
const videosPath = "/aweme/v1/web/collects/video/list/";
const ownCollection = "https://www.douyin.com/user/self?showTab=favorite_collection";
const digits = value => typeof value === "string" && /^\d{1,20}$/u.test(value);

function identifier(value) {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : digits(value) ? value : null;
}

function responseData(text) {
  // Douyin IDs can be unquoted 64-bit numbers. Keep their original decimal representation.
  return JSON.parse(text, (_key, value, context) =>
    typeof value === "number" && !Number.isSafeInteger(value) ? context.source : value);
}

export function createFolderCapture(title) {
  if (typeof title !== "string" || !title.trim() || title.trim().length > 100) throw new Error("请指定抖音收藏夹的完整名称。");
  title = title.trim();
  const folderIds = new Set();
  const pages = new Map();
  function wants(value) {
    const url = endpoint(value);
    if (!url) return false;
    return url.pathname === directoryPath || (url.pathname === videosPath && folderIds.has(url.searchParams.get("collects_id")));
  }
  function accept(value, text) {
    if (!wants(value)) return;
    const url = new URL(value);
    const body = responseData(text);
    if (body?.status_code !== 0) return;
    if (url.pathname === directoryPath) {
      for (const row of body.collects_list ?? []) {
        const id = identifier(row.collects_id_str ?? row.collects_id);
        if (id && row.collects_name === title) folderIds.add(id);
      }
      return;
    }
    const cursor = url.searchParams.get("cursor") ?? "0";
    const more = body.has_more;
    if (!digits(cursor) || ![0, 1, false, true].includes(more) || !Array.isArray(body.aweme_list)) return;
    const next = more ? identifier(body.cursor) : null;
    if (more && !next) return;
    const items = [];
    for (const work of body.aweme_list) {
      const id = identifier(work?.aweme_id);
      if (!id || work.images?.length || !work.video || Number(work.status?.is_delete ?? 0) !== 0 ||
          Number(work.status?.private_status ?? 0) !== 0) continue;
      const title = typeof work.desc === "string" ? work.desc.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 160) : "";
      items.push({ id, title: title || "抖音作品 " + id, url: "https://www.douyin.com/video/" + id });
    }
    pages.set(cursor, { next, items });
  }
  function result() {
    if (!folderIds.size) throw new Error("没有在本人抖音收藏目录中找到这个名称，请核对名称并打开对应收藏夹。");
    if (folderIds.size > 1) throw new Error("抖音目录中有多个同名收藏夹，请区分名称后重试。");
    const visited = new Set();
    const videos = new Map();
    let cursor = "0";
    while (cursor !== null) {
      const page = pages.get(cursor);
      if (!page || visited.has(cursor)) throw new Error("未取得这个收藏夹的连续完整分页。请重新打开该夹并滚动至末尾后重试。");
      visited.add(cursor);
      for (const item of page.items) videos.set(item.id, item);
      cursor = page.next;
    }
    return { title, items: [...videos.values()] };
  }
  return { wants, accept, result };
}

function endpoint(value) {
  const url = new URL(value);
  return ["https://www.douyin.com", "https://www-hj.douyin.com"].includes(url.origin) &&
    [directoryPath, videosPath].includes(url.pathname) ? url : null;
}

export async function readDouyinFavoriteFolder(name, { waitForSelection, openBrowser = launchLocalChromium } = {}) {
  const capture = createFolderCapture(name);
  if (typeof waitForSelection !== "function") throw new Error("需要本人在抖音窗口打开指定收藏夹。");
  const browser = await openBrowser({ headless: false });
  try {
    const context = await browser.newContext({ acceptDownloads: false });
    const page = await context.newPage();
    const ownPaths = new Set(["/user/self"]);
    // The site's initial navigation can redirect /user/self to the owner's canonical page.
    page.on("response", response => {
      const request = response.request();
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      let first = request;
      while (first.redirectedFrom()) first = first.redirectedFrom();
      const origin = new URL(first.url());
      const final = new URL(response.url());
      if (origin.origin === "https://www.douyin.com" && origin.pathname === "/user/self" &&
          final.origin === origin.origin && /^\/user\/[\w-]+\/?$/u.test(final.pathname)) {
        ownPaths.add(final.pathname.replace(/\/$/u, ""));
      }
    });
    const pending = new Set();
    let directoryRead = Promise.resolve();
    page.on("request", request => {
      const url = endpoint(request.url());
      if (!url) return;
      const frame = request.frame();
      if (frame !== page.mainFrame()) return;
      const location = new URL(frame.url());
      if (location.origin !== "https://www.douyin.com" || !ownPaths.has(location.pathname.replace(/\/$/u, ""))) return;
      const prior = directoryRead;
      const reading = (async () => {
        await prior;
        if (!capture.wants(url)) return;
        const response = await request.response();
        if (response?.ok()) capture.accept(url, await response.text());
      })().catch(() => { /* Missing pages are reported before any work is submitted. */ });
      if (url.pathname === directoryPath) directoryRead = reading;
      pending.add(reading);
      void reading.finally(() => pending.delete(reading));
    });
    await page.goto(ownCollection, { waitUntil: "domcontentloaded" });
    await waitForSelection();
    let timer;
    try {
      await Promise.race([Promise.all([...pending]), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("收藏夹页面仍在加载，请待页面加载完整后重试。")), 15_000);
      })]);
    } finally { clearTimeout(timer); }
    return capture.result();
  } finally { await browser.close(); }
}
