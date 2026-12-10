import { workspaceFetch } from "../workspace-request.js";

const fragment = location.pathname === "/session/open" ? location.hash : "";
const ticket = /^#login=([A-Za-z0-9_-]{21}[AQgw]|(?:[1-9]\d{0,14}\.[a-f0-9]{32}\.)?[a-f0-9]{64})$/.exec(fragment)?.[1];
const permanentTicket = /^#permanent=([A-Za-z0-9_-]{43})$/.exec(fragment)?.[1];
const signInStatus = document.getElementById("automatic-sign-in");

if (ticket || permanentTicket) history.replaceState(null, "", location.pathname);

async function submitSignIn(fields) {
  try {
    const response = await workspaceFetch("/session/login", { method: "POST", body: new URLSearchParams(fields) });
    if (response.ok && response.redirected && new URL(response.url).pathname === "/") {
      location.replace("/");
      return true;
    }
  } catch {
    // Keep the form available after an interrupted request.
  }
  return false;
}

if (ticket) {
  async function signInWhenVisible() {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", signInWhenVisible);
    signInStatus.hidden = false;
    signInStatus.textContent = "正在登录…";
    if (!await submitSignIn({ ticket })) {
      signInStatus.textContent = "自动登录未完成。可用备用登录码，或让微信助手重新发一条链接。";
    }
  }

  document.addEventListener("visibilitychange", signInWhenVisible);
  signInWhenVisible();
}

const code = document.getElementById("code");
const form = code.form;
const button = form.querySelector('button[type="submit"]');
if (permanentTicket) {
  document.getElementById("sign-in-hint").textContent = "输入六位固定登录码打开工作台。";
  code.labels[0].textContent = "固定登录码";
  code.type = "password";
  code.autocomplete = "off";
  code.maxLength = 6;
  code.pattern = "[0-9]{6}";
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  signInStatus.hidden = false;
  signInStatus.textContent = "正在登录…";
  const fields = { code: code.value };
  if (permanentTicket) fields.ticket = permanentTicket;
  if (await submitSignIn(fields)) return;
  signInStatus.textContent = permanentTicket
    ? "登录未完成。请核对固定登录码，多次失败后请稍后再试。"
    : "这次登录未完成。请在微信助手里重新发送「工作台登录」。";
  button.disabled = false;
  code.focus();
});
