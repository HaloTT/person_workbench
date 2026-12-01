import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const sourceLabel = { douyin: "抖音原作", bilibili: "B 站原作" };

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

function readNote(note) {
  requiredText(note?.title, "title");
  requiredText(note.summary, "summary");
  requiredText(note.source?.platform, "source.platform");
  requiredText(note.source.id, "source.id");
  if (note.source.url && new URL(note.source.url).protocol !== "https:") {
    throw new Error("source.url 需要是 HTTPS 地址。");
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
  return note;
}

function clock(seconds, padMinutes = false) {
  const value = Math.floor(seconds);
  return String(Math.floor(value / 60)).padStart(padMinutes ? 2 : 1, "0")
    + ":" + String(value % 60).padStart(2, "0");
}

function resourceAttribute(attribute, value, output) {
  if (!value) return "";
  if (value.startsWith("https://")) {
    return attribute + '="' + escapeHtml(new URL(value).href) + '"';
  }
  if (value.includes("://")) throw new Error(attribute + " 需要是 HTTPS 地址或本地文件路径。");
  const input = resolve(value);
  const path = relative(dirname(output), input);
  const url = isAbsolute(path)
    ? pathToFileURL(input).href
    : path.split(sep).map(encodeURIComponent).join("/");
  return attribute + '="' + escapeHtml(url) + '"';
}

function renderSegment(segment, index) {
  const active = index === 0 ? ' aria-current="true"' : "";
  return `<li><button type="button" class="segment" data-start="${segment.start}" data-end="${segment.end}" data-title="${escapeHtml(segment.title)}"${active}><span class="icon" aria-hidden="true">▶</span><span><span class="time">${clock(segment.start, true)}–${clock(segment.end, true)}</span><strong>${escapeHtml(segment.title)}</strong></span><span class="why">${escapeHtml(segment.summary)}</span></button></li>`;
}

function renderTranscript(sections) {
  if (!sections?.length) return "";
  const paragraphs = sections.map(({ heading, text }) =>
    `<p><strong>${escapeHtml(heading)}</strong> ${escapeHtml(text)}</p>`);
  return "<details><summary>精炼文字稿</summary>\n        "
    + paragraphs.join("\n        ") + "\n      </details>";
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { video: { type: "string" }, poster: { type: "string" } },
    allowPositionals: true
  });
  if (positionals.length !== 2) {
    throw new Error("用法 node scripts/build-note.mjs <笔记.json> <输出.html> [--video <文件或 HTTPS URL>] [--poster <文件或 HTTPS URL>]");
  }
  const [input, destination] = positionals;
  const output = resolve(destination);
  const [json, template, player] = await Promise.all([
    readFile(input, "utf8"),
    readFile(new URL("../src/note.html", import.meta.url), "utf8"),
    readFile(new URL("../src/player.js", import.meta.url), "utf8")
  ]);
  const note = readNote(JSON.parse(json.replace(/^\uFEFF/, "")));
  const total = note.highlights.reduce((seconds, segment) => seconds + segment.end - segment.start, 0);
  const label = Object.hasOwn(sourceLabel, note.source.platform) ? sourceLabel[note.source.platform] : "查看原作";
  const substitutions = {
    TITLE: escapeHtml(note.title),
    DESCRIPTION: escapeHtml(note.summary),
    SOURCE_LINK: note.source.url
      ? `<a href="${escapeHtml(new URL(note.source.url).href)}">${label}</a>`
      : "",
    META: escapeHtml([note.source.author, note.published_at].filter(Boolean).join(" · ")),
    SUMMARY: escapeHtml(note.summary),
    VIDEO_ATTRIBUTES: [
      resourceAttribute("src", values.video, output),
      resourceAttribute("poster", values.poster, output)
    ].filter(Boolean).join(" "),
    HIGHLIGHT_DURATION: clock(Math.round(total)),
    VIDEO_DURATION: note.duration_seconds ? clock(Math.round(note.duration_seconds)) : "--:--",
    HIGHLIGHT_SECONDS: String(total),
    SEGMENT_COUNT: String(note.highlights.length),
    SEGMENTS: note.highlights.map(renderSegment).join("\n        "),
    TRANSCRIPT: renderTranscript(note.transcript),
    PLAYER_SCRIPT: player.replace(/<\/script/gi, "<\\/script")
  };
  const html = template.replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => {
    if (!Object.hasOwn(substitutions, name)) throw new Error("未知模板字段 " + name);
    return substitutions[name];
  });
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, html, "utf8");
  console.log(output);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
