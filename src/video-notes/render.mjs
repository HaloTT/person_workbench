import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { comparisonLabels } from "../knowledge/personalization.mjs";
import { zrokInterstitialHeader } from "../entries/web/workspace-request.js";
import { addAppearance } from "../appearance.mjs";
import { noteReference } from "./note-reference.js";
import { exactPhrases, transcriptEmphasis } from "./transcript-emphasis.mjs";

const readingCss = readFileSync(new URL("./reading-appearance.css", import.meta.url), "utf8");
const sourceLabel = { douyin: "抖音原作", bilibili: "B 站原作", youtube: "YouTube 原作" };
const coverageLabel = { ...comparisonLabels, covered: comparisonLabels.covered + " · 资料库已有相关内容",
  additional: comparisonLabels.additional + " · 对已有资料有新补充" };
const idPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function requiredText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new Error(field + " 需要填写文字。");
  return value;
}

export function validatePersonalPoints(points, note) {
  if (points === undefined) return;
  if (!Array.isArray(points) || points.length > 2) throw new Error("个人重点最多两段。");
  const candidates = [...note.highlights, ...(note.cleaned_transcript ?? [])];
  for (const point of points) {
    if (typeof point?.goal_id !== "string" || !idPattern.test(point.goal_id)) throw new Error("个人重点需要有效的目标 ID。");
    for (const field of ["goal_title", "title", "reason"]) requiredText(point[field], "个人重点 " + field);
    if (!candidates.some(({ start, end }) => start === point.start && end === point.end)) {
      throw new Error("个人重点需要沿用原片逐字稿或精华的时间范围。");
    }
    if (!Object.hasOwn(coverageLabel, point.coverage) || Boolean(point.comparison) !== (point.coverage !== "unknown")) {
      throw new Error("判断资料是否已有需要可核对的参照。");
    }
    if (point.comparison) {
      const { task_id, start, end, title, type } = point.comparison;
      requiredText(title, "参照资料标题");
      if (!["wiki", "note"].includes(type) || typeof task_id !== "string" || !idPattern.test(task_id) ||
        !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end) {
        throw new Error("参照资料需要原片任务 ID 和有效的时间范围。");
      }
    }
  }
}

