import { workspaceFetch } from "./workspace-request.js";

const dialog = document.getElementById("note-revision");
const open = document.getElementById("revision-open");
const result = document.getElementById("revision-result");
const find = selector => dialog.querySelector(selector);
const version = find("#revision-version");
const tags = find("#revision-tags");
const summary = find("#revision-summary");
const search = find("#revision-search");
const page = find("[data-page]");
const submit = find('[type="submit"]');
const retry = find("[data-retry]");
const message = find("[data-message]");
const content = find("[data-content]");
const review = find("[data-review]");
const names = { tags: "标签", summary: "摘要", cleaned_transcript: "逐字稿", transcript: "精炼文字稿" };
const wikiSources = {
  original: "Wiki 自动整理使用原始时间稿。修订只更改笔记，不改原始时间稿。",
  cleaned: "此篇缺少原始时间稿。Wiki 使用清理稿，修订后请在知识库检查引用，按需重新整理。",
  highlights: "Wiki 整理使用精华片段。修订不会更改这些片段。",
};
const evidenceLabels = {
  retained: "引用原文仍匹配", restored: "修订后原文恢复匹配", changed: "修订后引用原文将不匹配",
  stale: "引用原文已不匹配", unchecked: "请手动核对原文",
};
const pageSize = 8;
let saved, rows, matches, confirmation, saving, loading;

function time(seconds) {
  const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
  const whole = String(Math.floor(seconds % 60)).padStart(2, "0");
  const fraction = String(seconds).split(".")[1];
  return minutes + ":" + whole + (fraction ? "." + fraction : "");
}

function status(text, error = false) {
  message.textContent = text;
  message.classList.toggle("revision-error", error);
}

function historical() { return saved.version !== saved.revision; }
function dirty() {
  return saved && !historical() && (tags.value !== saved.tags.join("，") || summary.value !== saved.summary ||
    rows.some(row => row.value !== row.original));
}

function showReferences(target, refs) {
  target.replaceChildren(...refs.map(({ kind, title, start, end, evidence }) => {
    const item = document.createElement("li");
    const range = start == null ? "" : " · " + time(start) + "–" + time(end);
    item.textContent = kind + " · " + title + range + (evidence ? " · " + evidenceLabels[evidence] : "");
    return item;
  }));
}

function showRows() {
  const start = page.selectedIndex * pageSize;
  find("[data-prev]").disabled = page.selectedIndex <= 0;
  find("[data-next]").disabled = page.selectedIndex >= page.options.length - 1;
  const group = find("[data-rows]");
  group.replaceChildren();
  if (!matches.length) group.textContent = "未找到匹配的段落，请换个关键词。";
  for (const row of matches.slice(start, start + pageSize)) {
    const label = document.createElement("label");
    const input = document.createElement("textarea");
    label.textContent = row.label;
    label.htmlFor = input.id = "revision-" + row.key + "-" + row.index;
    input.value = row.value;
    input.rows = 3;
    input.maxLength = 65536;
    input.readOnly = historical();
    input.addEventListener("input", () => { row.value = input.value; });
    group.append(label, input);
  }
}

function filter() {
  const term = search.value.trim().toLowerCase();
  matches = rows.filter(row => (row.label + " " + row.value).toLowerCase().includes(term));
  const count = Math.max(1, Math.ceil(matches.length / pageSize));
  page.replaceChildren(...Array.from({ length: count }, (_, index) => new Option((index + 1) + " / " + count)));
  showRows();
}

function showForm() {
  confirmation = undefined;
  review.hidden = true;
  content.hidden = submit.hidden = false;
  submit.textContent = historical() ? "回退到此版本" : "保存修订";
  status(historical() ? "回退将另存为新版本，保留全部历史。" : "修订后的正文会同步到分享页。");
}

