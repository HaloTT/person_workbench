import { api, element, message } from "./navigation.js";
import { clipLink, observation } from "./goal-evidence.js";

const drafts = new Map();

function button(label, action, style = "text-btn") {
  const control = element("button", style, label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function field(parent, label, control, max, value = "") {
  const wrapper = element("label", "", label);
  control.maxLength = max;
  control.value = value;
  wrapper.append(control);
  parent.append(wrapper);
  return control;
}

function practiceForm(goal, state, path, submit, cancel) {
  const draft = drafts.get(goal.id) ?? {
    request_id: Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, "0")).join(""),
    topic: state.stages[state.stage].title, revision: state.revision, text: "", review: "", refs: []
  };
  drafts.set(goal.id, draft);
  const form = element("form", "practice-form");
  form.append(element("h4", "", "记录实践 · " + state.stages[state.stage].title));
  const topic = field(form, "知识点", element("input", ""), 200, draft.topic);
  const text = field(form, "我怎样试了、结果如何？", element("textarea", ""), 8000, draft.text);
  topic.required = text.required = true;
  const review = field(form, "待复核点（选填）", element("input", ""), 500, draft.review);
  form.addEventListener("input", () => Object.assign(draft, { topic: topic.value, text: text.value, review: review.value }));

  const selected = element("ul", "practice-clips");
  const search = element("div", "practice-search");
  const query = field(search, "关联片段（选填）", element("input", ""), 200);
  query.type = "search";
  query.placeholder = "搜笔记标题、片段或原话";
  const status = element("p", "goal-evidence-count");
  status.setAttribute("role", "status");
  const results = element("ul", "practice-clips");
  let candidates = state.related;
  const key = ref => [ref.task_id, ref.start, ref.end].join("/");
  function showClips() {
    selected.replaceChildren();
    results.replaceChildren();
    for (const ref of draft.refs) {
      const li = element("li", "");
      li.append(clipLink(ref, ref.title), button("移除", () => {
        draft.refs = draft.refs.filter(item => item !== ref);
        showClips();
        message(status, draft.refs.length ? `已关联 ${draft.refs.length} 个片段。` : "已移除片段。");
        query.focus();
      }));
      selected.append(li);
    }
    for (const ref of candidates) {
      if (draft.refs.some(item => key(ref) === key(item))) continue;
      const li = element("li", "");
      const info = element("div", "");
      info.append(clipLink(ref, ref.title));
      if (ref.text) info.append(element("p", "goal-evidence-count", ref.text.slice(0, 110)));
      li.append(info, button("关联", () => {
        if (draft.refs.length >= 6) return message(status, "一次实践最多关联 6 个片段。", true);
        draft.refs.push(ref);
        showClips();
        message(status, `已关联 ${draft.refs.length} 个片段。`);
        selected.lastChild.querySelector("button").focus();
      }));
      results.append(li);
    }
  }

  const find = button("查找片段", async () => {
    find.disabled = true;
    message(status, "正在查找片段…");
    try {
      candidates = query.value.trim() ? (await api(path + "/clips?q=" + encodeURIComponent(query.value))).clips : state.related;
      showClips();
      message(status, candidates.length ? "" : "没有找到片段，换个关键词试试。");
    } catch (error) {
      message(status, error.message, true);
    } finally { find.disabled = false; }
  }, "btn secondary");
  query.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); find.click(); }
  });
  search.append(find);
  showClips();
  const actions = element("div", "practice-actions");
  const save = element("button", "btn primary", "保存实践");
  save.type = "submit";
  if (draft.revision !== state.revision) {
    const notice = element("p", "notice", "进度已经变化。请核对知识点和原话，再决定是否把草稿记在当前阶段。");
    save.disabled = true;
    const accept = button("将草稿用于当前阶段", () => {
      draft.revision = state.revision;
      notice.remove();
      accept.remove();
      save.disabled = false;
      text.focus();
    });
    form.append(notice, accept);
  }
  actions.append(save, button("取消", cancel));
  form.append(selected, search, status, results, actions);
  if (goal.active) form.append(element("p", "goal-evidence-count", `微信也可发「记录实践｜${goal.title}｜知识点｜做法和结果」。`));
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (draft.revision !== state.revision) return;
    const refs = draft.refs.map(({ task_id, start, end }) => ({ task_id, start, end }));
    submit({ action: "record", request_id: draft.request_id, topic: topic.value, text: text.value, review: review.value, refs });
  });
  return form;
}

function details(label, rows, renderRow) {
  const section = element("section", "");
  section.append(element("h4", "", label));
  if (!rows.length) section.append(element("p", "goal-evidence-count", "暂无"));
  const list = element("ul", "");
  list.append(...rows.slice(0, 3).map(renderRow));
  section.append(list);
  if (rows.length > 3) {
    const more = element("details", "");
    const rest = element("ul", "");
    rest.append(...rows.slice(3).map(renderRow));
    more.append(element("summary", "", `再看 ${rows.length - 3} 条`), rest);
    section.append(more);
  }
  return section;
}

