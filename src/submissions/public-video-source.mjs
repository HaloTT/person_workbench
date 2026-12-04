import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractShareUrl, resolveDouyin } from "./douyin.mjs";
import { transcribeVideo } from "./transcription.mjs";

const exec = promisify(execFile);
const videoId = /^[\w-]{11}$/u;

export function publicVideo(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname.replace(/^www\./u, "");
  if (["youtube.com", "m.youtube.com", "youtu.be"].includes(host)) {
    const id = host === "youtu.be" ? url.pathname.slice(1) : url.pathname === "/watch"
      ? url.searchParams.get("v") : /^\/(?:live|shorts|embed)\/([\w-]+)\/?$/u.exec(url.pathname)?.[1];
    if (id && videoId.test(id)) return { platform: "youtube", id, url: `https://www.youtube.com/watch?v=${id}` };
  }
  if (host === "bilibili.com" || host === "m.bilibili.com") {
    const id = /^\/(?:[a-z]{2}(?:-[A-Za-z]+)?\/)?video\/(BV[\dA-Za-z]{10}|av\d+)\/?$/u.exec(url.pathname)?.[1];
    const rawPart = url.searchParams.get("p");
    const part = /^\d{1,4}$/u.test(rawPart ?? "") && Number(rawPart) > 1 ? Number(rawPart) : null;
    if (id) return { platform: "bilibili", id: part ? `${id}:p${part}` : id,
      url: `https://www.bilibili.com/video/${id}` + (part ? `?p=${part}` : "") };
  }
  if (host === "b23.tv" && /^\/[\w-]{1,64}\/?$/u.test(url.pathname)) return { platform: "bilibili", url: url.origin + url.pathname };
  if (["douyin.com", "v.douyin.com", "iesdouyin.com"].includes(host)) {
    try {
      const link = extractShareUrl(url.href);
      return { platform: "douyin", id: /\/video\/(\d+)$/u.exec(link)?.[1], url: link };
    } catch { return null; }
  }
  return null;
}

export function extractPublicVideoUrl(text) {
  for (const url of String(text ?? "").match(/https?:\/\/[^\s<>"'，。！？；：、（）【】《》“”‘’\p{Script=Han}]+/giu) ?? []) {
    const source = publicVideo(url.replace(/[.,;:!?)\]}»]+$/u, "").replace(/^http:/iu, "https:"));
    if (source) return source.url;
  }
  try { return extractShareUrl(text); } catch { /* A message can be a query instead of a URL. */ }
  throw new Error("请粘贴抖音、B 站或 YouTube 的公开视频链接。");
}

async function ytDlp(args, signal, timeout = 90_000) {
  const executable = process.env.WORKBENCH_YTDLP || "yt-dlp";
  try {
    const { stdout } = await exec(executable, ["--ignore-config", "--no-plugin-dirs", "--no-playlist", "--js-runtimes", `node:${process.execPath}`,
      "--no-progress", "--socket-timeout", "12", "--retries", "1", ...args],
    { signal, timeout, maxBuffer: 12 * 1024 * 1024, encoding: "utf8", windowsHide: true });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === "ENOENT") throw new Error("找不到 yt-dlp，请安装后重试，或设置 WORKBENCH_YTDLP。");
    if (/sign in to confirm|login required|members-only|private video|authentication required/iu.test(error.stderr ?? "")) {
      throw new Error("平台要求登录才能读取这个版本的字幕或音轨。");
    }
    throw new Error("视频平台未返回可用的公开字幕或音轨。");
  }
}

