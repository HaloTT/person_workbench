import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createIlink, maxMediaBytes } from "../src/entries/wechat/ilink.mjs";

const account = { token: "test-token", bot: "bot@im.bot", owner: "owner@im.wechat", origin: "https://ilinkai.weixin.qq.com" };
const attachment = {
  bytes: Buffer.from("<!doctype html><meta charset=utf-8><title>视频笔记</title>"),
  filename: "视频笔记.html", context: "test-context", clientId: "file-outbox-1",
};

test("downloads a 164 MiB WeChat video and rejects an attachment larger than 500 MiB", async t => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-wechat-video-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = Buffer.alloc(16, 9);
  const size = 164 * 1024 ** 2;
  const media = { encrypt_query_param: "synthetic", aes_key: key.toString("base64") };
  let downloads = 0;
  const transport = createIlink(account, { fetcher: async () => {
    downloads++;
    async function* ciphertext() {
      const cipher = createCipheriv("aes-128-ecb", key, null);
      const chunk = Buffer.alloc(1024 ** 2);
      chunk.write("ftyp", 4);
      yield cipher.update(chunk);
      chunk.fill(0);
      for (let offset = chunk.length; offset < size; offset += chunk.length) {
        yield cipher.update(chunk);
      }
      yield cipher.final();
    }
    return new Response(Readable.toWeb(Readable.from(ciphertext())), {
      headers: { "content-length": String(size + 16) },
    });
  } });
  const video = { type: 5, video_item: { media, video_size: size + 16 } };
  const source = await transport.download(video, directory);
  assert.equal(source.size_bytes, size);
  assert.equal((await stat(source.localPath)).size, size);

  const file = { type: 4, file_item: { media, file_name: "录播.mp4", len: String(500 * 1024 ** 2 + 1) } };
  await assert.rejects(transport.download(file, directory), /附件大小超过限制/);
  assert.equal(downloads, 1);
});

for (const fullUrl of [true, false]) {
  test("a real FILE message round-trips the original HTML bytes using " + (fullUrl ? "the granted CDN URL" : "a CDN upload parameter"), async () => {
    const granted = "https://upload.cdn.weixin.qq.com/c2c/upload?ticket=signed";
    let upload;
    let ciphertext;
    let published;
    const fetcher = async (target, init) => {
      const url = new URL(target);
      assert.equal(init.redirect, "error");
      assert.equal(init.method, "POST");
      if (url.pathname === "/ilink/bot/getuploadurl") {
        assert.equal(init.headers.Authorization, "Bearer test-token");
        upload = JSON.parse(init.body);
        return Response.json(fullUrl ? { upload_full_url: granted, upload_param: "unused" } : { upload_param: "a +/b" });
      }
      if (url.pathname === "/ilink/bot/sendmessage") {
        assert.ok(ciphertext);
        published = JSON.parse(init.body).msg;
        return Response.json({ ret: 0, message_id: "555" });
      }
      assert.deepEqual(init.headers, { "Content-Type": "application/octet-stream" });
      if (fullUrl) assert.equal(url.href, granted);
      else {
        assert.equal(url.origin + url.pathname, "https://novac2c.cdn.weixin.qq.com/c2c/upload");
        assert.equal(url.searchParams.get("encrypted_query_param"), "a +/b");
        assert.equal(url.searchParams.get("filekey"), upload.filekey);
      }
      ciphertext = Buffer.from(init.body);
      return new Response("", { headers: { "x-encrypted-param": "download-ticket" } });
    };
    assert.equal((await createIlink(account, { fetcher }).sendFile(attachment)).message_id, "555");
    assert.equal(upload.media_type, 3);
    assert.equal(upload.to_user_id, account.owner);
    assert.equal(upload.rawsize, attachment.bytes.length);
    assert.equal(upload.rawfilemd5, createHash("md5").update(attachment.bytes).digest("hex"));
    assert.equal(upload.filesize, (Math.floor(attachment.bytes.length / 16) + 1) * 16);
    assert.equal(upload.filesize, ciphertext.length);
    assert.equal(upload.no_need_thumb, true);
    assert.match(upload.filekey, /^[a-f0-9]{32}$/);
    assert.match(upload.aeskey, /^[a-f0-9]{32}$/);
    assert.equal(published.to_user_id, account.owner);
    assert.equal(published.client_id, attachment.clientId);
    assert.equal(published.context_token, attachment.context);
    assert.equal(published.message_type, 2);
    assert.equal(published.message_state, 2);
    const file = published.item_list[0];
    assert.equal(published.item_list.length, 1);
    assert.equal(file.type, 4);
    assert.equal(file.file_item.file_name, attachment.filename);
    assert.equal(file.file_item.len, String(attachment.bytes.length));
    const media = file.file_item.media;
    assert.equal(media.encrypt_query_param, "download-ticket");
    assert.equal(media.encrypt_type, 1);
    assert.equal(Buffer.from(media.aes_key, "base64").toString("ascii"), upload.aeskey);
    const decrypt = createDecipheriv("aes-128-ecb", Buffer.from(upload.aeskey, "hex"), null);
    assert.deepEqual(Buffer.concat([decrypt.update(ciphertext), decrypt.final()]), attachment.bytes);
  });
}

