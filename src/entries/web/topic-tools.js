import { workspaceFetch } from "./workspace-request.js";
import { noteReference } from "../../video-notes/note-reference.js";

export async function topicRequest(query = "", input) {
  const options = input ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  } : {};
  const response = await workspaceFetch("/api/knowledge/topics" + query, options)
    .catch(() => { throw new Error("连接中断，请重试。"); });
  const result = await response.json().catch(() => null);
  if (response.ok && result) return result;
  const detail = response.status === 401 ? "登录已过期，请重新登录工作台。" : result?.error?.message;
  throw Object.assign(new Error(detail || "无法读取主题，请重试。"), { status: response.status });
}

export function readTopic(name) {
  return topicRequest("?" + new URLSearchParams({ name }));
}

// Keep the private topic name out of the navigation URL. Ignore blocked session storage.
const selectionKey = "workbench.topics.revision";
export function rememberTopic(revision) {
  try { sessionStorage.setItem(selectionKey, revision); } catch { /* Selection is optional. */ }
}

export function takeTopic() {
  try {
    const revision = sessionStorage.getItem(selectionKey);
    sessionStorage.removeItem(selectionKey);
    return revision;
  } catch { return null; }
}

export function clipTime(ref) {
  if (ref.task_id.startsWith("ext-")) return `字符 ${ref.start}–${ref.end}`;
  return `${ref.start}–${ref.end} 秒`;
}

export function topicElement(tag, text, className = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function topicSource(ref) {
  if (!ref.valid) return topicElement("span", `出处失效 · ${ref.task_id} · ${clipTime(ref)}`, "topic-error");
  const link = topicElement("a", `${ref.title} · ${clipTime(ref)}`);
  link.href = ref.task_id.startsWith("ext-")
    ? "/#wiki/source/" + encodeURIComponent(ref.task_id) + "/" + ref.start + "/" + ref.end
    : noteReference(ref);
  return link;
}

// Compare local wording only. A suggestion must never select or change a merge target.
function wording(text) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const negative = /不|别|切忌|避免|禁止|无需|无须|不能|不要|没|并非|\b(?:not|never|avoid|no)\b/u;
  const clean = normalized.replace(/[^\p{Letter}\p{Number}]/gu, "");
  const stem = clean.replace(/不要|不宜|不必|不能|不可|不应|不|别|切忌|避免|禁止|无需|无须|没有|并非|应该|应当|建议|可以|必须|需要|\d+/gu, "");
  const pairs = new Set();
  for (let i = 1; i < stem.length; i++) pairs.add(stem.slice(i - 1, i + 1));
  return { clean, stem, pairs, negative: negative.test(normalized), numbers: normalized.match(/\d+(?:\.\d+)?/gu)?.join(",") };
}

const opposites = [["增加", "减少"], ["提高", "降低"], ["增大", "减小"], ["开启", "关闭"], ["保留", "去掉"], ["保留", "删除"], ["支持", "反对"]];

export function comparePoint(text, point, clip) {
  const a = wording(text);
  const b = wording(point.text);
  const same = point.refs.some(ref => ref.task_id === clip.task_id && ref.start === clip.start && ref.end === clip.end);
  if (a.clean && a.clean === b.clean && a.numbers === b.numbers) return "可能重复";
  const overlap = [...a.pairs].filter(pair => b.pairs.has(pair)).length;
  const related = a.stem && (a.stem === b.stem || 2 * overlap >= 0.46 * (a.pairs.size + b.pairs.size) && overlap > 0);
  const opposed = opposites.some(([x, y]) => a.clean.includes(x) && b.clean.includes(y) || a.clean.includes(y) && b.clean.includes(x));
  if ((related || same || opposed && overlap) &&
      (a.negative !== b.negative || opposed || a.numbers && b.numbers && a.numbers !== b.numbers)) return "可能冲突";
  if (same) return "相同片段";
  return related ? "可能重复" : "";
}