async function canonicalSource(source, signal) {
  if (source.id || source.platform !== "bilibili") return source;
  const deadline = AbortSignal.timeout(10_000);
  const response = await fetch(source.url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  const location = response.headers.get("location");
  await response.body?.cancel();
  const result = location && publicVideo(new URL(location, source.url).href);
  if (!result?.id || result.platform !== source.platform) throw new Error("B 站短链没有返回公开视频地址。");
  return result;
}

function captionHost(url, platform) {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  const hosts = platform === "youtube" ? ["youtube.com", "googlevideo.com"] : ["bilibili.com", "bilivideo.com", "hdslb.com"];
  return parsed.protocol === "https:" && !parsed.port && !parsed.username && !parsed.password &&
    hosts.some(host => parsed.hostname === host || parsed.hostname.endsWith("." + host));
}

async function readJson(url, signal) {
  const deadline = AbortSignal.timeout(15_000);
  const response = await fetch(url, { redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if (!response.ok || Number(response.headers.get("content-length")) > 4_000_000) {
    await response.body?.cancel();
    throw new Error("字幕地址不可用。");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4_000_000) throw new Error("字幕超过处理限制。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function timestampRows(rows, duration) {
  const valid = rows.filter(row => Number.isFinite(row.start) && row.start >= 0 && row.text.trim())
    .sort((a, b) => a.start - b.start);
  return valid.map((row, index) => ({ ...row, text: row.text.trim().replace(/\s+/gu, " "),
    end: Math.min(row.end ?? valid[index + 1]?.start ?? row.start + 4, valid[index + 1]?.start ?? Infinity,
      duration ?? Infinity) })).filter(row => row.end > row.start);
}

function groupPublisherCaptions(rows) {
  const grouped = [];
  for (const row of rows) {
    if (/^\[[^\]]+\]$/u.test(row.text)) continue;
    const previous = grouped.at(-1);
    if (previous && row.start - previous.end < 2 && row.end - previous.start <= 13 &&
        (previous.end - previous.start < 7 || !/[.!?。！？]$/u.test(previous.text))) {
      previous.end = row.end;
      previous.text += " " + row.text;
    } else grouped.push({ ...row });
  }
  return grouped;
}

async function platformCaptions(info, platform, signal) {
  const original = (info.language || "").toLowerCase();
  const languages = tracks => Object.entries(tracks ?? {}).filter(([language]) => language !== "live_chat");
  const published = languages(info.subtitles);
  const automatic = languages(info.automatic_captions).filter(([language]) => language.endsWith("-orig") || language === original);
  const ordered = [...published.filter(([lang]) => lang === original), ...automatic, ...published];
  for (const [language, tracks] of new Map(ordered)) {
    const track = tracks.find(item => ["json3", "json"].includes(item.ext) && captionHost(item.url, platform));
    if (!track) continue;
    try {
      const data = await readJson(track.url, signal);
      const rows = platform === "youtube" ? (data.events ?? []).map(item => ({ start: item.tStartMs / 1000,
        end: (item.tStartMs + item.dDurationMs) / 1000, text: (item.segs ?? []).map(segment => segment.utf8).join("") }))
        : (data.body ?? []).map(item => ({ start: item.from, end: item.to, text: String(item.content ?? "") }));
      const transcript = timestampRows(rows, info.duration);
      if (transcript.length) return { transcript, language: language.replace(/-orig$/u, "") };
    } catch { signal?.throwIfAborted(); }
  }
  return {};
}

export async function publisherCaptions(source, evidenceUrl, signal) {
  // The organizer publishes a timestamped transcript alongside the same YouTube video.
  if (source.platform !== "youtube" || !URL.canParse(evidenceUrl)) return null;
  const page = new URL(evidenceUrl);
  if (page.origin !== "https://ai.engineer" || !page.pathname.startsWith(`/talks/${source.id}-`)) return null;
  const response = await fetch(page, { redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
  if (!response.ok) { await response.body?.cancel(); return null; }
  const html = await response.text();
  const slug = /\/api\/data\/transcript\?[^"'<>\s]*?slug=(youtube-[a-f\d]+)/iu.exec(html)?.[1];
  if (!slug) return null;
  const url = new URL("/api/data/transcript", page.origin);
  url.searchParams.set("format", "json");
  url.searchParams.set("slug", slug);
  const data = await readJson(url, signal);
  const durationMatch = /"duration"\s*:\s*"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?"/u.exec(html);
  const duration = durationMatch && (Number(durationMatch[1] ?? 0) * 3600 + Number(durationMatch[2] ?? 0) * 60 + Number(durationMatch[3] ?? 0)) || undefined;
  const transcript = groupPublisherCaptions(timestampRows(data.map(row => ({ start: row.startMs / 1000, text: String(row.text ?? "") })), duration));
  if (!transcript.length) return null;
  return { ...source, title: html.match(/<title>([^<]+)<\/title>/iu)?.[1]?.split(" | ")[0], duration_seconds: duration,
    language: "en", transcript };
}

export async function resolvePublicVideo(url, { playbackOnly, signal, evidenceUrl } = {}) {
  let source = publicVideo(url);
  if (!source) throw new Error("该平台的链接还未接入视频解析。");
  if (source.platform === "douyin") return resolveDouyin(source.url, { playbackOnly });
  if (playbackOnly) return null;
  source = await canonicalSource(source, signal);
  if (evidenceUrl) {
    const official = await publisherCaptions(source, evidenceUrl, signal).catch(() => null);
    signal?.throwIfAborted();
    if (official) return official;
  }
  const info = JSON.parse(await ytDlp(["--dump-single-json", "--no-check-formats", "--", source.url], signal));
  const canonical = publicVideo(info.webpage_url);
  if (!canonical?.id || canonical.platform !== source.platform || info.is_live || (source.id && canonical.id !== source.id)) {
    throw new Error("来源没有返回指定的公开视频。");
  }
  return { ...canonical, title: info.title, description: info.description, author: info.uploader, language: info.language,
    duration_seconds: info.duration, ...await platformCaptions(info, source.platform, signal) };
}

export async function transcribePublicVideo(source, { signal } = {}) {
  if (source.transcript?.length || !["youtube", "bilibili"].includes(source.platform)) return transcribeVideo(source, { signal });
  if (source.duration_seconds > 2 * 60 * 60) throw new Error("本机转写目前支持最长 2 小时的原作。");
  const directory = await mkdtemp(join(tmpdir(), "workbench-public-audio-"));
  try {
    await ytDlp(["-f", "bestaudio[ext=m4a]/bestaudio[ext=webm]", "--max-filesize", "120M", "-o", join(directory, "audio.%(ext)s"),
      "--", source.url], signal, 10 * 60_000);
    const audio = (await readdir(directory)).find(name => /^audio\.(m4a|webm)$/u.test(name));
    if (!audio) throw new Error("原作没有可用的公开音轨。");
    return await transcribeVideo({ ...source, localPath: join(directory, audio) }, { signal });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