export function validateVideoNote(note, originalTranscript) {
  requiredText(note?.title, "title");
  requiredText(note.summary, "summary");
  requiredText(note.source?.platform, "source.platform");
  requiredText(note.source.id, "source.id");
  if (note.source.url && new URL(note.source.url).protocol !== "https:") {
    throw new Error("source.url 需要是 HTTPS 地址。");
  }
  for (const url of [note.discovery?.original, note.discovery?.domestic].filter(Boolean)) {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password) throw new Error("视频来源需要公开 HTTPS 链接。");
  }
  if (note.duration_seconds !== undefined && !(Number.isFinite(note.duration_seconds) && note.duration_seconds > 0)) {
    throw new Error("duration_seconds 需要是正数。");
  }
  if (!Array.isArray(note.highlights) || !note.highlights.length) {
    throw new Error("highlights 至少需要一个片段。");
  }
  let previousEnd = 0;
  for (const [index, segment] of note.highlights.entries()) {
    const field = "highlights[" + index + "]";
    requiredText(segment?.title, field + ".title");
    requiredText(segment.summary, field + ".summary");
    if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end) ||
        segment.start < previousEnd || segment.end <= segment.start ||
        segment.end > (note.duration_seconds ?? Infinity)) {
      throw new Error(field + " 的起止秒数无效，片段须按顺序排列且范围不能重叠。");
    }
    previousEnd = segment.end;
  }
  if (note.transcript !== undefined && !Array.isArray(note.transcript)) {
    throw new Error("transcript 需要是一个数组。");
  }
  for (const section of note.transcript ?? []) {
    requiredText(section?.heading, "transcript.heading");
    requiredText(section.text, "transcript.text");
  }
  if (note.cleaned_transcript !== undefined) {
    const rows = note.cleaned_transcript;
    if (!Array.isArray(rows) || !rows.length) {
      throw new Error("清理逐字稿至少需要一个有内容的原始片段。");
    }
    let previousStart = 0;
    let originalIndex = 0;
    for (const [i, row] of rows.entries()) {
      requiredText(row?.text, `cleaned_transcript[${i}].text`);
      if (row.translation !== undefined) requiredText(row.translation, `cleaned_transcript[${i}].translation`);
      if (row.speaker !== undefined) requiredText(row.speaker, `cleaned_transcript[${i}].speaker`);
      if (row.emphasis !== undefined && (!Array.isArray(row.emphasis) || exactPhrases(row.emphasis, row.text).length !== row.emphasis.length)) {
        throw new Error(`清理逐字稿第 ${i + 1} 段的荧光标记应为最多两个不重复的原文短语，每个 2–32 个字。`);
      }
      if (!Number.isFinite(row.start) || !Number.isFinite(row.end) ||
          row.start < previousStart || row.end <= row.start || row.end > (note.duration_seconds ?? Infinity)) {
        throw new Error(`清理逐字稿第 ${i + 1} 段的时间范围无效。`);
      }
      if (originalTranscript) {
        while (originalIndex < originalTranscript.length &&
            (row.start !== originalTranscript[originalIndex].start || row.end !== originalTranscript[originalIndex].end)) {
          originalIndex++;
        }
        if (originalIndex === originalTranscript.length) {
          throw new Error(`清理逐字稿第 ${i + 1} 段需要沿用原始时间稿的起止秒数及顺序。`);
        }
        originalIndex++;
      }
      previousStart = row.start;
    }
  }
  if (note.fine_cut !== undefined) {
    const cut = note.fine_cut;
    if (note.source.platform !== "upload" || !Number.isSafeInteger(cut?.size) || cut.size <= 0 ||
        !Number.isFinite(cut.duration) || cut.duration <= 0 || !Array.isArray(cut.ranges) || !cut.ranges.length) {
      throw new Error("精剪录播的大小或时长无效。");
    }
    let previous = 0;
    for (const range of cut.ranges) {
      if (!Number.isFinite(range?.start) || !Number.isFinite(range.end) || range.start < previous ||
          range.end <= range.start || range.end > (note.duration_seconds ?? Infinity)) {
        throw new Error("精剪区间必须按原片时间排列且不能重叠。");
      }
      previous = range.end;
    }
  }
  validatePersonalPoints(note.personal_points, note);
  return note;
}

function clock(seconds, padMinutes = false) {
  const value = Math.floor(seconds);
  return String(Math.floor(value / 60)).padStart(padMinutes ? 2 : 1, "0")
    + ":" + String(value % 60).padStart(2, "0");
}

function resourceUrl(attribute, value, output) {
  if (!value) return "";
  if (value.startsWith("https://")) {
    return new URL(value).href;
  }
  if (value.includes("://")) throw new Error(attribute + " 需要是 HTTPS 地址或本地文件路径。");
  const input = resolve(value);
  const path = relative(dirname(output), input);
  return isAbsolute(path)
    ? pathToFileURL(input).href
    : path.split(sep).map(encodeURIComponent).join("/");
}

function renderSegment(segment, index) {
  const active = index === 0 ? ' aria-current="true"' : "";
  return `<li><button type="button" class="segment" data-start="${segment.start}" data-end="${segment.end}" data-title="${escapeHtml(segment.title)}"${active}><span class="icon" aria-hidden="true">▶</span><span><span class="time">${clock(segment.start, true)}–${clock(segment.end, true)}</span><strong>${escapeHtml(segment.title)}</strong></span><span class="why">${escapeHtml(segment.summary)}</span></button></li>`;
}

