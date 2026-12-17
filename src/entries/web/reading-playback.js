import { workspaceFetch } from "./workspace-request.js";
import { noteReference } from "../../video-notes/note-reference.js";

const panel = document.getElementById("reading-playback");
const player = document.getElementById("player");
const find = selector => panel.querySelector(selector);
const resume = find("[data-resume]");
const retry = find("[data-retry]");
const progress = find("[data-progress-status]");
const details = find("details");
const list = find("ul");
const add = find("[data-add]");
const form = find("form");
const text = form.elements.text;
const time = form.elements.time;
const cancel = find("[data-cancel]");
const status = find("[data-note-status]");
const error = find("[data-note-error]");
const media = () => document.getElementById("video");
const playable = () => Boolean(media()?.getAttribute("src") || media()?.getAttribute("data-src"));
const play = position => player.dispatchEvent(new CustomEvent("play-original", { detail: position }));
let state, writing, playing, pending, lastSaved = 0, draftId;

function timestamp(seconds) {
  const ms = Math.floor(seconds * 1000);
  const tail = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
  return Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0") + (tail ? "." + tail : "");
}

function seconds(value) {
  const match = /^(?:(\d+):([0-5]\d(?:\.\d+)?)|(\d+(?:\.\d+)?))$/.exec(value.trim());
  if (!match) throw new Error("请填写分:秒或秒数。");
  return match[3] ? Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
}

function message(node, value) {
  node.textContent = value;
  node.hidden = !value;
}

async function request(method, data, id) {
  const url = panel.dataset.endpoint + (id ? "/annotations/" + id : "");
  const response = await workspaceFetch(url, { method, cache: "no-store", keepalive: method === "PUT" && !id,
    ...(data && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }) })
    .catch(() => { throw new Error("无法连接工作台，请重试。"); });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error?.message || "工作台未返回有效的播放记录，请重试。");
  return result;
}

function showResume() {
  resume.hidden = !playable() || playing || !state?.position || location.hash.startsWith("#t=");
  if (!resume.hidden) resume.textContent = "从上次的 " + timestamp(state.position) + " 继续";
}

function mountShortcut() {
  if (!playable() || player.querySelector(".quick-annotation")) return;
  const quick = document.createElement("button");
  quick.type = "button";
  quick.className = "quick-annotation";
  quick.textContent = "记下当前时间的想法";
  quick.addEventListener("click", begin);
  player.append(quick);
}

async function load() {
  retry.hidden = true;
  message(progress, "正在读取播放进度…");
  try {
    const latest = await request("GET");
    if (!Number.isSafeInteger(latest.revision) || !Array.isArray(latest.annotations)) throw new Error("播放记录无效，请重试。");
    state = latest;
    showResume();
    renderAnnotations();
    mountShortcut();
    message(progress, "");
    details.hidden = false;
    if (!playing) void saveProgress();
  } catch (failure) {
    message(progress, failure.message);
    retry.hidden = false;
  }
}

// Only real playback advances the remote position. Opening a link or preloading a
// second media element must not overwrite the position saved by another device.
async function saveProgress() {
  if (writing || pending == null || !state || !retry.hidden) return;
  const position = pending;
  pending = null;
  if (position === state.position) return;
  writing = true;
  lastSaved = Date.now();
  try {
    const saved = await request("PUT", { position, revision: state.revision });
    state.position = saved.position;
    state.revision = saved.revision;
  } catch (failure) {
    message(progress, failure.message);
    retry.hidden = false;
  } finally {
    writing = false;
    if (!playing || document.hidden) void saveProgress();
  }
}

function capture(flush) {
  const video = media();
  if (!playing || !video || video.error || video.seeking || !video.readyState) return;
  pending = video.ended ? 0 : Math.floor((player.originalTime?.() ?? video.currentTime) * 1000) / 1000;
  if (flush || Date.now() - lastSaved >= 5000) void saveProgress();
}

player?.addEventListener("playing", event => {
  if (event.target !== media()) return;
  playing = true;
  resume.hidden = true;
}, true);
player?.addEventListener("timeupdate", event => {
  if (event.target === media()) capture(false);
}, true);
player?.addEventListener("pause", event => {
  if (event.target !== media()) return;
  capture(true);
  playing = false;
}, true);
document.addEventListener("visibilitychange", () => { if (document.hidden) capture(true); });
window.addEventListener("pagehide", () => capture(true));
window.addEventListener("hashchange", showResume);
resume.addEventListener("click", () => play(state.position));
retry.addEventListener("click", () => {
  media()?.pause();
  pending = null;
  void load();
});

function begin() {
  const video = media();
  video?.pause();
  details.open = true;
  if (form.hidden) {
    draftId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    time.value = timestamp(player?.originalTime?.() ?? video?.currentTime ?? 0);
    add.hidden = true;
    form.hidden = false;
    message(status, "");
    message(error, "");
  }
  text.focus();
  text.scrollIntoView({ block: "center" });
}

function finish() {
  form.reset();
  form.hidden = true;
  add.hidden = false;
  add.focus();
  message(error, "");
}

function renderAnnotations() {
  find("[data-count]").textContent = state.annotations.length ? "（" + state.annotations.length + "）" : "";
  list.replaceChildren();
  for (const note of state.annotations) {
    const row = document.createElement("li");
    const point = document.createElement("button");
    point.type = "button";
    point.textContent = timestamp(note.position);
    if (playable()) point.addEventListener("click", () => play(note.position));
    else {
      const line = Array.from(document.querySelectorAll(".transcript-line"))
        .find(item => Number(item.dataset.start) <= note.position && Number(item.dataset.end) > note.position);
      if (line) point.addEventListener("click", () => {
        location.hash = noteReference({ start: Number(line.dataset.start), end: Number(line.dataset.end) }, "");
      });
      else point.disabled = true;
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", "删除 " + timestamp(note.position) + " 的摘记");
    remove.addEventListener("click", async () => {
      if (!window.confirm("删除这条时间码摘记？")) return;
      remove.disabled = true;
      message(error, "");
      try {
        await request("DELETE", null, note.id);
        state.annotations = state.annotations.filter(item => item.id !== note.id);
        renderAnnotations();
        message(status, "摘记已删除。");
        details.querySelector("summary").focus();
      } catch (failure) {
        message(error, failure.message);
        remove.disabled = false;
      }
    });
    const content = document.createElement("p");
    content.textContent = note.text;
    row.append(point, remove, content);
    list.append(row);
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  message(error, "");
  message(status, "正在保存摘记…");
  for (const field of form.elements) field.disabled = true;
  try {
    const item = await request("PUT", { position: seconds(time.value), text: text.value.trim() }, draftId);
    state.annotations.push(item);
    state.annotations.sort((a, b) => a.position - b.position);
    renderAnnotations();
    finish();
    message(status, "摘记已保存。");
  } catch (failure) {
    message(status, "");
    message(error, failure.message);
  } finally {
    for (const field of form.elements) field.disabled = false;
  }
});
cancel.addEventListener("click", finish);
form.addEventListener("keydown", event => { if (event.key === "Escape" && !cancel.disabled) finish(); });
add.addEventListener("click", begin);
panel.hidden = false;
void load();
