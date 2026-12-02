import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const shortHost = "v.douyin.com";
const workHosts = new Set(["douyin.com", "www.douyin.com", "iesdouyin.com", "www.iesdouyin.com"]);
const canonical = (id) => "https://www.douyin.com/video/" + id;

function parseLink(raw) {
  let url;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return;
  if (url.hostname === shortHost && /^\/[A-Za-z0-9_-]{1,80}\/?$/.test(url.pathname)) {
    return { url: url.origin + url.pathname.replace(/\/?$/, "/") };
  }
  if (!workHosts.has(url.hostname)) return;
  const work = /^\/(?:share\/)?video\/(\d{1,20})\/?$/.exec(url.pathname);
  const modal = /^(?:\/|\/discover\/?|\/user\/[^/]+\/?)$/.test(url.pathname)
    ? url.searchParams.get("modal_id") : null;
  const id = work?.[1] ?? modal;
  if (id && /^\d{1,20}$/.test(id)) return { url: canonical(id), id };
}

export function extractShareUrl(shareText) {
  // A copied link often sits between Chinese prose and punctuation. Scheme-less
  // links are accepted only as whole inputs so links nested in another URL aren't promoted.
  const input = typeof shareText === "string" ? shareText.trim() : "";
  const text = /^(?:v\.douyin\.com|(?:www\.)?(?:douyin|iesdouyin)\.com)\/[^\s]+$/i.test(input)
    ? "https://" + input : input;
  const tokens = text.match(/https?:\/\/[^\s<>"'，。！？；：、（）【】《》“”‘’\p{Script=Han}]+/giu);
  for (const token of tokens || []) {
    const clean = token.replace(/[.,;:!?)\]}»]+$/, "").replace(/^http:/i, "https:");
    const link = parseLink(clean);
    if (link) return link.url;
  }
  throw new Error("请粘贴抖音作品的完整分享文案、v.douyin.com 短链或作品页链接。");
}

async function identifyWork(shareUrl) {
  let link = parseLink(extractShareUrl(shareUrl));
  const seen = new Set();
  while (!link.id) {
    if (seen.has(link.url) || seen.size >= 5) throw new Error("抖音短链跳转异常，请重新复制作品链接。");
    seen.add(link.url);
    let response;
    try {
      response = await fetch(link.url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
    } catch {
      throw new Error("无法连接抖音短链，请检查网络后重试，或提交完整作品页链接。");
    }
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw new Error("抖音短链未返回作品地址，请在抖音打开原作后重新分享。");
    }
    let next;
    try { next = parseLink(new URL(location, link.url).href); } catch { /* Invalid redirect. */ }
    if (!next) throw new Error("该短链没有指向支持的抖音作品页，请提交原作链接。");
    link = next;
  }
  return link;
}

async function embedTitle(id) {
  const url = "https://open.douyin.com/api/douyin/v1/video/get_iframe_by_video?video_id=" + id;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(7000) });
  if (!response.ok) { await response.body?.cancel(); return; }
  const result = await response.json();
  if (result.err_no === 0 && typeof result.data?.video_title === "string") {
    return result.data.video_title.trim() || undefined;
  }
}

function localBrowser(chromium) {
  if (process.env.WORKBENCH_BROWSER_PATH) return process.env.WORKBENCH_BROWSER_PATH;
  let candidates = [];
  if (process.platform === "win32") {
    for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean)) {
      candidates.push(join(base, "Google/Chrome/Application/chrome.exe"), join(base, "Microsoft/Edge/Application/msedge.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
  } else {
    candidates = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  }
  return candidates.find(existsSync) ?? chromium.executablePath();
}

function mediaHost(host) {
  return ["douyinvod.com", "zjcdn.com", "douyincdn.com"].some((domain) => host === domain || host.endsWith("." + domain));
}

async function playableUrl(video) {
  // The player publishes both muxed MP4 and video-only DASH variants for the same resolution.
  const variants = [];
  for (const rate of Array.isArray(video?.bit_rate) ? video.bit_rate : []) {
    if (rate?.format !== "mp4" || rate.is_h265 !== 0 || rate.is_bytevc1 === 1) continue;
    let extra;
    try { extra = JSON.parse(rate.video_extra); } catch { continue; }
    const addr = rate.play_addr;
    if (!(Number(extra?.audio_channels) > 0 && Number(extra.audio_sample_rate) > 0) || !Array.isArray(addr?.url_list)) continue;
    const distance = Math.abs(720 - Math.min(addr.width, addr.height));
    variants.push({ urls: addr.url_list, distance, normal: /^normal_/.test(rate.gear_name), size: addr.data_size });
  }
  variants.sort((a, b) => a.distance - b.distance || Number(b.normal) - Number(a.normal) || a.size - b.size);
  const timeout = AbortSignal.timeout(9000);
  const seen = new Set();
  for (const { urls } of variants) {
    for (const raw of urls) {
      if (timeout.aborted || seen.size >= 8) return;
      if (typeof raw !== "string" || !URL.canParse(raw)) continue;
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.port || url.username || url.password || !mediaHost(url.hostname) || seen.has(raw)) continue;
      seen.add(raw);
      try {
        const response = await fetch(url, { redirect: "manual", headers: { Range: "bytes=0-15" }, signal: timeout });
        if (response.status !== 206 || !/^bytes 0-15\/\d+$/i.test(response.headers.get("content-range") ?? "")) {
          await response.body?.cancel();
          continue;
        }
        const reader = response.body.getReader();
        try {
          const { value } = await reader.read();
          if (value?.length >= 8 && Buffer.from(value).toString("ascii", 4, 8) === "ftyp") return url.href;
        } finally { await reader.cancel(); }
      } catch { /* A published mirror can be expired or unavailable. */ }
    }
  }
}