function nativeSegment(segment, videoUrl, source) {
  const row = `<li class="native-segment" data-start="${segment.start}" data-end="${segment.end}">`;
  const title = escapeHtml(segment.title);
  const times = clock(segment.start, true) + "–" + clock(segment.end, true);
  const heading = `<span class="time">${times}</span><strong>${title}</strong>`;
  const description = `<p>${escapeHtml(segment.summary)}</p>`;
  if (!videoUrl) {
    const link = source && publicTimestamp(source, segment.start);
    return `${row}${heading}${description}${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">从 ${clock(segment.start, true)} 回看</a>` : ""}</li>`;
  }
  const fragment = escapeHtml(videoUrl.split("#", 1)[0] + "#t=" + segment.start + "," + segment.end);
  return `${row}${heading}${description}<video class="native-clip" src="${fragment}" controls playsinline webkit-playsinline preload="none" aria-label="播放片段：${title}"></video><a href="${fragment}" target="_blank" rel="noopener noreferrer">单独打开此片段</a></li>`;
}

function publicTimestamp(source, seconds) {
  if (!source.url || !["youtube", "bilibili"].includes(source.platform)) return null;
  const url = new URL(source.url);
  url.searchParams.set("t", String(Math.floor(seconds)));
  return url.href;
}

function renderPersonalPoints(points, videoUrl, embeddedVideo, online) {
  if (!points?.length) return "";
  const rows = points.map(({ start, end, title, goal_title, reason, coverage, comparison }) => {
    const times = `${clock(start, true)}–${clock(end, true)}`;
    const fragment = noteReference({ start, end }, "");
    let action = `<span class="time">${times}</span>`;
    if (videoUrl) {
      const link = online ? fragment : noteReference({ start, end }, videoUrl);
      action = `<a class="time" data-personal-start="${start}" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" aria-label="从 ${times} 开始播放">▶ ${times}</a>`;
    } else if (embeddedVideo) {
      action += ` <button class="time personal-play" type="button" data-personal-start="${start}" hidden>从这里播放</button>`;
    } else if (online) action = `<a class="time" href="${fragment}">${times}</a>`;
    const label = comparison && `参照${comparison.type === "wiki" ? "主题" : "视频"}《${escapeHtml(comparison.title)}》 · ${clock(comparison.start, true)}–${clock(comparison.end, true)}`;
    const prior = comparison ? `<p class="comparison">${online ? `<a href="${escapeHtml(noteReference(comparison))}">${label}</a>` : label}</p>` : "";
    return `<li><div class="personal-meta">${action}<span>${escapeHtml(goal_title)} · ${coverageLabel[coverage]}</span></div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(reason)}</p>${prior}</li>`;
  });
  return `<section class="personal" id="personalPoints" aria-labelledby="personalTitle"><h2 id="personalTitle">对你值得看</h2><ol>${rows.join("")}</ol></section>`;
}

function highlightedText(text, spans) {
  let result = "", position = 0;
  for (const { start, end } of spans) {
    result += escapeHtml(text.slice(position, start)) + `<mark class="transcript-emphasis">${escapeHtml(text.slice(start, end))}</mark>`;
    position = end;
  }
  return result + escapeHtml(text.slice(position));
}

function renderTranscript(sections, note) {
  if (!sections?.length) return "";
  const fallback = !note.cleaned_transcript && transcriptEmphasis(sections, note, false);
  const paragraphs = sections.map(({ heading, text }, i) =>
    `<p><strong>${escapeHtml(heading)}</strong> ${fallback ? highlightedText(text, fallback[i]) : escapeHtml(text)}</p>`);
  return "<details><summary>精炼文字稿</summary>\n        "
    + paragraphs.join("\n        ") + "\n      </details>";
}

function readingRows(cleaned = [], original = []) {
  // Search can match a row omitted or reworded during cleanup. The source transcript
  // is supplied only on the owner's page, including when following a signed link.
  if (!original.length) return cleaned;
  const raw = new Map();
  for (const { start, end, text } of original) {
    if (Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end > start && typeof text === "string" && text.trim()) {
      raw.set(start + "/" + end, { start, end, text, original: true });
    }
  }
  const rows = cleaned.map(row => {
    const key = row.start + "/" + row.end;
    const source = raw.get(key);
    raw.delete(key);
    return source && source.text.trim() !== row.text.trim() ? { ...row, originalText: source.text } : row;
  });
  return raw.size ? [...rows, ...raw.values()].sort((a, b) => a.start - b.start) : rows;
}

