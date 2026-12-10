import { workspaceFetch } from "./workspace-request.js";

const form = document.getElementById("reading-personal-text");
const input = form.querySelector("[data-personal-text]");
const save = form.querySelector("[data-personal-text-save]");
const retry = form.querySelector("[data-personal-retry]");
const signIn = form.querySelector("[data-personal-sign-in]");
const status = form.querySelector("[data-personal-text-status]");
const conflict = form.querySelector("[data-personal-conflict]");
let saved;

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle("feedback-error", error);
}

async function request(options = {}) {
  const response = await workspaceFetch(form.dataset.endpoint, { cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.text !== "string" || !Number.isSafeInteger(data.revision)) {
    throw Object.assign(new Error(data.error?.message || "暂时无法读取或保存个人笔记。"), { status: response.status });
  }
  return data;
}

function restore() {
  input.value = saved.text;
  input.disabled = false;
  save.disabled = true;
  conflict.hidden = true;
  conflict.querySelector("pre").textContent = "";
  signIn.hidden = true;
}

function reportError(error) {
  message(error instanceof TypeError ? "连接中断，请重试。" : error.message, true);
  if (error.status === 401) {
    conflict.hidden = true;
    conflict.querySelector("pre").textContent = "";
    signIn.hidden = false;
    if (saved) {
      message("登录已过期，草稿仍在当前页，可复制。请在新标签页登录后，返回这里保存笔记。", true);
    } else {
      retry.hidden = false;
      message("请在新标签页登录后，返回这里重试加载。", true);
    }
  }
}

async function load() {
  retry.hidden = true;
  message("正在读取个人笔记…");
  try {
    saved = await request();
    restore();
    message("");
  } catch (error) {
    reportError(error);
    retry.hidden = false;
  }
}

input.addEventListener("input", () => {
  save.disabled = input.value === saved.text;
  if (signIn.hidden) message(save.disabled ? "" : "尚未保存");
});
retry.addEventListener("click", load);
conflict.querySelector("button").addEventListener("click", () => {
  restore();
  message("已载入最新版本。");
  input.focus();
});
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (save.disabled || !saved) return;
  input.readOnly = save.disabled = true;
  conflict.hidden = true;
  message("正在保存…");
  try {
    saved = await request({ method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: input.value, revision: saved.revision }) });
    restore();
    message(saved.text ? "笔记已保存。" : "笔记已清空。");
  } catch (error) {
    if (error.status === 409) {
      try {
        saved = await request();
        signIn.hidden = true;
        conflict.querySelector("pre").textContent = saved.text || "（空笔记）";
        conflict.hidden = false;
        message("笔记已在别处更新。请对照最新版本修改草稿后保存。", true);
      } catch (reloadError) { reportError(reloadError); }
    } else { reportError(error); }
  } finally {
    input.readOnly = false;
    save.disabled = !saved || input.value === saved.text;
  }
});

window.addEventListener("pagehide", event => {
  if (!event.persisted) return;
  saved = undefined;
  input.value = "";
  conflict.querySelector("pre").textContent = "";
  form.hidden = true;
});
window.addEventListener("pageshow", event => {
  if (event.persisted) window.location.reload();
});
void load();