async function nativeCaptions(page) {
  const hasTrack = await page.evaluate(() => {
    const tracks = Array.from(document.querySelector("video")?.textTracks ?? []);
    const track = tracks.find((item) => item.kind === "subtitles" || item.kind === "captions");
    if (!track) return false;
    track.mode = "hidden";
    return true;
  });
  if (!hasTrack) return;
  await page.waitForFunction(() => Array.from(document.querySelector("video")?.textTracks ?? [])
    .some((track) => track.cues?.length), null, { timeout: 1800 }).catch(() => {});
  const cues = await page.evaluate(() => {
    const track = Array.from(document.querySelector("video")?.textTracks ?? [])
      .find((item) => ["subtitles", "captions"].includes(item.kind) && item.cues?.length);
    return Array.from(track?.cues ?? [], (cue) => ({
      start: cue.startTime, end: cue.endTime, text: cue.getCueAsHTML?.().textContent?.trim() ?? ""
    })).filter((cue) => cue.text && cue.start >= 0 && cue.end > cue.start);
  });
  if (cues.length) return cues;
}

async function playerMetadata(id, playbackOnly) {
  const { chromium } = require(process.env.WORKBENCH_PLAYWRIGHT_PATH || "playwright-core");
  const browser = await chromium.launch({ executablePath: localBrowser(chromium), headless: true, timeout: 10000 });
  try {
    const page = await browser.newPage({ serviceWorkers: "block", acceptDownloads: false });
    const player = "https://open.douyin.com/player/video?vid=" + id + "&autoplay=0";
    // Observe what the ordinary public player loads in its fresh guest session.
    // Keep the original media, analytics and off-site navigations out of this metadata request.
    await page.route("**/*", (route) => {
      const req = route.request(), url = new URL(req.url());
      const allowedHost = ["open.douyin.com", "www.douyin.com"].includes(url.hostname) ||
        url.hostname.endsWith(".open-douyin.com") || url.hostname.endsWith(".bytetos.com");
      const playerAuthorization = req.method() === "POST" && url.origin === "https://open.douyin.com" &&
        url.pathname === "/api/douyin/v1/open/auth/embed_video/";
      const captionHost = !playbackOnly && req.resourceType() === "texttrack" && mediaHost(url.hostname);
      const allowed = url.protocol === "https:" && (allowedHost || captionHost) && (req.method() === "GET" || playerAuthorization) &&
        req.resourceType() !== "media" && (!req.isNavigationRequest() || url.href === player);
      return allowed ? route.continue() : route.abort();
    });
    const [response] = await Promise.all([
      page.waitForResponse((res) => {
        const url = new URL(res.url());
        return url.origin === "https://www.douyin.com" && url.pathname === "/aweme/v1/web/aweme/detail/" &&
          url.searchParams.get("aweme_id") === id;
      }, { timeout: 12000 }),
      page.goto(player, { waitUntil: "domcontentloaded", timeout: 12000 })
    ]);
    if (!response.ok()) return;
    const work = (await response.json()).aweme_detail;
    if (String(work?.aweme_id) !== id || Number(work.status?.private_status ?? 0) !== 0) return;
    if (playbackOnly) return { mediaUrl: await playableUrl(work.video) };
    const duration = Number(work.video?.duration) / 1000;
    const [mediaUrl, transcript] = await Promise.all([
      playableUrl(work.video), nativeCaptions(page).catch(() => undefined)
    ]);
    return {
      ...(typeof work.desc === "string" && work.desc.trim() ? { title: work.desc.trim() } : {}),
      ...(typeof work.author?.nickname === "string" && work.author.nickname.trim() ? { author: work.author.nickname.trim() } : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { duration_seconds: duration } : {}),
      ...(mediaUrl ? { mediaUrl } : {}), ...(transcript ? { transcript } : {})
    };
  } finally { await browser.close(); }
}

export async function resolveDouyin(shareUrl, { playbackOnly = false } = {}) {
  const { id, url } = await identifyWork(shareUrl);
  if (playbackOnly) {
    const details = await playerMetadata(id, true).catch(() => undefined);
    return { platform: "douyin", id, url, ...details };
  }
  const [title, details] = await Promise.all([
    embedTitle(id).catch(() => undefined),
    playerMetadata(id).catch(() => undefined)
  ]);
  return { platform: "douyin", id, url, ...(title ? { title } : {}), ...details };
}