function renderCleanedTranscript(rows, note, playable) {
  if (!rows?.length) return "";
  const marks = transcriptEmphasis(rows, note);
  const paragraphs = rows.map(({ start, end, text, translation, speaker, original, originalText }, i) => {
    const times = clock(start, true) + "–" + clock(end, true);
    const time = playable
      ? `<button class="time" type="button" data-transcript-play aria-label="播放逐字稿 ${times}">▶ ${times}</button>`
      : `<span class="time">${times}</span>`;
    const source = originalText ? `<span class="reference-original">原始时间稿 · ${escapeHtml(originalText)}</span>` : "";
    return `<p class="transcript-line" data-start="${start}" data-end="${end}"${original ? " data-original-row" : ""}>${time} ${speaker ? `<strong>${escapeHtml(speaker)} </strong>` : ""}${highlightedText(text, marks[i])}${translation ? `<br><span lang="zh-CN">${escapeHtml(translation)}</span>` : ""}${source}</p>`;
  });
  return '<details id="transcript"><summary>逐字稿</summary>\n        '
    + paragraphs.join("\n        ") + "\n      </details>";
}

export function applyReadingAppearance(html, { online = false } = {}) {
  const readingOnly = /^\s*<!doctype html>\s*<html lang="zh-CN" class="reading-only">/i.test(html);
  return addAppearance(html, { css: readingCss, interactive: online || !readingOnly });
}

