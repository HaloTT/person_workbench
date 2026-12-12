import { $, api, element, message, openWorkspaceRoute } from "./navigation.js";
import {
  button, card, chooser, citations, date, empty, field, fold, form, group, hint, input, line, link, node,
  pageLink, pages, pathFor, row, submit, tag, title, toggle
} from "./wiki-ui.js";
import { editor, historyEntries, reviewView, sourceView, toolsView } from "./wiki-tools.js";

const nav = $("wiki-nav");
const content = $("wiki-content");
const status = $("wiki-status");
const refresh = $("wiki-refresh");
const sections = [
  ["", "概览"], ["topics", "主题"], ["ask", "问答"], ["map", "知识图谱"],
  ["sources", "来源资料"], ["review", "待确认"], ["history", "更新历史"], ["knowledge", "知识整理"], ["tools", "维护"]
];
const href = key => key ? "/#wiki/" + key : "/#wiki";
let data;
let busy = false;
let activeRoute;
let sourceSequence = 0;
let timer;
let conversation = [];
let preview;

function route() {
  const [, section = "", target = "", start, end] = location.hash.split("/");
  let name;
  try { name = decodeURIComponent(target); } catch { name = ""; }
  return { section, name, start: Number(start), end: Number(end) };
}

function menu(section) {
  const active = section === "page" ? "topics" : section === "source" ? "sources" : section;
  nav.replaceChildren(...sections.map(([key, label]) => {
    const tab = link(label, key === "knowledge" ? "/#knowledge" : href(key), "wk-tab");
    if (key === active) tab.setAttribute("aria-current", "page");
    if (key === "review" && data?.reviews.length) tab.append(element("span", "wk-counter", data.reviews.length));
    return tab;
  }));
}

function summaryPage(page) {
  const entry = link("", pathFor(page.name), "wk-topic");
  const summary = page.summary || page.points[0]?.text || page.questions[0]?.question;
  const qa = page.kind === "qa";
  entry.append(row(group(element("strong", "", (page.starred ? "★ " : "") + page.name),
    tag(page.type || (qa ? "问答" : "主题"))), hint(qa ? page.questions.length + " 组问答" : page.points.length + " 个知识点")),
  element("p", "wk-summary", summary), element("span", "wk-arrow", "›"));
  return entry;
}

function askForm(follow = false) {
  const query = input("向知识库提问", "", { type: "search", maxLength: 300, required: true,
    placeholder: follow ? "继续追问，或输入新问题…" : "输入问题或关键词…" });
  const save = toggle("保存有依据的问答", false);
  const previous = follow ? toggle("结合上一问", true) : null;
  const online = input("公开搜索关键词", "", { maxLength: 150, placeholder: "只填写可公开的搜索词" });
  const panel = form(() => {
    const fields = { query: query.value.trim() };
    if (save.querySelector("input").checked) fields.save = true;
    if (previous?.querySelector("input").checked) fields.previousQuery = conversation.at(-1)?.query;
    if (online.closest("details").open && online.value.trim()) fields.publicQuery = online.value.trim();
    run("ask", fields, "", href("ask"));
  }, node("div", "wk-search", query, submit(follow ? "发送" : "提问")),
  group(previous, save, fold("联网补充", field("公开搜索关键词（选填）", online),
    hint("填写后将用指定关键词查询公开网页，请勿输入私人信息。"))));
  return panel;
}

function overviewStats(topics) {
  const days = new Map();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });
  for (const item of data.history) {
    const time = new Date(item.created_at);
    if (Number.isNaN(time.valueOf())) continue;
    const key = day.format(time);
    const row = days.get(key) || { updates: 0, created: 0 };
    row.updates++;
    row.created += item.created ?? 0;
    days.set(key, row);
  }
  const documents = data.sources.filter(source => source.id.startsWith("ext-")).length;
  const linked = new Set(data.insights.goals.flatMap(goal => goal.pages));
  const covered = topics.filter(page => linked.has(page.name)).length;
  const peak = Math.max(1, ...[...days.values()].map(item => item.updates));
  const chart = node("ul", "dashboard-bars", [...days].slice(0, 7).map(([label, item]) => {
    const meter = Object.assign(element("meter"), { max: peak, value: item.updates });
    meter.setAttribute("aria-label", label + " 的更新次数");
    return node("li", "dashboard-bar", element("span", "", label), meter,
      element("strong", "", item.updates + " 次 · 新增 " + item.created + " 页"));
  }));
  return fold("知识增长与覆盖情况", row(hint("视频笔记 " + (data.sources.length - documents) + " 份 · 导入资料 " + documents + " 份"),
    hint("已关联目标的主题 " + covered + " / " + topics.length + " 个")),
    days.size ? chart : null,
    hint("按北京时间统计最近 100 条更新中的 7 个活跃日。创建、拆分、重命名等生成的新文件计入新增页数。"));
}

