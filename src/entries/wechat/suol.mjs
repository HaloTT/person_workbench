import { shortReadingRoute } from "../reading-links.mjs";

const apiUrl = "https://xiaoapi.cn/v1/dwz_free.php";
const suolUrl = /^https?:\/\/suol\.cc\/[A-Za-z0-9_-]{1,24}$/u;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxResponseBytes = 8192;

async function shortUrlFrom(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxResponseBytes) return;
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (value?.code === 200 && typeof value.s_url === "string" && suolUrl.test(value.s_url)) {
    const url = new URL(value.s_url);
    url.protocol = "https:";
    return url.href;
  }
}

export function createSuolShortener({ origin, fetcher = fetch, timeout = 6000 } = {}) {
  const base = URL.canParse(origin) ? new URL(origin) : null;
  const allowedOrigin = base?.protocol === "https:" && base.href === base.origin + "/" ? base.origin : null;

  return async function shorten(target, { signal } = {}) {
    signal?.throwIfAborted();
    if (!allowedOrigin || typeof target !== "string" || !URL.canParse(target)) return;
    const url = new URL(target);
    if (!shortReadingRoute.test(url.pathname) || target !== allowedOrigin + url.pathname) return;

    const deadline = AbortSignal.timeout(timeout);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetcher(apiUrl, {
        method: "POST", redirect: "manual", body: new URLSearchParams({ url: target }), signal: stop,
      });
      const short = await shortUrlFrom(response);
      stop.throwIfAborted();
      if (!short) return;

      const landing = await fetcher(short, { redirect: "manual", signal: stop });
      const location = landing.headers.get("location");
      await landing.body?.cancel();
      stop.throwIfAborted();
      if (redirectStatuses.has(landing.status) && location === target) return short;
    } catch {
      signal?.throwIfAborted();
    }
  };
}
