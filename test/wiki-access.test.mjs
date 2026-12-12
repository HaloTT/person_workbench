import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createWebServer } from "../src/entries/web-server.mjs";

test("only a signed-in owner can read or update the remote Wiki", async t => {
  let calls = 0;
  const workbench = { wiki: { snapshot: () => ({ pages: ["私有"] }), external: () => ({ text: "原文" }),
    action: () => ++calls } };
  const origin = "https://notes.example";
  const cookie = "session=owner";
  const remoteWorkspace = { origin, hasSession: req => req.headers.cookie === cookie };
  const server = createWebServer({ workbench, readingOnly: true, remoteWorkspace, wechatConversation: {} });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/api/wiki";
  assert.equal((await fetch(base + "/source?id=ext-1&start=0&end=3")).status, 401);
  for (const suffix of ["", "/source?id=ext-1"]) {
    assert.equal((await fetch(base + suffix)).status, 401);
    const result = await fetch(base + suffix, { headers: { cookie } });
    assert.equal(result.status, 200);
    assert.match(result.headers.get("cache-control"), /no-store/);
  }
  const send = headers => fetch(base, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
  assert.equal((await send({ origin })).status, 401);
  assert.equal((await send({ cookie, origin: "https://other.example" })).status, 403);
  assert.equal(calls, 0);
  assert.equal((await send({ cookie, origin })).status, 200);
  assert.equal(calls, 1);
});