function showVersion(data) {
  saved = data;
  version.replaceChildren(...data.history.map(item => {
    const label = item.revision ? "版本 " + item.revision : "原文";
    const date = item.saved_at == null ? "" : " · " + new Date(item.saved_at).toLocaleString("zh-CN", { hour12: false });
    const current = item.revision === data.revision ? "（当前）" : "";
    const warning = item.review_count ? " · 需复核引用" : "";
    return new Option(label + current + date + warning, item.revision);
  }));
  version.value = data.version;
  const entry = data.history.find(item => item.revision === data.version);
  const from = entry.restored_from == null ? "" : "已回退到" + (entry.restored_from ? "版本 " + entry.restored_from : "原文") + " · ";
  find("[data-history]").textContent = entry.revision ? from + entry.fields.map(field => names[field]).join("、") : "首次归档的内容";
  find("[data-wiki-source]").hidden = !data.wiki_source;
  find("[data-wiki-source]").textContent = wikiSources[data.wiki_source] ?? "";
  find("[data-previous]").hidden = !data.review.length;
  find("[data-previous]").open = false;
  showReferences(find("[data-previous] ul"), data.review);
  tags.value = data.tags.join("，");
  summary.value = data.summary;
  tags.readOnly = summary.readOnly = historical();
  rows = ["cleaned_transcript", "transcript"].flatMap(key => data[key].map((row, index) => ({
    key, index, value: row.text, original: row.text,
    label: row.heading ?? (time(row.start) + "–" + time(row.end) + (row.speaker ? " · " + row.speaker : "")),
  })));
  find("[data-transcript]").hidden = !rows.length;
  search.value = "";
  filter();
  showForm();
  find(".revision-body").scrollTop = 0;
}