function overview() {
  const topics = data.pages.filter(page => page.kind !== "qa");
  const count = data.pages.reduce((total, page) => total + page.points.length, 0);
  const ready = data.jobs.filter(job => job.status === "done").length;
  const pending = data.jobs.filter(job => job.status === "failed").length;
  const metrics = node("div", "wk-metrics", [
    ["topics", "主题", topics.length], ["map", "知识点", count], ["sources", "已整理来源", ready], ["review", "待确认更新", data.reviews.length]
  ].map(([key, label, value]) => {
    const anchor = link("", href(key), "wk-metric");
    anchor.append(element("span", "", label), element("strong", "", value));
    return anchor;
  }));
  const recent = new Set(data.history.flatMap(item => item.pages || [item.name]));
  const byName = new Map(topics.map(page => [page.name, page]));
  const display = [...new Set([...topics.filter(page => page.starred), ...Array.from(recent, name => byName.get(name)).filter(Boolean), ...topics])].slice(0, 6);
  const news = data.reviews.slice(0, 3).map(item => {
    const review = link("", href("review"), "wk-todo");
    review.append(element("strong", "", item.name), element("p", "wk-summary", item.reason));
    return review;
  });
  if (pending) news.push(link(pending + " 条资料整理失败，查看原因", href("sources")));
  const suggestions = data.insights.reviews.slice(0, 3).map(item =>
    line(item.page ? link(item.topic, pathFor(item.page)) : element("strong", "", item.topic),
      hint(item.goalTitle + " · " + item.reason)));
  return [
    card(askForm(), metrics, overviewStats(topics)),
    node("div", "wk-columns",
      card(row(title("收藏与近期主题"), link("全部主题 →", href("topics"))),
        display.length ? display.map(summaryPage) : node("div", "wk-empty", hint("还没有知识主题。可以从已归档的视频笔记开始。"),
          link("选择资料", href("sources"), "btn secondary"))),
      node("div", "wk-stack",
        card(row(title("待处理"), link("审阅更新 →", href("review"))), news.length ? news : empty("暂无待确认的更新。")),
        card(row(title("建议复习"), link("查看目标 →", href("map"))), suggestions.length ? suggestions : empty("暂无复习建议。")),
        card(row(title("最近更新"), link("更新历史 →", href("history"))),
          data.history.length ? data.history.slice(0, 4).map(item =>
            line(row(element("strong", "", item.name), hint(date(item.created_at))))) : empty("还没有更新记录。"))))
  ];
}

function topicsView() {
  const search = input("搜索主题", "", { type: "search", placeholder: "搜索主题、别名和正文" });
  const filter = chooser("筛选主题", [["", "全部页面"], ["starred", "仅收藏"], ["topic", "主题页"], ["qa", "问答页"]]);
  const result = node("div", "wk-list");
  function update() {
    const words = search.value.trim().toLowerCase().split(/\s+/);
    const selected = data.pages.filter(page => {
      if (filter.value === "starred" ? !page.starred : (filter.value && filter.value !== page.kind)) return false;
      const body = [page.name, page.summary, ...(page.aliases || []), ...page.points.map(p => p.text),
        ...page.questions.flatMap(q => [q.question, q.answer])].join("\n").toLowerCase();
      return words.every(term => body.includes(term));
    }).sort((a, b) => Number(Boolean(b.starred)) - Number(Boolean(a.starred)));
    result.replaceChildren(...(selected.length ? selected.map(summaryPage) : [empty("没有符合条件的主题。")]));
  }
  search.addEventListener("input", update);
  filter.addEventListener("change", update);
  update();
  return [card(row(title("全部页面"), group(search, filter)), result)];
}

