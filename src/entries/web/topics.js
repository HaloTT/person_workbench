import { readTopic, takeTopic, topicElement, topicRequest, topicSource } from "./topic-tools.js";

const panel = document.getElementById("knowledge");
const reload = document.getElementById("topics-reload");
const content = document.getElementById("topics-content");
const status = document.getElementById("topics-status");
const tabs = panel.querySelectorAll("[data-topic-view]");
let selected = "";
let view = "topics";
let sequence = 0;

function editSource(page, point, ref, button) {
  const item = page.points[point];
  const form = document.createElement("form");
  const label = topicElement("label", "这条出处的知识点");
  const input = document.createElement("textarea");
  input.rows = 3;
  input.value = item.text;
  input.required = true;
  label.append(input);
  const save = topicElement("button", "保存修改", "topic-primary");
  const cancel = topicElement("button", "取消");
  cancel.type = "button";
  const notice = topicElement("p", item.refs.length > 1 ? "修改后此出处会单独成为一条知识点，其余出处保留原表述。" : "");
  notice.setAttribute("role", "status");
  const actions = topicElement("div", "", "topic-actions");
  actions.append(save, cancel);
  form.append(label, notice, actions);
  button.hidden = true;
  button.after(form);
  input.focus();
  function close() {
    form.remove();
    button.hidden = false;
    button.focus();
  }
  cancel.addEventListener("click", close);
  form.addEventListener("keydown", event => {
    if (event.key === "Escape" && !cancel.disabled) close();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (cancel.disabled) return;
    save.disabled = cancel.disabled = input.readOnly = true;
    notice.textContent = "正在保存…";
    const { task_id, start, end } = ref;
    try {
      await topicRequest("", { action: "revise", name: page.name, base_revision: page.revision,
        point, ref: { task_id, start, end }, text: input.value });
      if (!form.isConnected) return;
      await load("已保存修改。");
      panel.focus({ preventScroll: true });
    } catch (error) {
      notice.classList.add("topic-error");
      notice.textContent = error.message;
      save.disabled = cancel.disabled = input.readOnly = false;
      input.focus();
    }
  });
}

function pointList(page) {
  const rows = document.createElement("ol");
  page.points.forEach((item, point) => {
    const row = document.createElement("li");
    row.append(topicElement("h3", item.text));
    for (const ref of item.refs) {
      const line = topicElement("div", "", "topic-source");
      line.append(topicSource(ref));
      if (ref.valid) {
        const edit = topicElement("button", "修改此条");
        edit.type = "button";
        edit.addEventListener("click", () => editSource(page, point, ref, edit));
        line.append(edit);
      }
      row.append(line);
    }
    rows.append(row);
  });
  return rows;
}

function showQuestions(questions) {
  const rows = document.createElement("ol");
  for (const item of questions) {
    const row = document.createElement("li");
    row.append(topicElement("small", item.name + (item.refs.length ? " · 出处失效" : " · 暂无视频依据")),
      topicElement("h3", item.question), topicElement("p", item.answer));
    for (const ref of item.refs) {
      const line = topicElement("div", "", "topic-source");
      line.append(topicSource(ref));
      row.append(line);
    }
    rows.append(row);
  }
  content.append(rows);
  return questions.length ? `有 ${questions.length} 条问答需要核实出处。` : "没有待核实的问答。";
}

function showCheck(report) {
  for (const [title, issues] of [["需要修复", report.errors], ["关联提醒", report.warnings]]) {
    if (!issues.length) continue;
    const rows = document.createElement("ul");
    for (const issue of issues) rows.append(topicElement("li", issue));
    content.append(topicElement("h3", title), rows);
  }
  return report.ok ? "来源检查通过。已核对视频区间、本地阅读页和页面关联。" :
    `发现 ${report.errors.length} 项问题。请核对引用和本地阅读页。`;
}

function failed(error) {
  status.classList.add("topic-error");
  status.textContent = error.message + " 可点击刷新重试。";
}

async function showTopic(name, prefix = "") {
  const request = ++sequence;
  selected = name;
  const list = content.querySelector("ol");
  list?.remove();
  status.classList.remove("topic-error");
  status.textContent = "正在读取知识点…";
  try {
    const page = await readTopic(name);
    if (request !== sequence) return;
    content.append(pointList(page));
    const count = page.points.reduce((sum, item) => sum + item.refs.length, 0);
    status.textContent = prefix + `${page.points.length} 条知识点 · ${count} 处引用`;
  } catch (error) {
    if (request === sequence) failed(error);
  }
}

async function load(prefix = "") {
  const request = ++sequence;
  for (const tab of tabs) tab.setAttribute("aria-pressed", String(tab.dataset.topicView === view));
  content.replaceChildren();
  status.classList.remove("topic-error");
  status.textContent = view === "check" ? "正在核对出处…" : "正在读取…";
  try {
    const data = await topicRequest(view === "topics" ? "" : "?view=" + view);
    if (request !== sequence) return;
    if (data.skipped?.length) content.append(topicElement("p", `${data.skipped.length} 个页面未能读取，请查看来源检查。`, "topic-error"));
    if (view === "check") status.textContent = showCheck(data);
    else if (view === "pending") status.textContent = showQuestions(data.questions);
    else if (!data.topics.length) status.textContent = "还没有主题。打开视频笔记，在重点片段或逐字稿旁选择「整理到主题」。";
    else {
      const select = document.createElement("select");
      select.setAttribute("aria-label", "查看主题");
      const revision = takeTopic();
      if (revision) selected = data.topics.find(item => item.revision === revision)?.name ?? selected;
      for (const item of data.topics) select.add(new Option(`${item.name}（${item.count}）`, item.name));
      if (data.topics.some(item => item.name === selected)) select.value = selected;
      select.addEventListener("change", () => showTopic(select.value));
      content.append(select);
      await showTopic(select.value, prefix);
    }
  } catch (error) {
    if (request === sequence) failed(error);
  }
}

for (const tab of tabs) tab.addEventListener("click", () => {
  view = tab.dataset.topicView;
  load();
});
reload.addEventListener("click", () => load());
const observer = new IntersectionObserver(entries => {
  if (!entries.some(entry => entry.isIntersecting)) return;
  observer.disconnect();
  if (!sequence) load();
});
observer.observe(panel);