test("no file publication follows an untrusted target, oversized control response, failed upload or absent CDN receipt", async () => {
  for (const responses of [
    [Response.json({ upload_full_url: "https://cdn.weixin.qq.com.evil.example/submit" })],
    [Response.json({ upload_full_url: "http://novac2c.cdn.weixin.qq.com/c2c/upload" })],
    [Response.json({ upload_full_url: "https://127.0.0.1/c2c/upload" })],
    [Response.json({ upload_full_url: "https://u:p@cdn.weixin.qq.com/upload" })],
    [Response.json({ upload_param: "a".repeat(17000) })],
    [Response.json({ ignored: "x".repeat(66000) })],
    [Response.json({ upload_param: "ok" }), new Response("", { status: 500, headers: { "x-encrypted-param": "bad" } })],
    [Response.json({ upload_param: "ok" }), new Response("")],
  ]) {
    const urls = [];
    const transport = createIlink(account, { fetcher: async target => { urls.push(String(target)); return responses.shift(); } });
    await assert.rejects(transport.sendFile(attachment));
    assert.ok(!urls.some(url => url.includes("sendmessage")));
    assert.ok(urls.every(url => ["ilinkai.weixin.qq.com", "novac2c.cdn.weixin.qq.com"].includes(new URL(url).hostname)));
  }
});

test("sendFile accepts bytes and a filename only and never reads local paths", async () => {
  let requests = 0;
  const transport = createIlink(account, { fetcher: async () => { requests++; throw new Error(); } });
  for (const bad of [
    { bytes: "E:/local/secret" }, { filename: "../secret.html" }, { filename: "nested\\secret.html" },
    { filename: "x\r\n.html" }, { filename: "文".repeat(90) + ".html" }, { bytes: Buffer.alloc(0) },
    { bytes: Buffer.allocUnsafe(maxMediaBytes + 1) }, { context: "" }, { clientId: "" }, { signal: AbortSignal.abort() },
  ]) await assert.rejects(transport.sendFile({ ...attachment, ...bad }));
  assert.equal(requests, 0);
});

test("a native IMAGE message points to the encrypted PNG with the ciphertext size", async () => {
  const bytes = await readFile(new URL("../examples/notice-chart.png", import.meta.url));
  let upload;
  let ciphertext;
  let message;
  const fetcher = async (target, request) => {
    switch (new URL(target).pathname) {
      case "/ilink/bot/getuploadurl":
        upload = JSON.parse(request.body);
        return Response.json({ upload_param: "synthetic" });
      case "/c2c/upload":
        ciphertext = Buffer.from(request.body);
        return new Response(null, { headers: { "x-encrypted-param": "png-receipt" } });
      case "/ilink/bot/sendmessage":
        message = JSON.parse(request.body).msg;
        return Response.json({ ret: 0 });
      default: throw new Error("unexpected endpoint");
    }
  };
  await createIlink(account, { fetcher }).sendImage({ bytes, clientId: "chart", context: "context" });
  assert.equal(upload.media_type, 1);
  assert.equal(upload.to_user_id, account.owner);
  assert.equal(upload.rawsize, bytes.length);
  assert.equal(upload.no_need_thumb, true);
  const media = { encrypt_query_param: "png-receipt", aes_key: Buffer.from(upload.aeskey, "ascii").toString("base64"), encrypt_type: 1 };
  assert.deepEqual(message.item_list, [{ type: 2, image_item: { media, mid_size: ciphertext.length } }]);
  assert.equal(message.context_token, "context");
  assert.equal(message.client_id, "chart");
  const decipher = createDecipheriv("aes-128-ecb", Buffer.from(upload.aeskey, "hex"), null);
  assert.deepEqual(Buffer.concat([decipher.update(ciphertext), decipher.final()]), bytes);
});