function qaLine(entry) {
  return line(element("strong", "", entry.question), element("p", "wk-copy", entry.answer),
    citations(entry.refs, data.sources));
}

function detailView(name) {
  const page = data.pages.find(p => p.name === name);
  if (!page) return [empty("没有找到该主题。"), link("返回主题列表", href("topics"))];
  const related = new Set([...page.related, ...data.pages.filter(p => p.related.includes(name)).map(p => p.name)]);
  related.delete(name);
  const goals = data.insights.goals.filter(goal => goal.pages.includes(name));
  const star = button(page.starred ? "★ 已收藏" : "☆ 收藏", () => run("star", { name }, page.starred ? "已取消收藏。" : "已收藏。"), "btn secondary");
  star.setAttribute("aria-pressed", String(Boolean(page.starred)));
  return [row(link("‹ 全部主题", href("topics")), link("在图谱中查看 →", pathFor(name, "map"))),
    node("div", "wk-columns",
      node("div", "wk-stack", card(row(group(title(name), tag(page.type || "主题")), star),
        page.aliases?.length ? hint("又称 " + page.aliases.join("、")) : null,
        page.summary ? element("p", "wk-copy", page.summary) : null,
        page.points.map((point, i) => line(node("div", "wk-point", element("span", "wk-number", i + 1),
          element("p", "wk-copy", point.text)), citations(point.refs, data.sources)))),
      page.questions.length ? card(title("相关问答"), page.questions.map(qaLine)) : null,
      editor(page, data, run)),
      node("div", "wk-stack",
        card(title("相关页面"), related.size ? pages([...related]) : empty("还没有关联的页面。")),
        card(title("关联目标"), goals.length ? goals.map(g => link(g.title, href("map"))) : empty("还没有关联的目标。"))))];
}

function publicSources(answer) {
  const body = element("p", "wk-copy");
  for (const part of answer.split(/(https?:\/\/[^\s<>]+)/iu)) {
    if (!/^https?:\/\//iu.test(part) || !URL.canParse(part)) {
      body.append(part);
      continue;
    }
    const source = link(part, part, "wk-public-link");
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    body.append(source);
  }
  return node("div", "wk-preview", title("公开网页补充"), body);
}

function answerView({ query, result, saved }) {
  const matches = result.matches;
  const records = [
    ...(matches?.points || []).map(point => line(pageLink(point.page), element("p", "", point.text), citations(point.refs, data.sources))),
    ...(matches?.clips || []).map(clip => line(element("p", "", clip.text), citations([clip], data.sources))),
    ...(matches?.questions || []).map(qaLine),
    ...(matches?.feedback || []).map(entry => line(element("strong", "", entry.topic), hint(entry.correct ? "首次自测答对" : "首次自测答错"),
      element("p", "", entry.evidence.quote), citations([{ task_id: entry.task_id, ...entry.evidence }], data.sources))),
    ...(matches?.observations || []).map(entry => line(
      element("strong", "", entry.topic + (entry.practice ? " · 实践记录" : " · 个人观察")),
      hint([date(entry.observed_at), entry.practice && (entry.practice.channel === "wechat" ? "微信" : "网页"),
        entry.practice?.stage_title].filter(Boolean).join(" · ")),
      element("p", "wk-copy", entry.text),
      entry.practice?.review ? hint("待复核 · " + entry.practice.review) : null,
      entry.refs?.length ? citations(entry.refs, data.sources) : null))
  ];
  return card(row(title(query), tag(({ synthesis: "综合回答", excerpt: "原文摘录", insufficient: "依据不足" })[result.mode] || "知识库回答")),
    element("p", "wk-copy", result.answer), result.refs?.length ? citations(result.refs, data.sources, true) : null,
    result.related?.length ? pages(result.related) : null,
    result.publicAnswer ? publicSources(result.publicAnswer) : null,
    result.warning ? hint(result.warning) : null,
    result.saved ? link("已保存 · 查看问答", pathFor(result.saved)) : saved ? hint("没有足够依据，未保存问答。") : null,
    records.length ? fold("查看匹配的知识、片段和历史记录", records) : null);
}

