import { workspaceFetch } from "./workspace-request.js";

export const $ = (id) => document.getElementById(id);

export function requestError(code, data) {
  if (code === 401) location.replace("/");
  const detail = typeof data?.error === "string" ? data.error : data?.error?.message ?? data?.message;
  return Object.assign(new Error(typeof detail === "string" && detail ? detail : `请求失败（HTTP ${code}）。`), { status: code });
}

export async function api(path, options = {}) {
  const response = await workspaceFetch(path, { ...options, cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw requestError(response.status, result);
  return result;
}

export function element(tag, className, content) {
  const node = document.createElement(tag);
  node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}