async function request(suffix, options) {
  const response = await workspaceFetch(dialog.dataset.endpoint + suffix, { cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (response.status === 409 && data.confirmation) return data;
  if (!response.ok || !Number.isSafeInteger(data.revision)) {
    if (response.status === 409) retry.hidden = false;
    throw new Error(data.error?.message || "暂时无法处理修订，请重试。");
  }
  return data;
}

async function load(target) {
  if (dirty() && !confirm("重新读取会放弃尚未保存的修订，是否继续？")) {
    version.value = saved.version;
    return;
  }
  const controller = new AbortController();
  loading = controller;
  find(".revision-body").inert = submit.disabled = true;
  retry.hidden = true;
  status("正在读取笔记…");
  try {
    const data = await request(target == null ? "" : "?version=" + target, { signal: controller.signal });
    if (!controller.signal.aborted) showVersion(data);
  } catch (error) {
    if (controller.signal.aborted) return;
    if (saved) version.value = saved.version;
    status(error instanceof TypeError ? "连接中断，请重试。" : error.message, true);
    retry.hidden = false;
  } finally {
    if (loading === controller) {
      loading = undefined;
      find(".revision-body").inert = submit.disabled = false;
    }
  }
}

function changes() {
  const edits = {};
  if (tags.value !== saved.tags.join("，")) edits.tags = tags.value.split(/[,，、]/u).map(tag => tag.trim()).filter(Boolean);
  if (summary.value !== saved.summary) edits.summary = summary.value;
  for (const row of rows) {
    if (row.value !== row.original) (edits[row.key] ??= []).push({ index: row.index, text: row.value });
  }
  return edits;
}

// Only replace the renderer's text and emphasis. Other reading tools own the controls.
function refreshText(data) {
  function replaceBody(line, value, anchor = null) {
    const body = [];
    for (let node = anchor ? anchor.nextSibling : line.firstChild; node; node = node.nextSibling) {
      if (node.nodeName === "BR") break;
      if (node.nodeType === Node.TEXT_NODE || node.matches?.("mark.transcript-emphasis")) body.push(node);
    }
    if (!body.length || body.map(node => node.textContent).join("").trim() === value.trim()) return;
    body[0].replaceWith(document.createTextNode(value));
    for (const part of body.slice(1)) part.remove();
  }
  const lede = document.querySelector(".notes .lede");
  if (lede) replaceBody(lede, data.summary);
  document.querySelector('meta[name="description"]')?.setAttribute("content", data.summary);
  function update(line, row) {
    const anchor = line.querySelector(":scope > strong") ?? line.querySelector(":scope > .time");
    if (row && anchor) replaceBody(line, (row.speaker ? "" : " ") + row.text, anchor);
  }
  const byTime = new Map();
  for (const row of data.cleaned_transcript) {
    const key = row.start + "/" + row.end;
    if (!byTime.has(key)) byTime.set(key, []);
    byTime.get(key).push(row);
  }
  for (const line of document.querySelectorAll("#transcript .transcript-line:not([data-original-row])")) {
    const row = byTime.get(line.dataset.start + "/" + line.dataset.end)?.shift();
    if (!row) continue;
    update(line, row);
    const existing = line.querySelector(":scope > .reference-original");
    if (!row.originalText) {
      existing?.remove();
      continue;
    }
    const source = existing ?? document.createElement("span");
    source.className = "reference-original";
    source.textContent = "原始时间稿 · " + row.originalText;
    if (!existing) line.insertBefore(source, line.querySelector(":scope > .topic-mark"));
  }
  document.querySelectorAll(".notes > details:not([id]) > p").forEach((line, index) => update(line, data.transcript[index]));
}

find("form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!saved || saving || loading) return;
  if (!historical() && !dirty()) return status("没有修改。");
  const input = historical() ? { restore: saved.version } : { edits: changes() };
  saving = true;
  submit.disabled = find(".revision-body").inert = find("[data-close]").disabled = true;
  retry.hidden = true;
  status("正在检查引用并保存…");
  try {
    const data = await request("", { method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision: saved.revision, ...input, confirmation }) });
    if (data.confirmation) {
      confirmation = data.confirmation;
      content.hidden = true;
      review.hidden = false;
      showReferences(find("[data-review] ul"), data.review);
      submit.textContent = historical() ? "确认回退" : "确认保存";
      status("尚未保存。请检查引用，确认后再继续。");
      find(".revision-body").scrollTop = 0;
      return;
    }
    refreshText(data);
    result.textContent = (saved.revision === data.revision ? "内容未变化。" : "已保存版本 " + data.revision + "。") +
      (data.review.length ? "请在版本记录中复核引用。" : "");
    dialog.close();
  } catch (error) {
    status(error instanceof TypeError ? "连接中断，请重试。" : error.message, true);
  } finally {
    saving = false;
    submit.disabled = find(".revision-body").inert = find("[data-close]").disabled = false;
    if (!review.hidden) find("[data-review] h3").focus();
  }
});

open.addEventListener("click", () => {
  result.textContent = "";
  dialog.showModal();
  void load();
});
version.addEventListener("change", () => load(version.value));
search.addEventListener("input", filter);
page.addEventListener("change", showRows);
find("[data-prev]").addEventListener("click", () => { page.selectedIndex--; showRows(); });
find("[data-next]").addEventListener("click", () => { page.selectedIndex++; showRows(); });
find("[data-back]").addEventListener("click", () => { showForm(); version.focus(); });
retry.addEventListener("click", () => load());
function canClose() { return !saving && (!dirty() || confirm("放弃尚未保存的修订？")); }
find("[data-close]").addEventListener("click", () => { if (canClose()) dialog.close(); });
dialog.addEventListener("cancel", event => { if (!canClose()) event.preventDefault(); });
dialog.addEventListener("close", () => {
  loading?.abort();
  saved = rows = matches = confirmation = undefined;
  content.hidden = review.hidden = submit.hidden = true;
  for (const node of dialog.querySelectorAll("[data-rows], [data-history], ul, select")) node.replaceChildren();
  tags.value = summary.value = search.value = "";
  open.focus();
});
window.addEventListener("pagehide", () => { if (dialog.open) dialog.close(); });
open.hidden = false;
