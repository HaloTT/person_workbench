import { api, element, localLink, message } from "./navigation.js";
import { noteReference } from "../../video-notes/note-reference.js";

const kindLabels = { self_report: "自述", explanation: "解释", application: "实际应用" };
const observationTime = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short" });

function quizAttempt(row) {
  const { start, end, quote } = row.evidence;
  const item = element("li", "goal-evidence-attempt");
  const date = new Date(row.answered_at).toLocaleDateString("zh-CN");
  item.append(element("p", "goal-evidence-count", `${row.correct ? "答对" : "待复习"} · 原片 ${start}–${end} 秒 · ${date}`),
    localLink(noteReference({ task_id: row.task_id, start, end }), row.note_title),
    element("blockquote", "", quote));
  return item;
}

export function clipLink(ref, title = "原片") {
  const url = noteReference(ref);
  const link = localLink(url, `${title} ${ref.start}–${ref.end} 秒`);
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

export function observation(row) {
  const item = element("li", "goal-evidence-attempt");
  const origin = row.practice ? [row.practice.channel === "wechat" ? "微信" : "网页", row.practice.stage_title] : [];
  item.append(element("p", "goal-evidence-count", [kindLabels[row.kind], ...origin, observationTime.format(new Date(row.observed_at))].join(" · ")),
    element("blockquote", "", row.text));
  if (row.practice?.review) item.append(element("p", "goal-evidence-count", "复核问题 · " + row.practice.review));
  for (const ref of row.refs) {
    item.append(clipLink(ref));
  }
  return item;
}

function topicList(records, renderRecord, summaryText) {
  const grouped = new Map();
  for (const row of records) {
    if (!grouped.has(row.topic)) grouped.set(row.topic, []);
    grouped.get(row.topic).push(row);
  }
  const list = element("ul", "goal-evidence-topics");
  for (const [topic, rows] of grouped) {
    const item = element("li", "");
    const detail = element("details", "goal-evidence-topic");
    const summary = element("summary", "");
    summary.append(element("strong", "", topic), element("span", "goal-evidence-count", summaryText(rows)));
    const history = element("ul", "goal-evidence-attempts");
    history.append(...rows.map(renderRecord));
    detail.append(summary, history);
    item.append(detail);
    list.append(item);
  }
  return list;
}

export function goalEvidencePanel(goalId, expanded) {
  const panel = element("details", "goal-evidence");
  panel.dataset.evidenceGoal = goalId;
  const status = element("p", "goal-evidence-status");
  status.setAttribute("role", "status");
  const retry = element("button", "text-btn", "重试读取");
  retry.type = "button";
  retry.hidden = true;
  const content = element("div", "");
  const form = element("form", "goal-evidence-search");
  const query = element("input", "");
  query.type = "search";
  query.maxLength = 300;
  query.placeholder = "知识点、阶段或原话";
  query.setAttribute("aria-label", "在此目标中检索掌握证据");
  const search = element("button", "btn secondary", "检索证据");
  search.type = "submit";
  form.append(query, search);
  panel.append(element("summary", "", "掌握证据"), form, status, retry, content);
  let sequence = 0;
  async function load() {
    if (!panel.isConnected || !panel.open) return;
    const request = ++sequence;
    const keywords = query.value.trim();
    retry.hidden = true;
    message(status, "正在读取掌握证据…");
    try {
      const path = "/api/goals/" + encodeURIComponent(goalId) + "/evidence";
      const { evidence, observations = [] } = await api(path + (keywords ? "?q=" + encodeURIComponent(keywords) : ""));
      if (request !== sequence) return;
      if (!Array.isArray(evidence) || !Array.isArray(observations)) throw new Error("无法读取工作台返回的掌握证据。");
      content.replaceChildren();
      if (observations.length) content.append(element("h4", "", "个人观察"),
        topicList(observations, observation, rows => `${rows.length} 条记录`));
      if (evidence.length) content.append(element("h4", "", "首次自测"),
        topicList(evidence, quizAttempt, rows => {
          const correct = rows.filter(row => row.correct).length;
          return `答对 ${correct} 次 · 待复习 ${rows.length - correct} 次`;
        }));
      let notice = "";
      if (!evidence.length && !observations.length) notice = keywords ? "没有匹配的证据，清空检索词可查看全部。" : "还没有个人观察或首次自测记录。";
      else if (evidence.length === 100 || observations.length === 100) notice = "每类最多显示最近 100 条记录。";
      message(status, notice);
    } catch (error) {
      if (request !== sequence) return;
      message(status, error.message, true);
      retry.hidden = false;
    }
  }
  form.addEventListener("submit", event => { event.preventDefault(); load(); });
  query.addEventListener("input", () => { if (!query.value) load(); });
  panel.addEventListener("toggle", load);
  panel.addEventListener("practice-saved", load);
  retry.addEventListener("click", load);
  panel.open = expanded;
  return panel;
}
