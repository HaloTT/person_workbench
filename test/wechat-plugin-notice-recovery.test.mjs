import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createReceiver } from "../src/entries/wechat/receiver.mjs";
import { pluginNoticeKey } from "../src/entries/wechat/outbox.mjs";

const account = { owner: "synthetic-owner", bot: "synthetic-bot" };
const image = { mimeType: "image/png", bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64") };
const inbound = (id, token, extra = {}) => ({
  message_type: 1, message_id: id, from_user_id: account.owner, to_user_id: account.bot, context_token: token,
  item_list: [{ type: 1, text_item: { text: "合成问候" } }], ...extra,
});

function setup(t, transport, db = new DatabaseSync(":memory:")) {
  t.after(() => db.close());
  const open = () => createReceiver({ db, account, workbench: {}, transport, dataDirectory: "." });
  const receiver = open();
  receiver.accept({ msgs: [inbound("first", "original-context")] });
  const key = pluginNoticeKey("example", "chart");
  const view = () => db.prepare("SELECT state,attempts,image_resume_until FROM outbox WHERE id=?").get(key);
  return { db, receiver, open, key, view };
}

test("a conversation reply goes ahead of queued finance alerts and their image stages", async t => {
  const sent = [];
  const { db, receiver } = setup(t, {
    async send(text) { sent.push(text); },
    async sendImage() { sent.push("行情图片"); },
  });
  receiver.notify("finance",{id:"old-alert",text:"行情正文",image,imageFirst:true});
  db.prepare("INSERT INTO outbox(id,body) VALUES(?,?)").run("reply:1","本次会话回复");
  await receiver.deliverOne();
  assert.deepEqual(sent,["本次会话回复"]);
  await receiver.deliverOne();
  await receiver.deliverOne();
  assert.deepEqual(sent,["本次会话回复","行情图片","行情正文"]);
});

test("image-first notices wait for image confirmation, then resume text only after restart", async t => {
  const phases = [];
  const { receiver, open, view } = setup(t, {
    async sendImage({clientId}) {
      phases.push(["image",clientId]);
      if (phases.length === 1) throw Object.assign(new Error("synthetic rejection"),{apiCode:-9});
    },
    async send(_, context, clientId) {
      phases.push(["text",clientId]);
      if (phases.length === 3) throw Object.assign(new Error("synthetic rejection"),{apiCode:-9});
    },
  });
  assert.equal(receiver.notify("example",{id:"chart",text:"图文样例",image,imageFirst:true}).status,"queued");
  await receiver.deliverOne();
  assert.equal(view().state,"waiting_plugin_image");
  receiver.accept({msgs:[inbound("fresh-image","image-context")]});
  await receiver.deliverOne();
  assert.equal(view().state,"pending");
  const restarted = open();
  await restarted.deliverOne();
  assert.equal(view().state,"waiting_plugin_text");
  restarted.accept({msgs:[inbound("fresh-text","text-context")]});
  await restarted.deliverOne();
  assert.equal(view().state,"sent");
  assert.deepEqual(phases.map(([phase])=>phase),["image","image","text","text"]);
  assert.equal(phases[0][1],phases[1][1]);
  assert.equal(phases[2][1],phases[3][1]);
  assert.notEqual(phases[0][1],phases[2][1]);
});

test("expired plugin notices discard pending text and images without allowing duplicate delivery", async t => {
  const sent = [];
  const { db, receiver, view } = setup(t, {
    async send(body) { sent.push(body); },
    async sendImage() { assert.fail("an expired image was sent"); },
  });
  const receipt = receiver.notify("example", { id:"chart", text:"当天行情", image, expiresAt:Date.now()+60_000 });
  assert.equal(receipt.status,"queued");
  await receiver.deliverOne();
  assert.equal(view().state,"pending_image");
  db.prepare("UPDATE outbox SET expires_at=1 WHERE id=?").run(pluginNoticeKey("example","chart"));
  receiver.notify("example", { id:"late", text:"过期正文", expiresAt:1 });
  await receiver.deliverOne();
  assert.equal(view().state,"expired");
  assert.equal(db.prepare("SELECT state FROM outbox WHERE id=?").get(pluginNoticeKey("example","late")).state,"expired");
  assert.deepEqual(sent,["当天行情"]);
  assert.equal(receiver.notify("example", { id:"chart", text:"重复提醒" }).status,"duplicate");
});

test("an API rejection resumes the original text and image IDs only after a new owner message with context", async t => {
  const texts = [], pictures = [];
  const { receiver, open, view } = setup(t, {
    async send(body, context, id) {
      texts.push({ body, context, id });
      if (texts.length === 1) throw Object.assign(new Error("synthetic rejection"), { apiCode: -9 });
    },
    async sendImage(request) { pictures.push(request); },
  });
  receiver.notify("example", { id:"chart", text:"合成图文", image });
  await receiver.deliverOne();
  assert.equal(view().state, "waiting_plugin_text");
  const until = view().image_resume_until;
  const resumed = open();
  resumed.accept({ msgs: [inbound("first", "replayed-context"), inbound("other", "x", {from_user_id:"someone"}),
    inbound("group", "x", {group_id:"chat"}), inbound("wrong-bot", "x", {to_user_id:"not-ours"}),
    inbound("empty", ""), inbound("invalid", " \n")] });
  assert.equal(await resumed.deliverOne(), false);
  resumed.accept({ msgs:[inbound("new", "fresh-context")] });
  assert.equal(view().attempts, 0);
  assert.equal(view().image_resume_until, until);
  await resumed.deliverOne();
  await resumed.deliverOne();
  assert.equal(view().state, "sent");
  assert.equal(texts[1].id, texts[0].id);
  assert.equal(texts[1].context, "fresh-context");
  assert.equal(pictures.length, 1);
  assert.notEqual(pictures[0].clientId, texts[0].id);
});

test("an exhausted image stage remains paused across restart and only the image retries", async t => {
  let bodies = 0;
  const pictures = [];
  const { db, receiver, open, key, view } = setup(t, {
    async send() { bodies++; },
    async sendImage({ bytes, context, clientId }) {
      pictures.push({ context, clientId });
      assert.deepEqual(Buffer.from(bytes), image.bytes);
      if (pictures.length < 4) throw new Error("synthetic upload failure");
    },
  });
  receiver.notify("example", {id:"chart", text:"合成图文", image});
  await receiver.deliverOne();
  for (let attempt = 1; attempt <= 3; attempt++) {
    db.prepare("UPDATE outbox SET next_try=0 WHERE id=?").run(key);
    await receiver.deliverOne();
  }
  assert.equal(view().state, "waiting_plugin_image");
  const resumed = open();
  assert.equal(await resumed.deliverOne(), false);
  resumed.accept({msgs:[inbound("new","fresh-context")]});
  assert.equal(view().state, "pending_image");
  await resumed.deliverOne();
  assert.equal(view().state, "sent");
  assert.equal(bodies, 1);
  assert.equal(pictures[3].context, "fresh-context");
  assert.equal(new Set(pictures.map(picture => picture.clientId)).size, 1);
});

test("an owner message received during a failing attempt can resume it; the window never extends", async t => {
  const sent = Promise.withResolvers();
  const { receiver, db, key, view } = setup(t, {
    async send() { await sent.promise; throw Object.assign(new Error("synthetic"), { apiCode: -9 }); },
  });
  receiver.notify("example", {id:"chart",text:"合成图文",image});
  const attempt = receiver.deliverOne();
  receiver.accept({msgs:[inbound("overlap","updated")]});
  sent.resolve();
  await attempt;
  assert.equal(view().state, "pending");
  const until = view().image_resume_until;
  await receiver.deliverOne();
  assert.equal(view().state, "waiting_plugin_text");
  assert.equal(view().image_resume_until, until);
  db.prepare("UPDATE outbox SET image_resume_until=? WHERE id=?").run(Date.now()-1000, key);
  receiver.accept({msgs:[inbound("late","newest")]});
  assert.equal(await receiver.deliverOne(), false);
});

test("legacy undelivered images and text-only notices stay paused after new inbound messages", async t => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE outbox(id TEXT PRIMARY KEY, body TEXT NOT NULL, note_id TEXT,
    state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER DEFAULT 0,next_try INTEGER DEFAULT 0,result_ticket INTEGER,image BLOB)`);
  const { receiver, key, view } = setup(t, {
    async send() { throw Object.assign(new Error("synthetic"), {apiCode:-9}); },
    async sendImage() { assert.fail("ambiguous historical stage must stay paused"); },
  },db);
  db.prepare("INSERT INTO outbox(id,body,image,state) VALUES(?,?,?,'undelivered')").run(key,"旧记录",image.bytes);
  const textOnly = pluginNoticeKey("example","text");
  receiver.notify("example", {id:"text",text:"纯文字"});
  await receiver.deliverOne();
  receiver.accept({msgs:[inbound("new","fresh")]});
  assert.equal(view().state,"undelivered");
  assert.equal(db.prepare("SELECT state FROM outbox WHERE id=?").get(textOnly).state,"undelivered");
  assert.equal(await receiver.deliverOne(),false);
});
