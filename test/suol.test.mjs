import assert from "node:assert/strict";
import { test } from "node:test";
import { createSuolShortener } from "../src/entries/wechat/suol.mjs";

const origin = "https://notes.example";
const target = origin + "/s/" + "a".repeat(22);
const canonical = origin + "/results/11111111-2222-3333-4444-555555555555/?expires=0&signature=" + "a".repeat(64);
const short = "https://suol.cc/a1B2c3";
const api = "https://xiaoapi.cn/v1/dwz_free.php";

test("Suol uses the free HTTPS form and verifies the HTTPS short link without following redirects", async () => {
  let deadline;
  const visits = [];
  const shorten = createSuolShortener({ origin, fetcher: async (address, options) => {
    visits.push(address);
    assert.equal(options.redirect, "manual");
    if (address === api) {
      assert.equal(options.method, "POST");
      assert.deepEqual([...options.body], [["url", target]]);
      deadline = options.signal;
      return Response.json({ code: 200, s_url: short.replace("https:", "http:") });
    }
    assert.equal(address, short);
    assert.equal(options.signal, deadline);
    return Response.redirect(target, 302);
  } });
  assert.equal(await shorten(target), short);
  assert.deepEqual(visits, [api, short]);
});

test("Suol accepts only same-origin opaque reading aliases without extra URL data", async () => {
  const shorten = createSuolShortener({ origin, fetcher: () => assert.fail("this URL must stay local") });
  for (const value of [
    origin + "/session/open#login=example",
    canonical,
    canonical.replace("/?", "/video?"),
    canonical.replace("/results/", "/plugin-reading/"),
    target.replace("notes.example", "notes.example.evil.test"),
    target.replace("notes.example", "user@notes.example"),
    target.replace("https:", "http:"),
    target + "?next=https://evil.test",
    target + "?",
    target + "#login=example",
    target + "#",
    target.replace("/s/", "/other/../s/"),
    target.slice(0, -1),
  ]) {
    assert.equal(await shorten(value), undefined);
  }
});

test("Suol provider errors, malformed responses and other hosts fall back before a second request", async () => {
  for (const respond of [
    () => new Response(null, { status: 429 }),
    () => Response.redirect("https://evil.test/", 307),
    () => new Response("<p>not JSON</p>"),
    () => Response.json({ code: 0, s_url: short }),
    () => Response.json({ code: 200, s_url: "https://suol.cc.evil.test/a" }),
    () => Response.json({ code: 200, s_url: short + "?next=https://evil.test" }),
    () => Response.json({ code: 200, s_url: "https://user@suol.cc/a" }),
    () => Response.json({ code: 200, s_url: "https://suol.cc:9443/a" }),
    () => Response.json({ code: 200, s_url: short, extras: "x".repeat(9000) }),
  ]) {
    const visits = [];
    const shorten = createSuolShortener({ origin, fetcher: async address => {
      visits.push(address);
      return respond();
    } });
    assert.equal(await shorten(target), undefined);
    assert.deepEqual(visits, [api]);
  }
});

test("Suol rejects a short link that wraps or redirects anywhere except the intended reading page", async () => {
  for (const landing of [
    () => new Response(null, { status: 200 }),
    () => Response.redirect(target + "?something=else", 302),
    () => Response.redirect(canonical, 302),
    () => Response.redirect(target.replace("/s/", "/session/open/"), 302),
    () => Response.redirect("https://other.example/", 302),
  ]) {
    const visits = [];
    const shorten = createSuolShortener({ origin, fetcher: async address => {
      visits.push(address);
      return address === api ? Response.json({ code: 200, s_url: short }) : landing();
    } });
    assert.equal(await shorten(target), undefined);
    assert.deepEqual(visits, [api, short]);
  }
});

test("Suol has one timeout for both requests and preserves caller cancellation", async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  const waitForAbort = signal => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    const visits = [];
    const shorten = createSuolShortener({ origin, timeout: 15, fetcher: async (address, { signal }) => {
      visits.push(address);
      if (address === api) return Response.json({ code: 200, s_url: short });
      return waitForAbort(signal);
    } });
    assert.equal(await shorten(target), undefined);
    assert.deepEqual(visits, [api, short]);

    const controller = new AbortController();
    const cancelled = new Error("微信收件器停止");
    const cancellable = createSuolShortener({ origin, fetcher: async (_address, { signal }) => waitForAbort(signal) });
    const pending = cancellable(target, { signal: controller.signal });
    controller.abort(cancelled);
    await assert.rejects(pending, error => error === cancelled);
    await assert.rejects(cancellable(target, { signal: controller.signal }), error => error === cancelled);
  } finally {
    clearTimeout(keepAlive);
  }
});
