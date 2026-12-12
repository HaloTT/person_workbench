import { workspaceFetch } from "./workspace-request.js";

const panel = document.querySelector("[data-reading-share]");
const link = panel.querySelector("input");
const getLink = panel.querySelector("[data-get-link]");
const revoke = panel.querySelector("[data-revoke]");
const status = panel.querySelector("[role=status]");
const alert = panel.querySelector("[role=alert]");

async function requestLink(removing) {
  if (removing && !window.confirm("撤销本篇分享？所有旧链接将失效，已下载的文件无法收回。")) return;
  getLink.disabled = revoke.disabled = true;
  alert.hidden = true;
  status.textContent = removing ? "正在撤销…" : "正在获取链接…";
  try {
    const response = await workspaceFetch(panel.dataset.readingShare, { method: removing ? "DELETE" : "POST" });
    const result = await response.json().catch(() => null);
    if (!response.ok || !(removing ? result?.revoked : result?.url)) {
      throw new Error(result?.error?.message || "操作未完成，请重试。");
    }
    link.hidden = removing;
    link.value = removing ? "" : result.url;
    if (removing) {
      status.textContent = "已撤销本篇旧链接。需要重新分享时，请获取新链接。";
      if (!location.pathname.startsWith("/notes/")) {
        history.replaceState(null, "", panel.dataset.notePath + location.hash);
      }
    } else {
      link.select();
      status.textContent = "链接已选中，可复制后分享。";
    }
  } catch (error) {
    status.textContent = "";
    alert.hidden = false;
    alert.textContent = error instanceof TypeError ? "连接中断，请重试。" : error.message;
  } finally {
    getLink.disabled = revoke.disabled = false;
  }
}

link.addEventListener("click", () => link.select());
getLink.addEventListener("click", () => requestLink(false));
revoke.addEventListener("click", () => requestLink(true));
panel.hidden = false;
