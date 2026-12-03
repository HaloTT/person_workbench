import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";
import { defaultWechatCapabilities, loadWechatCapabilities } from "../src/entries/wechat/capabilities.mjs";

async function listen(t, wechatConversation, dataDirectory) {
  const server = createWebServer({ workbench: {}, wechatConversation, dataDirectory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/wechat/conversation`;
}

function markSeen(url, body, headers = {}) {
  return fetch(url, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers } });
}

test("unbound workspace returns an empty conversation and accepts the initial seen cursor", async t => {
  const url = await listen(t);
  const empty = { available: false, unread: 0, latestTicket: 0, latestNotification: 0, entries: [] };
  for (const response of [await fetch(url), await fetch(url + "?summary=1"), await markSeen(url + "/seen", { through: 0 })]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), empty);
  }
});

test("private conversation API reads full or summary views and marks the displayed notification", async t => {
  const entry = { ticket: 2, text: "之前的提问", reply: "稍后完成的答复" };
  const snapshot = { available: true, unread: 1, latestTicket: 2, latestNotification: 9, entries: [] };
  const calls = [];
  const url = await listen(t, {
    read({ summary }) {
      calls.push(summary);
      return { ...snapshot, entries: summary ? [] : [entry] };
    },
    markSeen(through) {
      calls.push(through);
      return { ...snapshot, unread: 0 };
    }
  });
  assert.deepEqual(await (await fetch(url)).json(), { ...snapshot, entries: [entry] });
  assert.deepEqual(await (await fetch(url + "?summary=1")).json(), snapshot);
  const response = await markSeen(url + "/seen", { through: 9 }, { origin: new URL(url).origin });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...snapshot, unread: 0 });
  assert.deepEqual(calls, [false, true, 9]);
});

test("conversation routes reject forwarded access, cross-site mutations and client-supplied identity", async t => {
  const url = await listen(t, {
    read() { assert.fail("Rejected requests must not read private activity"); },
    markSeen() { assert.fail("Rejected requests must not change read state"); }
  });
  assert.equal((await fetch(url, { headers: { forwarded: "for=192.0.2.1" } })).status, 403);
  for (const headers of [{ origin: "https://outside.example" }, { "sec-fetch-site": "cross-site" }, { via: "proxy" }]) {
    assert.equal((await markSeen(url + "/seen", { through: 1 }, headers)).status, 403);
  }
  for (const suffix of ["?owner=other", "?summary=1&summary=1", "?summary=0"]) {
    assert.equal((await fetch(url + suffix)).status, 400);
  }
  for (const body of [null, [], {}, { ticket: 9 }, { through: "1" }, { through: -1 }, { through: 0.5 },
    { through: 2 ** 53 }, { through: 1, path: "other" }]) {
    assert.equal((await markSeen(url + "/seen", body)).status, 400);
  }
  assert.equal((await markSeen(url + "/seen?session=other", { through: 0 })).status, 400);
});

test("browser send accepts text through the existing workspace access boundary", async t => {
  const payload = { id: "a".repeat(32), text: "合成消息" };
  const calls = [];
  const url = await listen(t, {
    send(body) {
      calls.push(body);
      return { id: "manual:" + body.id, status: "queued" };
    }
  });
  const accepted = await markSeen(url, payload);
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).status, "queued");
  assert.equal((await markSeen(url, payload, { origin: "https://outside.example" })).status, 403);
  assert.equal((await markSeen(url, { ...payload, owner: "other" })).status, 400);
  assert.equal((await markSeen(url, payload, { "content-type": "text/plain" })).status, 415);
  assert.deepEqual(calls, [payload]);
});

test("the local WeChat avatar is served as an image only through workspace access", async t => {
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/mUAAAAASUVORK5CYII=", "base64");
  const url = new URL("/api/wechat/avatar", await listen(t, { avatar: () => image }));
  const response = await fetch(url);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
  assert.equal((await fetch(url, { headers: { forwarded: "for=192.0.2.1" } })).status, 403);
  const unconfigured = new URL("/api/wechat/avatar", await listen(t));
  assert.equal((await fetch(unconfigured)).status, 404);
});

test("WeChat capabilities preserve legacy settings and merge independent updates", async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), "workbench-wechat-capabilities-"));
  t.after(() => rm(dataDirectory, { recursive: true, force: true }));
  const url = new URL("/api/wechat/capabilities", await listen(t, undefined, dataDirectory));
  const patch = (settings, headers = {}) => fetch(url, { method: "PATCH", body: JSON.stringify(settings),
    headers: { "Content-Type": "application/json", ...headers } });

  const initial = await fetch(url);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual(await initial.json(), defaultWechatCapabilities);
  assert.equal((await patch({ webSearch: false }, { origin: "https://outside.example" })).status, 403);
  assert.equal((await patch({ webSearch: false }, { via: "proxy" })).status, 403);
  assert.equal((await patch({ webSearch: "false" })).status, 400);
  assert.equal((await patch({ webSearch: false, shell: true })).status, 400);
  assert.equal((await patch({})).status, 400);
  assert.deepEqual(loadWechatCapabilities(dataDirectory), defaultWechatCapabilities);

  const file = join(dataDirectory, "wechat-capabilities.json");
  await writeFile(file, JSON.stringify({ webSearch: false }));
  const legacy = { ...defaultWechatCapabilities, webSearch: false };
  assert.deepEqual(await (await fetch(url)).json(), legacy);

  const updates = await Promise.all([
    patch({ development: false }, { origin: url.origin }),
    patch({ goalLookup: false })
  ]);
  assert.ok(updates.every(response => response.status === 200));
  const disabled = { ...legacy, development: false, goalLookup: false };
  assert.deepEqual(loadWechatCapabilities(dataDirectory), disabled);
  assert.deepEqual(await (await fetch(url)).json(), disabled);

  const enabled = await patch({ webSearch: true, goalLookup: true });
  assert.deepEqual(await enabled.json(), { ...defaultWechatCapabilities, development: false });
  assert.deepEqual(loadWechatCapabilities(dataDirectory), { ...defaultWechatCapabilities, development: false });

  await writeFile(file, "{");
  assert.equal((await fetch(url)).status, 503);
});