function savedQuestion(page, entry, index) {
  const detail = fold(entry.question, element("p", "wk-copy", entry.answer), citations(entry.refs, data.sources),
    link(page.kind === "qa" ? "查看问答页" : "查看「" + page.name + "」", pathFor(page.name)));
  if (page.kind !== "qa" || !entry.refs.length) return detail;
  detail.addEventListener("toggle", () => {
    const topics = data.pages.filter(item => item.kind === "topic");
    if (!topics.length) return;
    const fallback = topics.find(item => page.related.includes(item.name));
    const target = chooser("归入的主题", [["", "选择主题"], ...topics.map(p => [p.name, p.name])], fallback?.name);
    target.required = true;
    detail.append(form(() => run("file-answer", { name: page.name, index, to: target.value }, "已归入主题。", pathFor(target.value)),
      group(target, submit("归入主题", "btn secondary"))));
  }, { once: true });
  return detail;
}

function askView() {
  const previous = data.pages.flatMap(page => page.questions.map((entry, index) => savedQuestion(page, entry, index)));
  return [card(row(title("与知识库对话"), conversation.length ? button("开始新对话", () => { conversation = []; render(); }) : null),
    askForm(conversation.length > 0)),
    ...conversation.slice().reverse().map(answerView),
    card(title("已保存的问答"), previous.length ? previous : empty("尚未保存问答。"))];
}

function topicGraph(name) {
  const select = chooser("图谱中心", data.pages.map(page => [page.name, page.name]), name);
  select.addEventListener("change", () => openWorkspaceRoute(pathFor(select.value, "map")));
  const center = select.value;
  const adjacent = new Map();
  for (const { from, to, kind } of data.insights.edges) {
    if (from === to || (from !== center && to !== center)) continue;
    const direction = ["前置", "替代", "包含"].includes(kind) ? (from === center ? "→ " : "← ") : "";
    adjacent.set(from === center ? to : from, direction + kind);
  }
  const graph = node("div", "wk-graph");
  function branch(text, kind, index) {
    const anchor = link("", pathFor(text), "wk-node wk-node-" + index);
    anchor.title = text;
    anchor.append(element("strong", "", text), element("small", "", kind));
    graph.append(anchor);
  }
  branch(center, "当前主题", 0);
  [...adjacent].slice(0, 6).forEach(([other, kind], i) => {
    const slot = [1, 4, 2, 5, 3, 6][i];
    graph.append(element("div", "wk-edge wk-edge-" + slot));
    branch(other, kind, slot);
  });
  return card(row(title("主题关系"), select),
    adjacent.size ? graph : empty("该主题暂时没有关联页面。"),
    adjacent.size ? fold("查看全部 " + adjacent.size + " 条关联", [...adjacent].map(([other, kind]) =>
      row(pageLink(other), link(kind + " · 设为中心", pathFor(other, "map"))))) : pageLink(center));
}

function mapView(name) {
  return [data.pages.length ? topicGraph(name) : card(title("主题关系"), empty("整理资料后，可以在这里查看主题之间的联系。")),
    row(title("目标与掌握证据"), link("管理目标 →", "/#goals")),
    ...data.insights.goals.map(goal => card(row(title(goal.title), tag(goal.active ? "关注中" : "已暂停")),
      goal.suggestion ? element("p", "wk-copy", goal.suggestion) : null,
      pages(goal.pages), goal.topics.map(topic => line(
        row(topic.page ? link(topic.name, pathFor(topic.page)) : element("strong", "", topic.name), tag(topic.label)),
        hint([topic.reason, date(topic.at)].filter(Boolean).join(" · ")),
        topic.refs?.length ? citations(topic.refs, data.sources) : null)))),
    data.insights.goals.length ? null : empty("还没有目标。可前往「我的目标」添加。")];
}

