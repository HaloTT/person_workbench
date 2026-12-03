"use strict";

const ticket = location.pathname === "/session/open" &&
  /^#login=([A-Za-z0-9_-]{21}[AQgw]|(?:[1-9]\d{0,14}\.[a-f0-9]{32}\.)?[a-f0-9]{64})$/.exec(location.hash)?.[1];
if (ticket) {
  history.replaceState(null, "", location.pathname);

  async function signInWhenVisible() {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", signInWhenVisible);
    const status = document.getElementById("automatic-sign-in");
    status.hidden = false;
    status.textContent = "正在登录…";
    try {
      const response = await fetch("/session/login", {
        method: "POST",
        body: new URLSearchParams({ ticket }),
      });
      if (response.ok && response.redirected && new URL(response.url).pathname === "/") {
        location.replace("/");
        return;
      }
    } catch {
      // The manual sign-in form remains available if the request is interrupted.
    }
    status.textContent = "自动登录未完成。可用备用登录码，或让微信助手重新发一条链接。";
  }

  document.addEventListener("visibilitychange", signInWhenVisible);
  signInWhenVisible();
}
