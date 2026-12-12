import { clipTime, comparePoint, readTopic, rememberTopic, topicElement, topicRequest, topicSource } from "./topic-tools.js";

const dialog = document.getElementById("reading-topics");
const form = dialog.querySelector("form");
const { topic, newTopic, wording } = form.elements;
const choices = form.querySelector("fieldset");
const options = form.querySelector("[data-topic-options]");
const sources = form.querySelector("[data-topic-sources]");
const hint = form.querySelector("[data-topic-hint]");
const submit = form.querySelector("button[type=submit]");
const close = dialog.querySelector("[data-topic-close]");
const reload = dialog.querySelector("[data-topic-reload]");
const status = dialog.querySelector("[role=status]");
const link = dialog.querySelector(":scope > a");
let clip;
let page;
let sequence = 0;
let saving = false;

function selected() {
  const value = options.querySelector(":checked")?.value;
  return value ? Number(value) : null;
}

function showIntent() {
  const target = page?.points[selected()];
  sources.replaceChildren();
  for (const ref of target?.refs ?? []) {
    const source = topicSource(ref);
    if (ref.valid) {
      source.target = "_blank";
      source.rel = "noopener noreferrer";
    }
    sources.append(source);
  }
  submit.textContent = target ? "确认合并出处" : page?.points.length ? "单独保存知识点" : "保存知识点";
  hint.textContent = target ? "只追加这条出处，沿用已有表述，不保存上方草稿。"
    : page?.points.length ? "按文字提示相似和差异。观点有冲突时，可单独保存，保留双方出处。" : "";
  wording.required = !target;
}

function option(value, label, badge = "") {
  const row = topicElement("label", "", "topic-option");
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "target";
  radio.value = value;
  radio.checked = value === "";
  const body = topicElement("span", "");
  if (badge) body.append(topicElement("strong", badge));
  body.append(label);
  row.append(radio, body);
  return row;
}

function compare() {
  choices.hidden = !page?.points.length;
  options.replaceChildren();
  if (!choices.hidden) {
    options.append(option("", "单独保留这条知识点"));
    const others = document.createElement("details");
    let count = 0;
    page.points.forEach((item, index) => {
      const badge = comparePoint(wording.value, item, clip);
      const row = option(index, `${item.text}（${item.refs.length} 处来源）`, badge);
      if (badge) options.append(row);
      else { others.append(row); count++; }
    });
    if (count) {
      others.prepend(topicElement("summary", `另有 ${count} 条知识点可合并`));
      options.append(others);
    }
  }
  showIntent();
}

function failed(error) {
  status.textContent = error.message;
  status.classList.add("topic-error");
  reload.hidden = false;
  if (error.status === 401) {
    link.onclick = null;
    link.textContent = "打开工作台登录";
    link.hidden = false;
  }
  status.scrollIntoView({ block: "nearest" });
}

async function chooseTopic() {
  const request = ++sequence;
  const existing = topic.value;
  newTopic.parentElement.hidden = Boolean(existing);
  newTopic.required = !existing;
  page = null;
  compare();
  status.classList.remove("topic-error");
  status.textContent = existing ? "正在读取知识点…" : "";
  reload.hidden = true;
  submit.disabled = true;
  try {
    const data = existing ? await readTopic(existing) : null;
    if (sequence !== request) return;
    page = data;
    compare();
    submit.disabled = false;
    status.textContent = "";
  } catch (error) {
    if (sequence === request) failed(error);
  }
}

async function load(preferred) {
  const request = ++sequence;
  form.hidden = reload.hidden = link.hidden = true;
  status.classList.remove("topic-error");
  status.textContent = "正在读取主题…";
  try {
    const { topics, skipped } = await topicRequest();
    if (sequence !== request) return;
    topic.replaceChildren(...topics.map(item => new Option(item.name, item.name)), new Option("＋ 新建主题", ""));
    if (preferred !== undefined) topic.value = topics.some(item => item.name === preferred) ? preferred : "";
    form.hidden = false;
    await chooseTopic();
    if (skipped.length && dialog.open && !status.textContent) status.textContent = "部分页面无法读取，请到知识整理检查来源。";
  } catch (error) {
    if (sequence === request) failed(error);
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (saving || submit.disabled) return;
  const point = selected();
  const input = { name: topic.value || newTopic.value.trim(), base_revision: page?.revision ?? null, ref: clip,
    ...(point === null ? { action: "add", text: wording.value } : { action: "merge", point }) };
  saving = true;
  submit.disabled = close.disabled = reload.hidden = true;
  form.inert = true;
  status.classList.remove("topic-error");
  status.textContent = "正在保存…";
  try {
    const result = await topicRequest("", input);
    form.hidden = true;
    link.hidden = false;
    link.textContent = "查看知识整理";
    link.onclick = () => rememberTopic(result.revision);
    const notice = !result.changed ? "这条出处已存在" : point === null ? "已保存知识点" : "已合并出处";
    status.textContent = `${notice} · ${result.name} · ${clipTime(clip)}`;
    close.disabled = false;
    close.focus();
  } catch (error) {
    submit.disabled = error.status === 409;
    failed(error);
  } finally {
    saving = close.disabled = form.inert = false;
  }
});

topic.addEventListener("change", chooseTopic);
wording.addEventListener("input", compare);
options.addEventListener("change", showIntent);
reload.addEventListener("click", () => load(topic.value || newTopic.value.trim()));
close.addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
dialog.addEventListener("close", () => { sequence++; });

for (const row of document.querySelectorAll(".native-segment, button.segment, .transcript-line")) {
  const ref = { task_id: dialog.dataset.taskId, start: Number(row.dataset.start), end: Number(row.dataset.end) };
  const transcript = row.classList.contains("transcript-line");
  const button = topicElement("button", transcript ? "＋ 主题" : "＋ 整理到主题", "topic-mark");
  button.type = "button";
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-label", "整理到主题 · " + clipTime(ref));
  button.addEventListener("click", event => {
    event.stopPropagation();
    clip = ref;
    newTopic.value = "";
    if (transcript) {
      const copy = row.cloneNode(true);
      copy.querySelectorAll("button, .time, .reference-original").forEach(node => node.remove());
      copy.querySelectorAll("br").forEach(node => node.replaceWith("\n"));
      wording.value = copy.textContent.trim();
    } else {
      wording.value = row.querySelector(".why, p").textContent;
    }
    dialog.querySelector("[data-topic-clip]").textContent = (transcript ? "逐字稿" : "重点片段") + " · " + clipTime(clip);
    dialog.showModal();
    load(topic.value || undefined);
  });
  if (row.matches("button")) row.after(button);
  else row.append(button);
}
