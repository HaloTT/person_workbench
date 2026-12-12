import { workspaceFetch } from "./workspace-request.js";

function node(tag, text = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

export function clipLink(ref, label) {
  const imported = ref.task_id.startsWith("ext-");
  const id = encodeURIComponent(ref.task_id);
  const link = node("a", `${label} · ${ref.start}–${ref.end} ${imported ? "字符" : "秒"}`);
  link.href = imported ? `/#wiki/source/${id}/${ref.start}/${ref.end}` : `/notes/${id}/#t=${ref.start},${ref.end}`;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

async function request(body, method = "POST") {
  const response = await workspaceFetch("/api/library/comparisons", {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store"
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error?.message || "暂时无法读取对照。");
  return result;
}

export function comparisonPanel(point, labels, { reading = false } = {}) {
  const section = node("div");
  section.className = "library-compare";
  if (!reading) {
    section.append(node("strong", `${point.goal_title} · ${point.title}`), node("p", point.reason));
  }
  const links = node("div");
  links.append(clipLink(point, "本片"));
  if (point.comparison) links.append(clipLink(point.comparison, "旧例《" + point.comparison.title + "》"));
  const verdict = node("p");
  verdict.className = "library-verdict";
  const edit = node("details");
  const summary = node("summary", "纠正对照");
  const form = node("form");
  const select = node("select");
  select.setAttribute("aria-label", "我的判断");
  for (const [key, label] of Object.entries(labels)) {
    if (point.comparison || key === "unknown") select.add(new Option(label, key));
  }
  const reason = node("textarea");
  reason.maxLength = 500;
  reason.rows = 2;
  reason.placeholder = "写下你的判断依据（选填）";
  reason.setAttribute("aria-label", "纠正说明");
  const submit = node("button", "保存纠正");
  submit.type = "submit";
  const undo = node("button", "恢复原判断");
  undo.type = "button";
  const status = node("span");
  status.setAttribute("role", "status");
  form.append(select, reason, submit, undo);
  edit.append(summary, form);
  section.append(links, verdict, edit, status);

  function render() {
    const { coverage, correction } = point;
    select.value = correction?.coverage ?? coverage;
    reason.value = correction?.reason ?? "";
    undo.hidden = !correction;
    verdict.textContent = correction
      ? `我的纠正 · ${labels[correction.coverage]}${correction.reason ? " · " + correction.reason : ""}（原判断为${labels[coverage]}）`
      : reading ? "" : labels[coverage];
    verdict.hidden = !verdict.textContent;
  }
  async function save(coverage) {
    const { task_id, key, revision } = point;
    for (const control of form.elements) control.disabled = true;
    status.textContent = "正在保存…";
    try {
      point = await request({ task_id, key, revision, coverage, reason: reason.value }, "PUT");
      render();
      edit.open = false;
      summary.focus({ preventScroll: true });
      status.textContent = coverage ? "已保存纠正。" : "已恢复原判断。";
    } catch (error) {
      status.textContent = error instanceof TypeError ? "连接中断，请重试。" : error.message;
    } finally {
      for (const control of form.elements) control.disabled = false;
    }
  }
  form.addEventListener("submit", event => { event.preventDefault(); save(select.value); });
  undo.addEventListener("click", () => save(null));
  render();
  return section;
}

// Only authenticated online reading pages load the editor. Offline and shared HTML stay independent.
const taskId = document.querySelector("script[data-library-task]")?.dataset.libraryTask;
if (taskId) {
  const section = document.getElementById("personalPoints");
  const retry = node("button", "重新读取对照");
  retry.type = "button";
  async function load() {
    retry.disabled = true;
    try {
      const { points, comparisonLabels } = await request({ task_id: taskId });
      const rows = section.querySelectorAll(":scope > ol > li");
      points.forEach((point, index) => rows[index]?.append(comparisonPanel(point, comparisonLabels, { reading: true })));
      retry.remove();
    } catch {
      section.append(retry);
      retry.disabled = false;
    }
  }
  retry.addEventListener("click", load);
  load();
}