export async function renderVideoNote(note, { output, video, poster, embeddedVideo, uploadVideoUrl, fineCut, fullSize, cacheId, online = false, originalRows }) {
  validateVideoNote(note);
  const onlineUpload = online && note.source.platform === "upload" && uploadVideoUrl;
  const readingOnly = note.source.platform === "upload" && !video && !embeddedVideo && !onlineUpload;
  const caching = onlineUpload && fullSize > 0 && cacheId;
  const [template, player, cacheScript] = await Promise.all([
    readFile(new URL("../note.html", import.meta.url), "utf8"),
    readingOnly && !online ? "" : readFile(new URL("../player.js", import.meta.url), "utf8"),
    caching ? readFile(new URL("./playback-cache.js", import.meta.url), "utf8") : ""
  ]);
  const total = note.highlights.reduce((seconds, segment) => seconds + segment.end - segment.start, 0);
  const label = Object.hasOwn(sourceLabel, note.source.platform) ? sourceLabel[note.source.platform] : "查看原作";
  const videoUrl = embeddedVideo ? "" : onlineUpload || resourceUrl("src", video, output);
  const posterUrl = resourceUrl("poster", poster, output);
  const playable = Boolean(videoUrl || embeddedVideo);
  const links = [];
  const addLink = (url, text, original = false) => {
    if (url && !links.some(link => link.url === url)) links.push({ url, text, original });
  };
  const evidence = note.discovery;
  addLink(evidence?.domestic, evidence?.domesticFull ? "国内完整版回看" : "国内转载回看", evidence?.domestic === note.source.url);
  addLink(evidence?.original, "官方原作", evidence?.original === note.source.url);
  addLink(note.source.url, evidence ? "时间码对应视频" : label, true);
  const substitutions = {
    TITLE: escapeHtml(note.title),
    DESCRIPTION: escapeHtml(note.summary),
    SOURCE_LINK: links.map(({ url, text, original }) => `<a${original ? " data-original" : ""} href="${escapeHtml(new URL(url).href)}">${text}</a>`).join(" "),
    META: escapeHtml([note.source.author, note.published_at].filter(Boolean).join(" · ")),
    SUMMARY: escapeHtml(note.summary),
    HTML_ATTRIBUTES: readingOnly ? ' class="reading-only"' : "",
    PLAYER_CLASS: playable ? " is-playable" : "",
    PRELOAD: caching ? "none" : "metadata",
    CUT_MODE: fineCut ? `<button id="cutMode" type="button" aria-pressed="false" data-cut="${escapeHtml(JSON.stringify(fineCut))}">自动精剪 · ${clock(Math.round(fineCut.duration))}</button>` : "",
    CACHE: caching ? `<div class="cache-actions" id="cacheActions" hidden data-header="${zrokInterstitialHeader}" data-id="${escapeHtml(cacheId)}" data-size="${fullSize}">
        <button id="cacheDownload" type="button">下载缓存</button>
        <span id="cacheStatus" role="status"></span>
        <button id="cacheClear" type="button" hidden>清除</button>
      </div>` : "",
    NATIVE_UPLOAD: caching ? `<noscript><video src="${escapeHtml(videoUrl)}" controls playsinline preload="none" aria-label="完整原片"></video></noscript>` : "",
    VIDEO_ATTRIBUTES: [
      embeddedVideo ? inlineVideoAttribute(embeddedVideo) : videoUrl && `${caching ? "data-src" : "src"}="${escapeHtml(videoUrl)}"`,
      posterUrl && `poster="${escapeHtml(posterUrl)}"`,
      playable && note.source.platform === "douyin" && 'data-default-playback-rate="1.25"',
      onlineUpload && 'data-upload-playback',
      caching && "hidden",
      playable && "controls"
    ].filter(Boolean).join(" "),
    SCREEN_ATTRIBUTES: playable || posterUrl ? "" : "hidden",
    NATIVE_HINT: onlineUpload ? "完整原片可在上方播放。" : videoUrl ? "完整原片可在上方播放。下方每个重点片段都有独立的播放键。"
      : embeddedVideo ? "点击原片上的播放键，可按下方时间码拖动进度条回看。"
      : "阅读模式 · 尚未提供可播放的视频。",
    HIGHLIGHT_DURATION: clock(Math.round(total)),
    VIDEO_DURATION: note.duration_seconds ? clock(Math.round(note.duration_seconds)) : "--:--",
    HIGHLIGHT_SECONDS: String(total),
    SEGMENT_COUNT: String(note.highlights.length),
    SEGMENT_TIME_LABEL: readingOnly ? "时间码" : "原片时间",
    NATIVE_LIST_ID: readingOnly ? "" : ' id="nativeSegments"',
    SEGMENTS: note.highlights.map(renderSegment).join("\n        "),
    NATIVE_SEGMENTS: note.highlights.map(segment => nativeSegment(segment, onlineUpload ? "" : videoUrl, note.source)).join("\n        "),
    PERSONAL_POINTS: renderPersonalPoints(note.personal_points, videoUrl, embeddedVideo, online),
    TRANSCRIPT: [renderCleanedTranscript(readingRows(note.cleaned_transcript, originalRows), note, playable),
      renderTranscript(note.transcript, note)].filter(Boolean).join("\n"),
    PLAYER_SCRIPT: (cacheScript + "\n" + player).replace(/<\/script/gi, "<\\/script")
  };
  const blocks = { PLAYBACK: !readingOnly, READING_ONLY: readingOnly, SCRIPT: Boolean(player) };
  const page = template.replace(/^ *\{\{#(PLAYBACK|READING_ONLY|SCRIPT)\}\}\r?\n([\s\S]*?)^ *\{\{\/\1\}\}\r?\n/gm,
    (_, block, content) => blocks[block] ? content : "");
  const html = page.replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(substitutions, name)) throw new Error("未知模板字段 " + name);
    return substitutions[name];
  });
  return applyReadingAppearance(html, { online });
}

function inlineVideoAttribute({ type, bytes }) {
  if (!/^video\/[a-z0-9.+-]+$/i.test(type) || !Buffer.isBuffer(bytes)) {
    throw new Error("内嵌录播需要有效的视频类型和文件内容。");
  }
  return `src="data:${type};base64,${bytes.toString("base64")}"`;
}
