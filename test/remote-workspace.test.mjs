import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createReadingLinks } from "../src/entries/reading-links.mjs";
import { openRemoteWorkspace } from "../src/entries/remote-workspace.mjs";
import { createWebServer } from "../src/entries/web-server.mjs";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";

const account = { bot: "bot", owner: "owner" };
const origin = "https://workbench.example";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const signInKey = Buffer.alloc(32, 3);
const day = 24 * 60 * 60_000;
const ticketFor = ({ url }) => new URL(url).hash.slice("#login=".length);
const oldScope = createHash("sha256").update(JSON.stringify([account.bot, account.owner, origin])).digest("hex");
const oldTicketSignature = (version, ...parts) => createHmac("sha256", signInKey)
  .update(JSON.stringify([version, oldScope, ...parts])).digest("hex");

test("complete external workspace requires a browser session and validates mutation origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-remote-"));
  const file = join(directory, "remote.sqlite");
  let time = 1000;
  const remote = openRemoteWorkspace({ file, account, origin, signInKey, now: () => time });
  const issuer = openRemoteWorkspace({ file, account, origin, signInKey, now: () => time });
  const readingLinks = createReadingLinks({ secret: "7".repeat(64), baseUrl: origin, permanent: true });
  const workbench = { listReadingNotes: () => [], listTasks: () => [], saveGoal: value => value };
  const pluginWorkspaces = [{ id: "sample", path: "/plugins/sample", title: "测试", pages: [{
    id: "review", title: "复盘", render: ({ searchParams }) => searchParams.has("date") ? "筛选结果" : "插件页面",
  }] }];
  const server = createWebServer({ dataDirectory: directory, workbench, readingLinks, readingOnly: true, remoteWorkspace: remote, pluginWorkspaces });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (path, init) => fetch(base + path, { redirect: "manual", ...init });
    const exchange = (fields, headers = { Origin: origin }) => request("/session/login", {
      method: "POST", headers, body: new URLSearchParams(fields),
    });
    const login = (code, headers) => exchange({ code }, headers);

    const signInPage = await (await request("/")).text();
    assert.match(signInPage, /工作台登录/);
    assert.match(signInPage, /<script type="module" src="\/session\/sign-in\.js">/);
    const requestModule = await request("/workspace-request.js");
    assert.equal(requestModule.status, 200);
    assert.match(await requestModule.text(), /skip_zrok_interstitial/);
    const library = new URL(readingLinks.libraryUrl());
    assert.match(await (await request(library.pathname + library.search)).text(), /打开完整工作台/);
    assert.equal((await request("/api/tasks" + library.search, { headers: { skip_zrok_interstitial: "1" } })).status, 401);
    assert.equal((await request("/styles.css")).status, 401);
    assert.equal((await request("/plugins/anything")).status, 401);

    let code = issuer.issueSignIn().code;
    assert.equal((await login(code, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await login(code, {})).status, 403);
    assert.equal((await login(code, { Origin: origin, "Sec-Fetch-Site": "cross-site" })).status, 403);
    const signedIn = await login(code);
    assert.equal(signedIn.status, 303);
    const setCookie = signedIn.headers.get("set-cookie");
    assert.match(setCookie, /^__Host-workbench-session=[a-f0-9]{64}; Path=\/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax$/);
    const cookie = setCookie.split(";", 1)[0];
    assert.equal((await login(code)).status, 401);
    assert.match(await (await request("/", { headers: { Cookie: cookie } })).text(), /视频工作台/);
    assert.equal((await request("/api/tasks", { headers: { Cookie: cookie } })).status, 200);
    const setup = await request("/api/workbench/plugins", { headers: { Cookie: cookie } });
    const { frameBase } = await setup.json();
    const frame = frameBase + "/plugins/sample/pages/review";
    const selection = await request(frame + "?date=2026-12-02");
    assert.equal(await selection.text(), "筛选结果");
    assert.equal(selection.headers.get("referrer-policy"), "no-referrer");
    assert.equal((await request(frameBase + "/api/tasks")).status, 401);
    assert.equal((await request(frame, { method: "POST", headers: { Origin: origin } })).status, 401);
    const save = headers => request("/api/goals", { method: "POST", headers, body: '{"title":"测试"}' });
    assert.equal((await save({ Cookie: cookie, Origin: "https://evil.example" })).status, 403);
    assert.equal((await save({ Cookie: cookie, Origin: origin })).status, 201);
    const sendAttachment = (headers, search = "") => request("/api/wechat/conversation/attachment" + search, {
      method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Wechat-Message-Id": "a".repeat(32),
        "X-Wechat-Attachment-Source": "file", "X-Wechat-Filename": encodeURIComponent("合成.txt"), ...headers },
      body: Buffer.from("synthetic attachment"),
    });
    assert.equal((await sendAttachment({ Origin: origin })).status, 401);
    assert.equal((await sendAttachment({ Cookie: cookie, Origin: "https://evil.example" })).status, 403);
    assert.equal((await sendAttachment({ Cookie: cookie, Origin: origin }, "?owner=other")).status, 400);
    assert.equal((await sendAttachment({ Cookie: cookie, Origin: origin })).status, 409); // No bound recipient database.
    const signedOut = await request("/session/logout", { method: "POST", headers: { Cookie: cookie, Origin: origin } });
    assert.equal(signedOut.status, 303);
    assert.match(signedOut.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal((await request("/api/tasks", { headers: { Cookie: cookie } })).status, 401);
    assert.equal((await request(frame)).status, 401);

    code = issuer.issueSignIn().code;
    time += 10 * 60_000;
    assert.equal((await login(code)).status, 401);
    const limited = issuer.issueSignIn();
    code = limited.code;
    const wrong = code === "12345678" ? "87654321" : "12345678";
    for (let attempt = 0; attempt < 7; attempt++) assert.equal((await login(wrong)).status, 401);
    assert.equal((await login(code)).status, 401);
    assert.equal((await exchange({ ticket: ticketFor(limited) })).status, 303);

    const firstIssuedAt = time;
    const first = issuer.issueSignIn();
    assert.equal((await login(first.code)).status, 303);
    assert.equal((await login(first.code)).status, 401);
    time += 1000;
    const second = issuer.issueSignIn();
    assert.match(await (await request("/session/open")).text(), /\/session\/sign-in\.js/);
    assert.equal((await request("/api/tasks")).status, 401);

    const ticket = ticketFor(first);
    assert.match(ticket, /^[A-Za-z0-9_-]{21}[AQgw]$/);
    assert.equal(new URL(first.url).pathname, "/session/open");
    assert.equal((await exchange({ ticket }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await exchange({ ticket }, {})).status, 403);
    assert.equal((await exchange({ ticket }, { Origin: origin, "Sec-Fetch-Site": "cross-site" })).status, 403);
    const wrongTicket = (ticket.startsWith("A") ? "B" : "A") + ticket.slice(1);
    for (const malformed of [
      ticket + ".extra", ticket.slice(0, -1) + "!", wrongTicket,
    ]) {
      assert.equal((await exchange({ ticket: malformed })).status, 401);
    }
    const expires = String(firstIssuedAt + day);
    const nonce = "2".repeat(32);
    const oldSignature = oldTicketSignature("workspace-sign-in-v2", expires, nonce);
    const oldReusable = [expires, nonce, oldSignature].join(".");
    assert.equal((await exchange({ ticket: oldReusable })).status, 303);
    assert.equal((await exchange({ ticket: oldReusable })).status, 303);
    assert.equal((await exchange({ ticket: [Number(expires) + day, nonce, oldSignature].join(".") })).status, 401);

    const browserOne = await exchange({ ticket });
    const browserTwo = await exchange({ ticket });
    assert.equal(browserOne.status, 303);
    assert.equal(browserTwo.status, 303);
    const oneCookie = browserOne.headers.get("set-cookie").split(";", 1)[0];
    const twoCookie = browserTwo.headers.get("set-cookie").split(";", 1)[0];
    assert.notEqual(oneCookie, twoCookie);
    for (const session of [oneCookie, twoCookie]) {
      assert.equal((await request("/api/tasks", { headers: { Cookie: session } })).status, 200);
    }
    assert.equal((await request("/session/logout", { method: "POST", headers: { Cookie: oneCookie, Origin: origin } })).status, 303);
    assert.equal((await request("/api/tasks", { headers: { Cookie: oneCookie } })).status, 401);
    assert.equal((await request("/api/tasks", { headers: { Cookie: twoCookie } })).status, 200);
    assert.equal((await exchange({ ticket })).status, 303);

    const secondTicket = ticketFor(second);
    assert.equal((await exchange({ ticket: secondTicket })).status, 303);
    assert.equal((await login(second.code)).status, 303);
    assert.equal((await login(second.code)).status, 401);

    time = firstIssuedAt + day - 1;
    assert.equal((await exchange({ ticket })).status, 303);
    time = firstIssuedAt + day;
    assert.equal((await exchange({ ticket })).status, 401);
    assert.equal((await exchange({ ticket: oldReusable })).status, 401);
    assert.equal((await request("/api/tasks", { headers: { Cookie: twoCookie } })).status, 200);
    const later = await exchange({ ticket: secondTicket });
    assert.equal(later.status, 303);
    const laterCookie = later.headers.get("set-cookie").split(";", 1)[0];
    time += 30 * day;
    assert.equal((await request("/api/tasks", { headers: { Cookie: laterCookie } })).status, 401);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    remote.close();
    issuer.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("permanent sign-in requires both credentials and limits guesses without expiring the link", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-permanent-"));
  const file = join(directory, "remote.sqlite");
  let time = 1000;
  const settings = { file, account, origin, signInKey, now: () => time };
  const issuer = openRemoteWorkspace(settings);
  const code = "987654";
  const ticketFrom = url => new URL(url).hash.slice("#permanent=".length);
  assert.throws(() => issuer.issuePermanentSignIn("12345678"), /六位数字/);
  const url = issuer.issuePermanentSignIn(code);
  assert.equal(new URL(url).pathname, "/session/open");
  const ticket = ticketFrom(url);
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  const remote = openRemoteWorkspace(settings);
  const server = createWebServer({
    workbench: { listTasks: () => [] }, dataDirectory: directory, readingOnly: true, remoteWorkspace: remote,
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    remote.close();
    issuer.close();
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const exchange = (fields, headers = { Origin: origin }) => fetch(base + "/session/login", {
    method: "POST", headers, body: new URLSearchParams(fields), redirect: "manual",
  });

  assert.equal((await exchange({ ticket })).status, 401);
  assert.equal((await exchange({ code })).status, 401);
  assert.equal((await exchange({ ticket, code }, { Origin: "https://other.example" })).status, 403);
  assert.equal((await exchange({ ticket: "B".repeat(43), code })).status, 401);
  for (let count = 0; count < 7; count++) {
    assert.equal((await exchange({ ticket, code: "111111" })).status, 401);
  }
  assert.equal((await exchange({ ticket, code })).status, 401);
  assert.equal((await exchange({ code: issuer.issueSignIn().code })).status, 303);
  time += 10 * 60_000;
  assert.equal((await exchange({ ticket, code })).status, 303);

  time += 365 * day;
  const login = await exchange({ ticket, code });
  assert.equal(login.status, 303);
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  assert.equal((await fetch(base + "/api/tasks", { headers: { Cookie: cookie } })).status, 200);

  const replacement = ticketFrom(issuer.issuePermanentSignIn(code));
  assert.equal((await exchange({ ticket, code })).status, 401);
  assert.equal((await exchange({ ticket: replacement, code })).status, 303);
  assert.equal(issuer.revokePermanentSignIn(), true);
  assert.equal((await exchange({ ticket: replacement, code })).status, 401);
});

test("only the owner session that opened an opted-in form can submit it to that page", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-owner-form-"));
  const remote = openRemoteWorkspace({ file:join(directory, "remote.sqlite"), account, origin, signInKey });
  const received = [];
  function page(id, remoteForm) {
    return { id, title:id, remoteForm, liveRegions: id !== "settings", multipartForm: id === "alerts", render:({formAction}) => formAction?.token || "只读",
      submit:({form}) => {
        received.push([...form]);
        return new URLSearchParams({saved:id});
      } };
  }
  const pluginWorkspaces = [{id:"sample",path:"/plugins/sample",title:"合成插件",
    pages:[page("alerts",true), page("settings",true), page("journal",false)]}];
  const server = createWebServer({workbench:{},dataDirectory:directory,readingOnly:true,remoteWorkspace:remote,pluginWorkspaces});
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    remote.close();
    await rm(directory, {recursive:true,force:true});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, init) => fetch(base + path,{redirect:"manual", ...init});
  const login = async () => {
    const response = await request("/session/login",{method:"POST",headers:{Origin:origin},
      body:new URLSearchParams({code:remote.issueSignIn().code})});
    assert.equal(response.status,303);
    return response.headers.get("set-cookie").split(";",1)[0];
  };
  const cookie = await login();
  const other = await login();
  const get = (path, session) => request(path,{headers:session ? {Cookie:session} : {}});
  const save = (path, token, headers) => request(path,{method:"POST",headers,
    body:new URLSearchParams({_workbench_form:token,operation:"新增"})});
  const upload = (path, token, headers) => {
    const body = new FormData();
    body.set("_workbench_form", token);
    body.set("sample", new File(["synthetic"], "sample.txt"));
    return request(path, { method:"POST", headers, body });
  };
  const owner = {Cookie:cookie,Origin:origin};
  const menu = await (await get("/api/workbench/plugins",cookie)).json();
  assert.deepEqual(menu.plugins[0].pages,[
    {id:"alerts",title:"alerts",remoteForm:true,liveRegions:true}, {id:"settings",title:"settings",remoteForm:true}, {id:"journal",title:"journal"},
  ]);
  const path = "/api/plugins/sample/pages/alerts";
  const frame = menu.frameBase + "/plugins/sample/pages/alerts";
  const edit = await get(path,cookie);
  assert.equal(edit.status,200);
  const token = await edit.text();
  assert.match(token,/^\d{13}\.[a-f0-9]{64}$/u);
  assert.equal(edit.headers.get("referrer-policy"),"same-origin");
  const policies = edit.headers.get("content-security-policy").split("; ");
  assert.ok(policies.includes("default-src 'none'"));
  assert.ok(policies.includes("form-action " + origin + path));
  assert.ok(policies.includes("sandbox allow-same-origin allow-forms allow-top-navigation-by-user-activation"));
  for (const session of [undefined,cookie]) {
    const read = await get(frame,session);
    assert.equal(await read.text(),"只读");
    assert.doesNotMatch(read.headers.get("content-security-policy"),/allow-same-origin/u);
    assert.equal(read.headers.get("referrer-policy"),"no-referrer");
  }
  assert.equal((await get(path)).status,401);
  assert.equal((await save(path,token,{Origin:origin})).status,401);
  assert.equal((await save(frame,token,owner)).status,404);
  assert.equal((await get("/api/plugins/sample/pages/journal",cookie)).status,200);
  assert.equal(await (await get("/api/plugins/sample/pages/journal",cookie)).text(),"只读");
  assert.equal((await save("/api/plugins/sample/pages/journal",token,owner)).status,404);
  assert.equal((await save("/api/plugins/sample/pages/settings",token,owner)).status,403);
  assert.equal((await save(path,"invalid",owner)).status,403);
  assert.equal((await save(path,token,{Cookie:other,Origin:origin})).status,403);
  assert.equal((await upload(path,token,{Origin:origin})).status,401);
  assert.equal((await upload(path,token,{Cookie:other,Origin:origin})).status,403);
  for (const headers of [{Cookie:cookie},{Cookie:cookie,Origin:"null"},
    {Cookie:cookie,Origin:"https://external.example"},{...owner,"Sec-Fetch-Site":"cross-site"}]) {
    assert.equal((await save(path,token,headers)).status,403);
  }
  assert.deepEqual(received,[]);
  const result = await save(path,token,owner);
  assert.equal(result.status,303);
  assert.equal(result.headers.get("location"),path+"?saved=alerts");
  assert.deepEqual(received,[[["operation","新增"]]]);
  assert.equal((await upload(path,token,owner)).status,303);
  assert.equal(received[1][0][0], "sample");
  assert.equal(await received[1][0][1].text(), "synthetic");
  await request("/session/logout",{method:"POST",headers:owner});
  assert.equal((await save(path,token,owner)).status,401);
  assert.equal((await save(path,token,{Cookie:other,Origin:origin})).status,403);
  assert.equal(received.length,2);
});

test("compact login links are stored by digest and scoped to the current binding, origin and key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-compact-sign-in-"));
  const file = join(directory, "remote.sqlite");
  const opened = [];
  function open(options) {
    const remote = openRemoteWorkspace({ file, account, origin, signInKey, now: () => 1000, ...options });
    opened.push(remote);
    return remote;
  }
  try {
    const issuer = open();
    const first = ticketFor(issuer.issueSignIn());
    const second = ticketFor(issuer.issueSignIn());
    assert.notEqual(first, second);
    const inspector = new DatabaseSync(file, { readOnly: true });
    try {
      const records = inspector.prepare("SELECT digest,expires FROM sign_in_links").all();
      assert.equal(records.length, 2);
      for (const row of records) {
        assert.match(row.digest, /^[a-f0-9]{64}$/);
        assert.equal(row.expires, 1000 + day);
      }
      const { salt, digest, expires } = inspector.prepare("SELECT salt,digest,expires FROM sign_in_codes WHERE scope=?").get(oldScope);
      const oldCodeTicket = oldTicketSignature("workspace-sign-in-v1", salt, digest, expires);
      assert.ok(open().redeemSignIn({ ticket: oldCodeTicket }));
      assert.equal(open().redeemSignIn({ ticket: oldCodeTicket }), undefined);
    } finally { inspector.close(); }
    assert.ok(open().redeemSignIn({ ticket: first }));
    assert.ok(open().redeemSignIn({ ticket: second }));
    for (const options of [
      { account: { ...account, owner: "another-owner" } },
      { account: { ...account, bot: "another-bot" } },
      { origin: "https://another.example" },
      { signInKey: Buffer.alloc(32, 4) },
    ]) assert.equal(open(options).redeemSignIn({ ticket: first }), undefined);
  } finally {
    for (const remote of opened) remote.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("only a direct message from the bound owner issues a login link and delivery scrubs credentials", async () => {
  const db = new DatabaseSync(":memory:");
  const messages = [];
  let issued = 0;
  const receiver = createReceiver({
    db, account, workbench: {}, transport: { send: async text => messages.push(text) },
    remoteWorkspace: { issueSignIn: () => {
      issued++;
      return { url: origin + "/session/open#login=" + "2".repeat(21) + "A", code: "12345678" };
    } },
  });
  const message = (message_id, from_user_id, extra = {}) => ({
    message_id, from_user_id, message_type: 1, to_user_id: account.bot, context_token: "test-context",
    item_list: [{ type: 1, text_item: { text: "工作台登录" } }], ...extra,
  });
  try {
    receiver.accept({ msgs: [message(id, "other"), message(2, "owner", { group_id: "group" }),
      message(3, "owner", { forward_msg: {} }), message(4, "owner"), message(4, "owner")] });
    assert.equal(await receiver.processOne(undefined, "control"), true);
    assert.equal(await receiver.processOne(undefined, "control"), false);
    assert.equal(issued, 1);
    assert.equal(await receiver.deliverOne(), true);
    assert.match(messages[0], /\/session\/open#login=2{21}A/);
    assert.match(messages[0], /24\s*小时|一天|1\s*天/);
    assert.match(messages[0], /12345678/);
    assert.equal(db.prepare("SELECT body FROM outbox WHERE id LIKE 'workspace-code:%'").get().body, "");
    assert.equal(db.prepare("SELECT count(*) AS total FROM conversation_turns").get().total, 0);
    assert.doesNotMatch(db.prepare("SELECT result FROM inbox WHERE kind='workspace-login'").get().result, /12345678/);
  } finally { db.close(); }
});
