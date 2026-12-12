import { readFileSync } from "node:fs";
import { addAppearance } from "../../src/appearance.mjs";
import { beijing, wikiReason } from "./selection.mjs";
import { publicLink } from "./feed.mjs";

const css = readFileSync(new URL("./brief.css", import.meta.url), "utf8");
const escape = value => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const timestamp = value => Number.isFinite(value) ? beijing.format(value) : "";
const button = (action, label = action, primary = false) =>
  `<button name="action" value="${action}"${primary ? ' class="primary"' : ""}>${label}</button>`;
const form = ({ formAction }, content, className = "row") => formAction ?
  `<form class="${className}" method="post" action="${escape(formAction.path)}">
    ${hidden("_workbench_form", formAction.token)}${content}</form>` : "";

function layout({ workspacePath, result = {} }, id, title, content) {
  const nav = workspacePath ? [["history", "出刊历史"], ["subscription", "订阅与试跑"], ["saved", "目标收藏"]] : [];
  return addAppearance(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title} · 主题晨报</title></head><body><main>
<header class="row"><h1>${title}</h1><nav class="row">${nav.filter(([page]) => id !== page)
    .map(([page, label]) => `<a target="_top" href="${escape(workspacePath)}/${page}">${label}</a>`).join("")}</nav></header>
${result.error ? `<p class="notice" role="alert">${escape(result.error)}</p>` : ""}
${result.message ? `<p class="notice" role="status">${escape(result.message)}</p>` : ""}
${content}</main></body></html>`, { interactive: false, css });
}

export function renderAccessNotice() {
  return layout({}, null, "查看晨报", `<section class="wb-glass"><h2>请从本人工作台打开</h2>
    <p>此只读页面不显示个人晨报。请打开工作台，按提示登录后从菜单选择「主题晨报」。</p>
    <nav class="row"><a target="_top" href="/">打开工作台</a></nav></section>`);
}

function preferenceList(preferences, context, day) {
  if (!preferences.length) return "<p>尚未设置额外偏好。</p>";
  return `<ul>${preferences.map(({ action, term }) => `<li class="row"><span>${escape(action)} · ${escape(term)}</span>
    ${context ? form(context, hidden("day", day) + hidden("keyword", term) + button("恢复")) : ""}</li>`).join("")}</ul>`;
}

function feedbackPanel(context, preferences, day) {
  return `<section id="preferences" class="wb-glass"><h2>下期偏好</h2>
    <p>多看会优先选取命中主题的内容。屏蔽会排除标题或摘要含该词的条目。</p>
    ${form(context, `${hidden("day", day)}<label>关键词<input name="keyword" required maxlength="40"></label>
      <div class="row">${button("多看")}${button("屏蔽")}</div>`, "stack")}
    ${preferenceList(preferences, context, day)}</section>`;
}

function sourceSummary(report) {
  if (!report?.sources) return "";
  const failed = report.sources.filter(source => source.reason);
  const label = failed.length ? failed.map(source => source.name + " · " + source.reason).join("、") :
    report.failures?.length ? "来源已恢复，查看当日异常" : `全部 ${report.sources.length} 个来源可用`;
  return `<a href="#sources">${escape(label)}</a>`;
}

function sourcesPanel(report) {
  return `<section id="sources" class="wb-glass"><h2>来源检查</h2>
    <ul>${report.sources.map(({ name, count, invalid, reason }) =>
      `<li>${escape(name)}<br><strong>${reason ? escape(reason) : `读取 ${count} 条`}</strong>
      ${invalid ? ` · 另有 ${invalid} 条缺少有效标题、链接或时间` : ""}</li>`).join("")}</ul>
    ${report.failures?.length ? `<h3>当日异常</h3><ul>${report.failures.map(({ name, reason, attempts, last_at }) =>
      `<li>${escape(name)} · ${escape(reason)} ${attempts} 次<br>最近一次 ${timestamp(last_at)}</li>`).join("")}</ul>` : ""}
    </section>`;
}

function articleInfo(item) {
  const url = publicLink(item.url);
  const why = item.reason || `命中「${item.matches.join("、")}」` +
    (item.boosts.length ? ` · 多看「${item.boosts.map(pref => pref.term).join("、")}」` : "");
  return `<h3>${url ? `<a href="${escape(url)}" rel="noreferrer" target="_top">${escape(item.title)} ↗</a>` :
    escape(item.title)}</h3><p>${escape(item.source)} · ${timestamp(item.time)}</p><strong>${escape(why)}</strong>
    ${wikiReason(item.wikiScore) ? `<p>Wiki +${item.wikiScore} · ${wikiReason(item.wikiScore)}</p>` : ""}`;
}

function articleActions(context, item, goals, day, page) {
  const active = goals?.filter(goal => goal.active && !item.goals.includes(goal.id)) ?? [];
  const saved = item.goals.map(id => goals?.find(goal => goal.id === id)?.title ?? "原目标");
  const rating = item.rating ? `<span>已标记${escape(item.rating)}</span>${button("清除标记")}` :
    button("无关", "标记无关") + (item.reason && item.reason !== "同一期重复" ? button("漏选", "标记漏选") : "");
  const select = active.length ? `<select name="goal" aria-label="收藏目标"><option value="">选择目标</option>
    ${active.map(goal => `<option value="${escape(goal.id)}">${escape(goal.title)}</option>`).join("")}</select>
    ${button("收藏", "收藏到目标")}` : "";
  return (saved.length ? `<p>已收藏至 ${escape(saved.join("、"))}</p>` : "") +
    form(context, hidden("day", day) + hidden("key", item.key) + hidden("page", page) + select + rating);
}

function articles(context, report, goals) {
  const { selected, omitted, day, status } = report;
  const pageSize = 12;
  const total = Math.ceil(omitted.length / pageSize);
  const page = Math.max(1, Math.min(total, Math.floor(Number(context.searchParams.get("page"))) || 1));
  const canMark = day && status !== "failed";
  const list = items => `<ol>${items.map(item => `<li>${articleInfo(item)}
    ${canMark ? articleActions(context, item, goals, day, page) : ""}</li>`).join("")}</ol>`;
  const link = (number, label) => {
    const params = new URLSearchParams(context.searchParams);
    params.set("page", number);
    return `<a href="?${escape(params)}#omitted">${label}</a>`;
  };
  return `<section class="wb-glass"><h2>入选 ${selected.length} 条</h2>
    <p>${escape(report.keywords.join("、"))} · 近七天 · 最多 ${report.limit} 条</p>
    ${report.wikiStatus === "unavailable" ? "<p>Wiki 评分暂不可用，本次按偏好、关键词和时间排序。</p>" : ""}
    ${canMark && !goals?.some(goal => goal.active) ? `<p>${goals ? "请先在「我的目标」中启用目标，再收藏条目。" : "暂时无法读取工作台目标，仍可标记条目。"}</p>` : ""}
    ${list(selected)}</section>
    ${omitted.length ? `<section id="omitted" class="wb-glass"><h2>未入选 ${omitted.length} 条</h2>
      ${list(omitted.slice((page - 1) * pageSize, page * pageSize))}
      ${total > 1 ? `<nav class="row">${page > 1 ? link(page - 1, "上一页") : ""}${page} / ${total}
        ${page < total ? link(page + 1, "下一页") : ""}</nav>` : ""}</section>` : ""}`;
}

const holdReasons = {
  legacy: "旧刊未记录原微信绑定，无法核对收件人。",
  changed: "当前微信绑定与出刊时不同，恢复原绑定后可继续补发。",
  unavailable: "暂时无法核对当前微信绑定，请检查微信收件器。",
};

function delivery(edition, notification) {
  if (edition.status === "failed") return "<strong>来源读取失败 · 未成刊</strong><p>没有可用条目。收件器在当日每隔 15 分钟重试。</p>";
  if (edition.status === "empty") return "<strong>空刊 · 未发通知</strong><p>没有符合条件的新条目。</p>";
  if (edition.bindingIssue) {
    if (edition.status === "queued") return "<strong>已入队 · 发送确认未知</strong><p>无法在当前绑定下核对原通知。</p>";
    const label = edition.bindingIssue === "unavailable" ? "补发状态待核对" : "暂停补发";
    return `<strong>${label}</strong><p>${holdReasons[edition.bindingIssue]}</p>`;
  }
  const states = { queued: "已入队 · 等待发送确认", sent: "微信已确认发送", paused: "已入队 · 发送暂停", expired: "已入队 · 已过期" };
  const status = states[notification?.status] ??
    (edition.status === "queued" ? "已入队 · 发送确认未知" : "未入队 · 等待重试");
  const times = [notification?.queuedAt && "入队 " + timestamp(notification.queuedAt),
    notification?.status === "sent" && notification.sentAt && "发送确认 " + timestamp(notification.sentAt)].filter(Boolean);
  return `<strong>${escape(status)}</strong>
    <p>${times.length ? times.join(" · ") + "<br>" : ""}在工作台「通知记录」查找 <code>${escape(edition.id)}</code></p>`;
}

export function renderHistory(context, { days, edition, held, preferences, goals, notification }) {
  const day = edition?.day;
  const otherHolds = held.filter(item => item.day !== day);
  const holdTitle = otherHolds.some(item => item.issue === "unavailable") ? "补发状态待核对" : "暂停补发";
  const paused = otherHolds.length ? `<section class="wb-glass"><h2>${holdTitle} · ${otherHolds.length} 期</h2>
    <ul>${otherHolds.map(item => `<li><a href="?day=${encodeURIComponent(item.day)}">${escape(item.day)}</a> · ${holdReasons[item.issue]}</li>`).join("")}</ul></section>` : "";
  const chooser = days.length ? `<form class="row" method="get"><label>刊期<select name="day">
    ${days.map(date => `<option${date === day ? " selected" : ""}>${escape(date)}</option>`).join("")}</select></label>
    <button>查看本期</button></form>` : "";
  const lead = edition ? `<section class="wb-glass"><div class="row spread"><div>
    <h2>${escape(edition.topic ?? "历史晨报")}</h2><p>${escape(day)}${edition.checked ? " · " + timestamp(edition.checked).slice(-5) + " 北京时间" : ""}</p>
    </div>${chooser}</div>${delivery(edition, notification)}
    <nav class="row shortcuts">${sourceSummary(edition)}<a href="#preferences">调整下期偏好</a></nav>
    ${edition.body ? `<details><summary>查看当期原稿</summary><pre>${escape(edition.body)}</pre></details>` : ""}
    ${!edition.sources ? "<p>旧刊未记录筛选明细。</p>" : ""}</section>` :
    `<section class="wb-glass"><h2>${days.length ? "未找到该刊期" : "还没有出刊记录"}</h2>${chooser}
      <p>在「订阅与试跑」配置来源。收件器运行后按北京时间筛选，空刊和读取失败也会记录在这里。</p></section>`;
  return layout(context, "history", "出刊历史", `<div class="columns"><div class="stack">${lead}
    ${edition?.sources ? articles(context, edition, goals) : ""}</div><aside class="stack">
    ${paused}${edition?.sources ? sourcesPanel(edition) : ""}${feedbackPanel(context, preferences, day)}</aside></div>`);
}

function sourceFields(sources) {
  function row(index) {
    const source = sources[index];
    return `<div class="source">
      <label>名称 ${index + 1}<input name="sourceName" maxlength="40" value="${escape(source?.name)}"></label>
      <label>订阅地址 ${index + 1}<input type="url" name="sourceUrl" maxlength="600" placeholder="https://…" value="${escape(source?.url)}"></label>
      </div>`;
  }
  const count = Math.max(sources.length, 1);
  return Array.from({ length: count }, (_, index) => row(index)).join("") +
    (count < 8 ? `<details><summary>添加来源</summary>${Array.from({ length: 8 - count }, (_, index) => row(index + count)).join("")}</details>` : "");
}

export function renderSettings(context, settings, preferences, useWiki) {
  const { result } = context;
  const config = result.draft ?? settings.config ?? { topic: "", keywords: [], sources: [], time: "08:00", limit: 3 };
  const preview = result.preview;
  const fields = `${hidden("revision", result.revision ?? settings.revision)}
    <label>关注主题<input required maxlength="60" name="topic" value="${escape(config.topic)}"></label>
    <label>关键词（用顿号或换行分隔，最多 20 个）<textarea required rows="2" name="keywords">${escape(config.keywords.join("、"))}</textarea></label>
    <div class="row"><label>北京时间<input required name="time" type="time" value="${escape(config.time)}"></label>
    <label>每期条数<input required type="number" min="1" max="5" name="limit" value="${escape(config.limit)}"></label></div>
    <div><h3>RSS / Atom 来源</h3><p>最多 8 个公开 HTTPS 地址。清空名称和地址即可移除。</p>
    ${sourceFields(config.sources.slice(0, 8))}</div><div class="row">${button("preview", "试跑筛选")}${button("save", "保存订阅", true)}</div>`;
  return layout(context, "subscription", "订阅与试跑", `<div class="columns"><div class="stack">
    ${preview ? `<section class="wb-glass"><h2>试跑结果 · ${escape(preview.topic)}</h2>
      <p>${timestamp(result.now)} 北京时间 · 草稿未保存。本次不出刊、不入队。</p>
      <nav class="row shortcuts">${sourceSummary(preview)}<a href="#edit">回到草稿</a></nav></section>${articles(context, preview)}` : ""}
    <section id="edit" class="wb-glass"><h2>${result.draft ? "订阅草稿" : "每日订阅"}</h2>
    ${form(context, fields, "stack")}</section></div>
    <aside class="stack">${preview ? sourcesPanel(preview) : ""}<section class="wb-glass">
    <h2>筛选规则</h2><p>选取近七天内标题或摘要命中任一关键词的新文章。依次按多看偏好、${useWiki ? "Wiki 评分、" : ""}命中词数量和时间排序。空刊不发送。</p>
    ${useWiki ? "<p>已启用本机 Wiki 辅助筛选。待复核知识加 2 分，适合补充的知识加 1 分。</p>" : ""}
    <h3>当前偏好</h3>${preferenceList(preferences)}<p>在「出刊历史」调整。</p></section></aside></div>`);
}

export function renderBookmarks(context, { filter, bookmarks, goals }) {
  return layout(context, "saved", "目标收藏", `<section class="wb-glass"><form method="get" class="row">
    <label>工作台目标<select name="goal"><option value="">全部目标</option>
    ${(goals ?? []).map(goal => `<option value="${escape(goal.id)}"${goal.id === filter ? " selected" : ""}>${escape(goal.title)}${goal.active ? "" : "（暂停）"}</option>`).join("")}
    </select></label><button>筛选收藏</button></form><p>共 ${bookmarks.length} 条 · 在「出刊历史」选择目标收藏原文。</p>
    <ul>${bookmarks.map(({ day, goal, item }) => `<li><p>${escape(goals?.find(entry => entry.id === goal)?.title ?? "原目标")} · ${escape(day)} 期</p>
      ${articleInfo(item)}${form(context, hidden("day", day) + hidden("key", item.key) + hidden("goal", goal) +
        hidden("filter", filter) + button("取消收藏"))}</li>`).join("")}</ul></section>`);
}
