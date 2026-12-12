import { createHash } from "node:crypto";
import { publicVideo } from "./public-video-source.mjs";
import { validTranscript } from "./transcription.mjs";
import { matchesRecordingDuration } from "./video-timeline.js";

function seconds(value) {
  const match = /^(?:(\d{1,3}):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/u.exec(value);
  if (!match) throw new Error("请使用带毫秒时间码的 SRT 或 WebVTT 字幕。");
  return Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

export function parseSubtitles(text, duration) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024 || text.includes("\0")) {
    throw new Error("请选择不超过 1 MB 的 UTF-8 字幕。");
  }
  const blocks = text.replace(/\r\n?/gu, "\n").trim().split(/\n(?:[ \t]*\n)+/u);
  const rows = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/u.test(lines[0]) && !block.includes("-->")) continue;
    if (!lines[0].includes("-->")) lines.shift();
    const range = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/u.exec(lines.shift()?.trim() || "");
    if (!range || lines.some(line => line.includes("-->"))) throw new Error("字幕分段无效，请用空行分隔每段及其时间码。");
    rows.push({ start: seconds(range[1]), end: seconds(range[2]), text: lines.join(" ").trim() });
  }
  const transcript = validTranscript(rows, duration);
  if (!transcript) throw new Error("请核对字幕内容、时间顺序和原作时长，字幕不能超出原作时间轴。");
  return transcript;
}

export function checkTimeline(note, input) {
  const duration = input?.duration_seconds;
  if (input?.confirmed !== true || input.original !== note.original || !Number.isFinite(duration) || duration <= 0) {
    throw new Error("请确认是同一原作，核对原作时长、起点和中间时间码后再补交。");
  }
  return verifyDuration(note.duration_seconds, duration);
}

export function verifyDuration(known, duration) {
  if (known && Math.abs(known - duration) > 0.1) {
    throw new Error("原作时长与当前记录不一致，请刷新后核对时间轴。");
  }
  return known || duration;
}

export function checkRecording(duration, actual) {
  if (!matchesRecordingDuration(duration, actual)) {
    throw new Error("录播与原作时长不一致，请检查是否有片头、剪辑或变速，换用时间轴一致的版本。");
  }
}

export function subtitleSource(original) {
  const video = publicVideo(original);
  return video?.id ? video : { platform: "web", url: original, id: createHash("sha256").update(original).digest("hex") };
}
