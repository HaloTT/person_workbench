import { workspaceFetch } from "./workspace-request.js";

const editor = document.querySelector("[data-reading-title-endpoint]");
const heading = document.getElementById("title");
const open = editor.querySelector("[data-reading-title-open]");
const cancel = editor.querySelector("[data-reading-title-cancel]");
const form = document.getElementById("reading-title-form");
const input = document.getElementById("reading-title-input");
const error = document.getElementById("reading-title-error");
const status = editor.querySelector("[data-reading-title-status]");
const submit = form.querySelector("[type=submit]");

function showError(message = "") {
  error.textContent = message;
  error.hidden = !message;
}

function close() {
  form.hidden = true;
  open.hidden = false;
  open.setAttribute("aria-expanded", "false");
  open.focus();
}

open.addEventListener("click", () => {
  status.textContent = "";
  showError();
  input.value = heading.textContent;
  form.hidden = false;
  open.hidden = true;
  open.setAttribute("aria-expanded", "true");
  input.select();
  input.focus();
});
cancel.addEventListener("click", close);
form.addEventListener("keydown", event => {
  if (event.key === "Escape" && !cancel.disabled) close();
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  const title = input.value.trim();
  if (!title) {
    showError("请输入笔记标题。");
    input.focus();
    return;
  }
  input.readOnly = cancel.disabled = submit.disabled = true;
  showError();
  status.textContent = "正在保存…";
  try {
    const response = await workspaceFetch(editor.dataset.readingTitleEndpoint, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title }),
    }).catch(() => { throw new Error("连接中断，请重试保存标题。"); });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || typeof result.title !== "string") {
      throw new Error(result.error?.message || "暂时无法保存标题，请重试。");
    }
    heading.textContent = document.title = result.title;
    close();
    status.textContent = "标题已保存。";
  } catch (failure) {
    status.textContent = "";
    showError(failure.message);
    input.focus();
  } finally {
    input.readOnly = cancel.disabled = submit.disabled = false;
  }
});
editor.hidden = false;
