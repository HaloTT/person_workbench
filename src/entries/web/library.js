import { $, api, element, localLink, message } from "./navigation.js";
import { clipLink, comparisonPanel } from "./library-comparisons.js";

const kinds = {
  notes: "视频笔记", clips: "原片片段", external: "导入文字", personal: "我的笔记", comparisons: "推荐对照",
  points: "Wiki 知识点", questions: "问答", feedback: "首次自测", observations: "个人观察"
};
const platforms = { external: "导入文字", upload: "本地上传", douyin: "抖音", bilibili: "B 站", youtube: "YouTube" };
const date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium" });
const observedTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hourCycle: "h23",
  year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
const form = $("library-form");
const results = $("library-results");
const status = $("library-status");
const retry = $("library-retry");
const pages = $("library-pages");
let lastSearch;
let pending;

for (const [key, label] of Object.entries(kinds)) form.elements.kind.add(new Option(label, key));

function options(select, items) {
  const value = select.value;
  select.replaceChildren(select.options[0], ...items.map(([key, label]) => new Option(label, key)));
  if (items.some(([key]) => key === value)) select.value = value;
}

function citedText(ref) {
  const { task_id: id, start, end, digest } = ref;
  const imported = id.startsWith("ext-");
  const fold = element("details", "library-citation");
  const summary = element("summary", "", "核对原文片段");
  const version = element("span", "library-version", "引文版本 " + digest.slice(0, 8));
  version.title = "SHA-256 " + digest;
  summary.append(version);
  const status = element("p", "library-meta");
  status.setAttribute("role", "status");
  const quote = element("blockquote", "library-quote");
  quote.hidden = true;
  const retry = element("button", "text-btn", "重新核对");
  retry.type = "button";
  retry.hidden = true;
  fold.append(summary, status, quote, retry);
  let pending;
  async function load() {
    retry.hidden = true;
    quote.hidden = true;
    message(status, "正在核对原文…");
    const request = pending = new AbortController();
    const range = new URLSearchParams({ id, start, end, digest });
    try {
      const result = await api("/api/wiki/source?" + range, { signal: request.signal });
      if (pending !== request) return;
      if (typeof result?.text !== "string" || (imported && result.text.length !== end - start)) {
        throw new Error("无法核对引文范围，请重新搜索。");
      }
      quote.textContent = result.text;
      quote.hidden = false;
      message(status, "");
    } catch (error) {
      if (pending !== request) return;
      message(status, error instanceof TypeError ? "暂时无法读取原文。" : error.message, true);
      retry.hidden = false;
    }
  }
  fold.addEventListener("toggle", () => {
    pending?.abort();
    pending = undefined;
    quote.textContent = "";
    if (fold.open) load();
  });
  retry.addEventListener("click", load);
  return fold;
}

function addReference(article, ref, showTitle = true) {
  const imported = ref.task_id.startsWith("ext-");
  const label = imported ? (showTitle && ref.title || "定位导入原文") : (ref.title || "回看原片");
  article.append(clipLink(ref, label));
  if (ref.digest) article.append(citedText(ref));
  else if (imported) article.append(element("p", "library-meta", "引文版本待核实"));
}

function row(group, item, labels) {
  const article = element("article", "library-result");
  const heading = element("h3", "");
  const meta = [];
  const imported = item.task_id?.startsWith("ext-");
  if (imported) {
    heading.textContent = item.title;
    if (Number.isFinite(item.archived_at)) meta.push(date.format(item.archived_at) + " 导入");
    meta.push("资料版本 " + item.task_id.slice(4, 12));
  } else if (item.task_id) {
    const link = group === "clips" ? clipLink(item, item.title) : localLink(
      `/notes/${encodeURIComponent(item.task_id)}/` + (group === "personal" ? "#reading-personal-text" : ""), item.title);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    heading.append(link);
    meta.push(platforms[item.platform] ?? item.platform, item.read ? "已读" : "未读",
      item.archived_at === null ? "归档日期未知" : date.format(item.archived_at), ...item.tags.map(tag => "#" + tag));
  } else {
    heading.textContent = item.question || item.page || item.title;
    if (group === "questions") meta.push(item.page);
    if (item.goal_title) meta.push(item.goal_title);
    if (group === "feedback") meta.push(item.correct ? "答对" : "待复习", date.format(item.answered_at));
    if (group === "observations") {
      if (item.practice) meta.push(item.practice.channel === "wechat" ? "微信实践" : "网页实践", item.practice.stage_title);
      meta.push(observedTime.format(new Date(item.observed_at)));
    }
    if (group === "questions" && !item.refs.length) meta.push("待核实");
  }
  article.append(heading);
  if (meta.length) article.append(element("p", "library-meta", meta.join(" · ")));
  if (item.text || item.answer) article.append(element("p", "library-excerpt", item.text || item.answer));
  if (item.practice?.review) article.append(element("p", "library-excerpt", "记录时待复核 · " + item.practice.review));
  if (imported) addReference(article, item, false);
  for (const ref of item.refs ?? []) addReference(article, ref);
  for (const point of item.comparisons ?? []) article.append(comparisonPanel(point, labels));
  return article;
}

function show({ groups, facets, page, more, comparisonLabels }) {
  form.elements.kind.querySelector('[value="external"]').hidden = !facets.sources.includes("external");
  options(form.elements.goal, facets.goals.map(goal => [goal.id, goal.title]));
  options(form.elements.source, facets.sources.map(value => [value, platforms[value] ?? value]));
  options(form.elements.tag, facets.tags.map(value => [value, value]));
  const sections = [];
  for (const [group, items] of Object.entries(groups)) {
    const section = element("section", "home-card wb-glass");
    const head = element("div", "home-card-head");
    head.append(element("h2", "", kinds[group]));
    section.append(head, ...items.map(item => row(group, item, comparisonLabels)));
    sections.push(section);
  }
  results.replaceChildren(...sections);
  message(status, sections.length ? "" : "没有找到资料，试试其他关键词或清空条件。");
  pages.hidden = page === 1 && !more;
  $("library-prev").disabled = page <= 1;
  $("library-next").disabled = !more;
  $("library-page").textContent = "第 " + page + " 页";
}

async function search(page = 1, filters = Object.fromEntries(new FormData(form))) {
  pending?.abort();
  const request = pending = new AbortController();
  lastSearch = { page, filters };
  message(status, "正在查询资料库…");
  results.setAttribute("aria-busy", "true");
  retry.hidden = true;
  pages.hidden = true;
  try {
    const data = await api("/api/library/search", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...filters, page }), signal: request.signal
    });
    if (request === pending) show(data);
  } catch (error) {
    if (request !== pending) return;
    results.replaceChildren();
    message(status, error instanceof TypeError ? "暂时无法查询，请检查连接后重试。" : error.message, true);
    retry.hidden = false;
  } finally {
    if (request === pending) results.removeAttribute("aria-busy");
  }
}

function turnPage(step) {
  search(lastSearch.page + step, lastSearch.filters);
  $("library").focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

form.addEventListener("submit", event => { event.preventDefault(); search(); });
form.addEventListener("change", event => {
  if (event.target.matches("select, input[type=date]")) search();
});
$("library-clear").addEventListener("click", () => {
  form.reset();
  $("library-query").focus();
  search();
});
retry.addEventListener("click", () => search(lastSearch.page, lastSearch.filters));
$("library-prev").addEventListener("click", () => turnPage(-1));
$("library-next").addEventListener("click", () => turnPage(1));
document.addEventListener("workbench:library", () => search());
if (!$("library").hidden) search();