function foldLongText(node) {
  const text = node.textContent;
  if (text.length <= 260 && text.split("\n").length <= 6) return;
  const more = element("details", "");
  node.replaceWith(more);
  more.append(element("summary", "", Array.from(text.trim()).slice(0, 60).join("") + "… 展开全文"), node);
}

export function goalProgressPanel(goal, evidence) {
  const path = "/api/goals/" + encodeURIComponent(goal.id);
  const panel = element("fieldset", "goal-progress");
  panel.setAttribute("aria-label", goal.title + "的目标进度");
  const body = element("fieldset", "");
  const status = element("p", "form-message", "正在读取进度…");
  status.setAttribute("role", "status");
  const reload = button("重新读取进度", () => load());
  reload.hidden = true;
  panel.append(body, status, reload);

  let state;
  async function load(input, success) {
    if (body.disabled) return;
    body.disabled = true;
    reload.hidden = true;
    message(status, input ? "正在保存…" : "正在读取进度…");
    try {
      const data = await api(path + "/progress", input ? {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: state.revision, stage: state.stage, ...input })
      } : {});
      if (!data?.revision || ![data.stages, data.completed_at, data.pending, data.recent, data.related].every(Array.isArray)) {
        throw new Error("未能读取目标进度，请重试。");
      }
      state = data;
      if (input?.action === "record") {
        drafts.delete(goal.id);
        evidence.dispatchEvent(new Event("practice-saved"));
      }
      render();
      message(status, success || "");
      if (input?.action === "review") status.append(button("撤销", () =>
        load({ action: "undo_review", item: input.item }, "已恢复待复核点。")));
      body.disabled = false;
      if (input?.action === "select") body.querySelector('[aria-pressed="true"]').focus();
      else if (input) { status.tabIndex = -1; status.focus(); }
    } catch (error) {
      message(status, error.message, true);
      reload.hidden = false;
      if (input) status.scrollIntoView({ block: "nearest" });
    } finally { body.disabled = false; }
  }

  function render() {
    const { stages, completed_at: done, stage, pending, recent, related } = state;
    const count = done.filter(Boolean).length;
    const header = element("div", "practice-actions");
    header.append(element("h4", "", "当前阶段"), element("span", "goal-evidence-count", `已完成 ${count} / ${stages.length}`));
    const choices = element("div", "practice-stages");
    stages.forEach((item, index) => {
      const prefix = done[index] ? "✓ " : "";
      const pick = button(`${prefix}${index + 1}. ${item.title}`, () => {
        if (stage !== index) load({ action: "select", stage: index }, "已切换当前阶段。");
      }, "btn secondary");
      pick.setAttribute("aria-pressed", String(stage === index));
      choices.append(pick);
    });
    body.replaceChildren(header, choices);
    if (stage === null) body.append(element("p", "goal-evidence-count", "选择一个阶段，查看完成条件并记录实践。"));
    else {
      const current = stages[stage];
      const next = done.findIndex(value => !value);
      const summary = element("div", "practice-summary");
      const advice = !done[stage] ? current.approach : next < 0 ? "计划中的阶段均已确认完成。" : "选择未完成的阶段，例如「" + stages[next].title + "」。";
      for (const [label, value] of [["完成条件", current.done_when], ["下一件事", advice]]) {
        const item = element("div", "");
        item.append(element("h4", "", label), element("p", "", value));
        summary.append(item);
      }
      const actions = element("div", "practice-actions");
      function openForm(focus) {
        actions.hidden = true;
        const form = practiceForm(goal, state, path, input => load(input, "实践已保存，可在掌握证据和知识库中查找。"), () => {
          drafts.delete(goal.id);
          form.remove();
          actions.hidden = false;
          start.focus();
        });
        actions.after(form);
        if (focus) form.querySelector("textarea").focus();
      }
      const start = button("记录实践", () => openForm(true), "btn primary");
      actions.append(start, done[stage] ? button("撤销阶段完成", () => load({ action: "reopen" }, "已重新打开阶段。"))
        : button("确认阶段完成", () => load({ action: "complete" }, "已确认阶段完成。")));
      body.append(summary, actions);
      if (drafts.has(goal.id)) openForm(false);
    }
    const context = element("div", "practice-context");
    context.append(details("相关片段", related, ref => {
      const li = element("li", "");
      li.append(clipLink(ref, ref.title));
      if (ref.text) li.append(element("p", "goal-evidence-count", ref.text));
      return li;
    }), details("待复核", pending, row => {
      const li = element("li", "practice-review");
      li.append(element("strong", "", row.topic), element("span", "goal-evidence-count", " · " + row.reason),
        element("p", "", row.text));
      foldLongText(li.lastChild);
      for (const ref of row.refs) li.append(clipLink(ref));
      li.append(button("已复核", () => load({ action: "review", item: row.item }, "已复核，原始证据保留。")));
      return li;
    }));
    body.append(status, reload, context);
    if (recent.length) {
      body.append(details("近期实践", recent, row => {
        const li = observation(row);
        foldLongText(li.querySelector("blockquote"));
        li.prepend(element("strong", "", row.topic));
        return li;
      }));
    }
  }

  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      observer.disconnect();
      load();
    }
  }, { rootMargin: "300px" });
  observer.observe(panel);
  return panel;
}
