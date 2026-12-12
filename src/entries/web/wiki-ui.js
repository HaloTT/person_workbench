import { api, element } from "./navigation.js";
import { noteReference } from "../../video-notes/note-reference.js";

export function node(tag, style, ...children) {
  const item = element(tag, style);
  item.append(...children.flat().filter(child => child != null));
  return item;
}

export const title = text => element("h2", "", text);
export const hint = text => element("p", "wk-note", text);
export const empty = text => element("p", "wk-empty", text);
export const tag = text => element("span", "wk-tag", text);
export const row = (...nodes) => node("div", "wk-row", ...nodes);
export const group = (...nodes) => node("div", "wk-group", ...nodes);
export const line = (...nodes) => node("div", "wk-line", ...nodes);
export const card = (...nodes) => node("section", "home-card wb-glass wk-card", ...nodes);
export const fold = (label, ...children) => node("details", "wk-fold", element("summary", "", label), ...children);
export const pathFor = (name, section = "page") => "/#wiki/" + section + "/" + encodeURIComponent(name);
export const pageLink = name => link(name, pathFor(name));
export const pages = names => group(names.map(pageLink));

export function link(text, href, style = "wk-link") {
  const a = element("a", style, text);
  a.href = href;
  return a;
}

export function button(text, handler, style = "text-btn") {
  const control = element("button", style, text);
  control.type = "button";
  control.addEventListener("click", handler);
  return control;
}

export function submit(text, style = "btn primary") {
  const control = element("button", style, text);
  control.type = "submit";
  return control;
}

export function form(onSubmit, ...children) {
  const panel = node("form", "wk-form", ...children);
  panel.addEventListener("submit", event => {
    event.preventDefault();
    onSubmit();
  });
  return panel;
}

export function input(label, value = "", options = {}) {
  const field = element(options.rows ? "textarea" : "input", "wk-input");
  Object.assign(field, { value }, options);
  field.setAttribute("aria-label", label);
  return field;
}

export function field(label, control) {
  return node("label", "wk-field", element("span", "", label), control);
}

export function toggle(label, checked) {
  return node("label", "wk-toggle", Object.assign(element("input", ""), { type: "checkbox", checked }), label);
}

export function chooser(label, choices, value) {
  const select = element("select", "wk-input");
  select.setAttribute("aria-label", label);
  for (const [id, name] of choices) select.add(new Option(name, id, false, id === value));
  return select;
}

export function date(value) {
  const moment = new Date(value);
  return !value || Number.isNaN(moment.getTime()) ? "" : moment.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
}

function clock(seconds) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");
}

export function citation(ref, sources, index = "") {
  const { task_id: id, start, end } = ref;
  const external = id.startsWith("ext-");
  const label = ref.title || sources.find(source => source.id === id)?.title || (external ? "文字资料" : "视频笔记");
  const range = external ? "原文" : clock(start) + "–" + clock(end);
  const href = external ? pathFor(id, "source") + "/" + start + "/" + end : noteReference(ref);
  const anchor = link(index + label + " · " + range, href, "wk-citation");
  if (!external) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  return anchor;
}

export function citations(refs, sources, numbered = false) {
  if (!refs?.length) return hint("待核实，暂无出处");
  const quotes = node("div", "wk-quotes");
  const details = fold("核对原文", quotes);
  const render = (from = 0) => {
    for (const [index, ref] of refs.slice(from, from + 5).entries()) {
      const request = new URLSearchParams({ id: ref.task_id, start: ref.start, end: ref.end });
      if (ref.digest) request.set("digest", ref.digest);
      const content = element("p", "wk-copy", "正在读取…");
      const label = hint("[" + (from + index + 1) + "] ");
      quotes.append(line(label, content));
      api("/api/wiki/source?" + request).then(source => {
        label.append(source.title);
        content.textContent = source.text;
      }).catch(error => { content.textContent = error.message || "原文暂不可用。"; });
    }
    if (from + 5 < refs.length) quotes.append(button("更多引文", event => {
      event.currentTarget.remove();
      render(from + 5);
    }));
  };
  details.addEventListener("toggle", () => {
    if (details.open && !quotes.childElementCount) render();
  });
  return node("div", "", node("div", "wk-refs",
    refs.map((ref, i) => citation(ref, sources, numbered ? "[" + (i + 1) + "] " : ""))), details);
}

export function delta(item, sources) {
  return node("div", "wk-delta",
    item.before ? node("div", "wk-before", hint("原内容"), element("p", "wk-copy", item.before)) : null,
    item.after ? node("div", "wk-after", hint(item.kind === "conflict" ? "作为不同观点并列保留" : "更新内容"),
      element("p", "wk-copy", item.after)) : null,
    item.refs?.length ? citations(item.refs, sources) : null);
}
