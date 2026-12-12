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

function observation(row) {
  const item = element("li", "goal-evidence-attempt");
  item.append(element("p", "goal-evidence-count", `${kindLabels[row.kind]} · ${observationTime.format(new Date(row.observed_at))}`),
    element("blockquote", "", row.text));
  for (const ref of row.refs) {
    item.append(localLink(noteReference(ref), `原片 ${ref.start}–${ref.end} 秒`));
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
  panel.append(element("summary", "", "掌握证据"), status, retry, content);
  let pending = false;
  async function load() {
    if (!panel.isConnected || !panel.open || pending) return;
    pending = true;
    retry.hidden = true;
    message(status, "正在读取掌握证据…");
    try {
      const { evidence, observations = [] } = await api("/api/goals/" + encodeURIComponent(goalId) + "/evidence");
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
      if (!evidence.length && !observations.length) notice = "还没有个人观察或首次自测记录。";
      else if (evidence.length === 100 || observations.length === 100) notice = "每类最多显示最近 100 条记录。";
      message(status, notice);
    } catch (error) {
      message(status, error.message, true);
      retry.hidden = false;
    } finally {
      pending = false;
    }
  }
  panel.addEventListener("toggle", load);
  retry.addEventListener("click", load);
  panel.open = expanded;
  return panel;
}