async function showDocument(target, { name, start, end }) {
  const sequence = ++sourceSequence;
  try {
    const document = await api("/api/wiki/source?id=" + encodeURIComponent(name));
    if (sequence !== sourceSequence || !target.isConnected) return;
    const text = element("p", "wk-copy");
    const mark = element("mark", "");
    if (start >= 0 && end > start && end <= document.text.length) {
      mark.textContent = document.text.slice(start, end);
      text.append(document.text.slice(0, start), mark, document.text.slice(end));
    } else text.textContent = document.text;
    const head = row(title(document.title), link("资料列表", href("sources")));
    if (document.url && /^https?:\/\//i.test(document.url)) {
      const origin = link("打开原文 ↗", document.url);
      origin.target = "_blank";
      origin.rel = "noopener noreferrer";
      head.append(origin);
    }
    target.replaceChildren(head, text);
    if (mark.isConnected) mark.scrollIntoView({ block: "center" });
  } catch (error) {
    target.replaceChildren(hint(error.message), button("重试", () => showDocument(target, { name, start, end })));
  }
}

function render() {
  if (!activeRoute || !data) return;
  const current = route();
  menu(current.section);
  const views = {
    topics: topicsView, page: () => detailView(current.name), ask: askView,
    sources: () => sourceView(data, run), review: () => reviewView(data, run),
    tools: () => toolsView(data, run, preview), map: () => mapView(current.name),
    history: () => [card(title("更新历史"), data.history.length ? historyEntries(data, run) : empty("还没有更新记录。"))],
    source: () => {
      const target = card(hint("正在读取原文…"));
      showDocument(target, current);
      return [target];
    }
  };
  const view = Object.hasOwn(views, current.section) ? views[current.section] : overview;
  content.replaceChildren(...view().filter(Boolean));
}

function schedule() {
  clearTimeout(timer);
  if (!activeRoute || document.hidden || !["sources", ""].includes(route().section) ||
      !data?.jobs.some(job => ["queued", "running"].includes(job.status))) return;
  timer = setTimeout(() => {
    if (content.contains(document.activeElement) || content.querySelector("details[open], input:checked") ||
        [...content.querySelectorAll("input:not([type=checkbox]), select")].some(field => field.selectedIndex > 0 || field.value && field.type !== "select-one")) {
      schedule();
      return;
    }
    run();
  }, 5000);
}

async function run(action, fields, success = "", destination) {
  if (busy) return;
  busy = true;
  const from = activeRoute;
  clearTimeout(timer);
  refresh.disabled = true;
  content.inert = true;
  message(status, action === "ask" ? "正在比对资料…" : action ? "正在处理…" : data ? "" : "正在读取知识库…");
  try {
    const snapshot = await api("/api/wiki", action ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...fields })
    } : {});
    if (!Array.isArray(snapshot?.pages)) throw new Error("未能读取知识库，请刷新后重试。");
    data = snapshot;
    if (action === "ask") conversation.push({ query: fields.query, result: snapshot.result, saved: fields.save });
    preview = action === "preview" || (action === "sync" && fields.mode === "preview")
      ? { result: snapshot.result, id: fields.id, sync: action === "sync" } : null;
    if (activeRoute && destination && from === activeRoute && destination !== "/" + activeRoute) openWorkspaceRoute(destination);
    render();
    message(status, action === "batch" && snapshot.result?.queued === 0 ? "没有需要补录的新资料。" : success);
  } catch (error) {
    if ([401, 403].includes(error.status)) {
      data = undefined;
      preview = undefined;
      conversation = [];
    }
    if (data && from !== activeRoute) render();
    message(status, error.message, true);
    if (!data) content.replaceChildren(button("重新读取", () => run(), "btn secondary"));
    if (activeRoute) status.scrollIntoView({ block: "nearest" });
  } finally {
    refresh.disabled = false;
    content.inert = false;
    busy = false;
    schedule();
  }
}

function navigate() {
  const next = $("wiki").hidden ? undefined : location.hash;
  if (next === activeRoute) return;
  const entered = !activeRoute;
  activeRoute = next;
  clearTimeout(timer);
  if (!next) return;
  menu(route().section);
  if (busy) return;
  message(status, "");
  if (entered || !data) run();
  else { render(); schedule(); }
}

refresh.addEventListener("click", () => run());
document.addEventListener("workbench:wiki", navigate);
document.addEventListener("visibilitychange", schedule);
navigate();
