import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { receiveVideo } from "../video-upload.mjs";

// Wire formats: github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md
const apiOrigin = "https://ilinkai.weixin.qq.com";
const cdn = "https://novac2c.cdn.weixin.qq.com/c2c/download";
const cdnHost = /^(?:[a-z0-9-]+\.)*cdn\.weixin\.qq\.com$/;
const protocolVersion = "3.0.0";
const appHeaders = { "iLink-App-Id": "bot", "iLink-App-ClientVersion": String(3 << 16) };
export const maxMediaBytes = 100 * 1024 ** 2;
export const maxIncomingVideoMiB = 500;

function trustedUrl(value, hostPattern) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hostPattern.test(url.hostname)) {
    throw new Error("微信返回了不受信任的服务地址。");
  }
  return url;
}

function apiUrl(value) {
  return trustedUrl(value, /^ilink[a-z0-9-]*(?:\.[a-z0-9-]+)*\.weixin\.qq\.com$/).origin;
}

async function readJson(response, limit) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`微信请求失败（HTTP ${response.status}）。`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error("微信返回的数据超过上限。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"), (key, value, context) => {
    // Message IDs are uint64: converting through a JS Number can merge two distinct deliveries.
    if ((key === "message_id" || key === "seq") && typeof value === "number") {
      if (!context?.source && !Number.isSafeInteger(value)) throw new Error("当前 Node 无法无损读取微信消息编号。");
      return context?.source ?? String(value);
    }
    return value;
  });
}

async function call(fetcher, url, { body, token, signal, timeout = 40_000, responseLimit = 4 * 1024 ** 2 } = {}) {
  const headers = { ...appHeaders };
  if (body) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64");
  }
  if (token) headers.Authorization = "Bearer " + token;
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetcher(url, {
    method: body ? "POST" : "GET", headers, redirect: "error",
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  const data = await readJson(response, responseLimit);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("微信响应格式无效。");
  const code = [data.ret, data.errcode].find(n => n !== undefined && n !== 0);
  if (code !== undefined) {
    const error = new Error(`微信服务拒绝请求（${Number(code)}）。`);
    error.apiCode = Number(code);
    throw error;
  }
  return data;
}

export function validateAccount(account) {
  if (![account?.token, account?.owner, account?.bot].every(v => typeof v === "string" && !!v &&
      v.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(v))) throw new Error("微信本人账号绑定信息不完整。");
  return { token: account.token, owner: account.owner, bot: account.bot, origin: apiUrl(account.origin) };
}

export async function loginOwner({ displayQr, readPin, previous, signal, fetcher = fetch }) {
  const deadline = AbortSignal.timeout(8 * 60_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const qr = await call(fetcher, apiOrigin + "/ilink/bot/get_bot_qrcode?bot_type=3", {
    body: { local_token_list: previous ? [previous.token] : [] }, signal: stop,
  });
  if (![qr.qrcode, qr.qrcode_img_content].every(s => typeof s === "string" && s.length && s.length <= 4096)) {
    throw new Error("没有取得微信绑定二维码。");
  }
  await displayQr(qr.qrcode_img_content);
  let origin = apiOrigin;
  let pin;
  while (true) {
    stop.throwIfAborted();
    const url = new URL("/ilink/bot/get_qrcode_status", origin);
    url.searchParams.set("qrcode", qr.qrcode);
    if (pin) url.searchParams.set("verify_code", pin);
    let check;
    try { check = await call(fetcher, url, { signal: stop }); }
    catch (error) { if (error.name !== "TimeoutError" || stop.aborted) throw error; continue; }
    if (check.status === "confirmed") return validateAccount({
      token: check.bot_token, owner: check.ilink_user_id, bot: check.ilink_bot_id, origin: check.baseurl || apiOrigin,
    });
    if (check.status === "binded_redirect" && previous) return validateAccount(previous);
    if (typeof check.status === "string" && check.status.includes("need_verifycode")) {
      pin = (await readPin()).trim();
      if (!/^\d{1,12}$/.test(pin)) throw new Error("请在电脑本机输入手机显示的数字。");
    } else if (check.status === "scaned_but_redirect") {
      origin = apiUrl("https://" + check.redirect_host);
    } else if (check.status === "scaned") {
      pin = undefined;
    } else if (check.status !== "wait") {
      throw new Error("微信绑定未完成或二维码已过期，请重新运行 login。");
    }
    await sleep(500, undefined, { signal: stop });
  }
}

export function validWechatFilename(filename) {
  return typeof filename === "string" && Boolean(filename.trim()) && Buffer.byteLength(filename) <= 255 &&
    !/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(filename) && !/^\.+$/.test(filename);
}

export function createIlink(account, { fetcher = fetch } = {}) {
  const { token, origin, owner } = validateAccount(account);
  const post = (method, body, signal, responseLimit) => call(fetcher, origin + "/ilink/bot/" + method, {
    token, signal, responseLimit, body: { ...body, base_info: { channel_version: protocolVersion, bot_agent: "PersonalWorkbench/0.1.0" } },
  });
  const sendItem = (item, context, clientId, signal) => post("sendmessage", { msg: {
    from_user_id: "", to_user_id: owner, client_id: clientId, context_token: context,
    message_type: 2, message_state: 2, item_list: [item],
  } }, signal, 64 * 1024);

  async function sendMedia({ bytes, filename, context, clientId, signal }, mediaType) {
    signal?.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxMediaBytes) {
      throw new Error("微信文件需要 1 字节至 100 MiB 的文件内容。");
    }
    if (mediaType === 3 && !validWechatFilename(filename)) {
      throw new Error("微信附件需要有效的单个文件名。");
    }
    if (typeof context !== "string" || !context || context.length > 8192 ||
        typeof clientId !== "string" || !clientId || clientId.length > 256) throw new Error("微信文件回复缺少有效会话或消息编号。");

    const key = randomBytes(16);
    const filekey = randomBytes(16).toString("hex");
    const rawsize = bytes.byteLength;
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const ticket = await post("getuploadurl", {
      filekey, media_type: mediaType, to_user_id: owner, rawsize,
      rawfilemd5: createHash("md5").update(bytes).digest("hex"), filesize: ciphertext.length,
      no_need_thumb: true, aeskey: key.toString("hex"),
    }, signal, 64 * 1024);

    let destination;
    if (typeof ticket.upload_full_url === "string" && ticket.upload_full_url.trim()) {
      destination = trustedUrl(ticket.upload_full_url, cdnHost);
      if (destination.pathname === "/" || destination.hash) throw new Error("微信附件上传地址无效。");
    } else {
      if (typeof ticket.upload_param !== "string" || !ticket.upload_param || ticket.upload_param.length > 16_384) {
        throw new Error("微信没有返回有效的上传授权。");
      }
      destination = new URL("upload", cdn);
      destination.searchParams.set("encrypted_query_param", ticket.upload_param);
      destination.searchParams.set("filekey", filekey);
    }
    const deadline = AbortSignal.timeout(120_000);
    const response = await fetcher(destination, {
      method: "POST", redirect: "error", headers: { "Content-Type": "application/octet-stream" },
      body: ciphertext, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    // The CDN returns the download ticket in a header. Never buffer its response body.
    const downloadParam = response.headers.get("x-encrypted-param");
    await response.body?.cancel().catch(() => {});
    if (response.status !== 200) throw new Error(`微信附件上传失败（HTTP ${response.status}）。`);
    if (!downloadParam || downloadParam.length > 16_384) throw new Error("微信附件缺少有效的上传回执。");
    const media = {
      encrypt_query_param: downloadParam,
      // The wire field is base64 of the 32 ASCII hex characters, not base64 of the raw key.
      aes_key: Buffer.from(key.toString("hex"), "ascii").toString("base64"), encrypt_type: 1,
    };
    const item = mediaType === 1
      ? { type: 2, image_item: { media, mid_size: ciphertext.length } }
      : { type: 4, file_item: { media, file_name: filename, len: String(rawsize) } };
    return sendItem(item, context, clientId, signal);
  }

  return {
    updates: (cursor, signal) => post("getupdates", { get_updates_buf: cursor }, signal),
    send: (text, context, clientId, signal) => sendItem({ type: 1, text_item: { text } }, context, clientId, signal),
    sendFile: attachment => sendMedia(attachment, 3),
    sendImage: attachment => sendMedia(attachment, 1),
    download: (item, directory, signal) => downloadMedia(item, directory, { signal, fetcher }),
  };
}

export class WechatMediaDownloadError extends Error {}

function downloadFailureDetail(error, deadline) {
  if (deadline.aborted) return "（下载超时）";
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && /^(?:E[A-Z0-9_]{2,35}|UND_ERR_[A-Z_]{2,32})$/u.test(code)
    ? `（${code}）` : "";
}

export async function downloadMedia(item, directory, { signal, fetcher = fetch, maxBytes = maxIncomingVideoMiB * 1024 ** 2 } = {}) {
  const file = item.type === 4 ? item.file_item : item.type === 5 ? item.video_item : null;
  if (!file?.media) throw new WechatMediaDownloadError("微信附件缺少媒体信息。");
  if (file.len !== undefined) {
    const size = Number(file.len);
    if (!/^\d+$/u.test(String(file.len)) || !Number.isSafeInteger(size)) {
      throw new WechatMediaDownloadError("微信附件大小字段无效。");
    }
    if (size > maxBytes) throw new WechatMediaDownloadError(`微信附件大小超过限制（${size} 字节，上限 ${maxBytes} 字节）。`);
  }
  const data = file.media;
  const keyBytes = Buffer.from(String(data.aes_key ?? ""), "base64");
  const key = keyBytes.length === 32 && /^[\da-f]{32}$/i.test(keyBytes.toString("latin1"))
    ? Buffer.from(keyBytes.toString("latin1"), "hex") : keyBytes;
  if (key.length !== 16) throw new WechatMediaDownloadError("微信附件缺少可用的解密密钥。");
  let url;
  if (data.full_url) {
    try { url = trustedUrl(data.full_url, cdnHost); }
    catch { throw new WechatMediaDownloadError("微信附件下载地址无效或不受信任。"); }
  } else {
    if (typeof data.encrypt_query_param !== "string" || !data.encrypt_query_param.length) {
      throw new WechatMediaDownloadError("微信附件缺少下载地址。");
    }
    url = new URL(cdn);
    url.searchParams.set("encrypted_query_param", data.encrypt_query_param);
  }
  const deadline = AbortSignal.timeout(10 * 60_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response;
  try { response = await fetcher(url, { signal: stop, redirect: "error" }); }
  catch (error) {
    throw new WechatMediaDownloadError(`连接微信附件服务失败${downloadFailureDetail(error, deadline)}。`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new WechatMediaDownloadError(`微信附件服务返回 HTTP ${response.status}。`);
  }
  if (!response.body) throw new WechatMediaDownloadError(`微信附件服务返回 HTTP ${response.status}，响应没有文件内容。`);
  const encryptedLimit = maxBytes + 16;
  const contentLength = Number(response.headers.get("content-length"));
  if (contentLength > encryptedLimit) {
    await response.body.cancel().catch(() => {});
    throw new WechatMediaDownloadError(`微信附件超过大小上限（密文声明 ${contentLength} 字节，上限 ${encryptedLimit} 字节）。`);
  }
  async function* plaintext() {
    try {
      const decipher = createDecipheriv("aes-128-ecb", key, null);
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > encryptedLimit) {
          throw new WechatMediaDownloadError(`微信附件超过大小上限（已接收密文 ${bytes} 字节，上限 ${encryptedLimit} 字节）。`);
        }
        yield decipher.update(chunk);
      }
      yield decipher.final();
    } catch (error) {
      if (error instanceof WechatMediaDownloadError) throw error;
      throw new WechatMediaDownloadError(`读取或解密微信附件失败${downloadFailureDetail(error, deadline)}。`);
    }
  }
  const stream = Readable.from(plaintext());
  stream.headers = { "content-type": "application/octet-stream" };
  if (file.len !== undefined) stream.headers["content-length"] = String(file.len);
  try {
    return await receiveVideo(stream, { directory, name: item.type === 4 ? file.file_name : "微信视频.mp4", maxBytes });
  } catch (error) {
    if (error instanceof WechatMediaDownloadError) throw error;
    const reason = {
      400: "微信视频文件名、大小或完整性校验失败",
      413: "解密后的微信视频超过大小上限",
      415: "微信视频文件格式校验失败",
    }[error?.statusCode] ?? "保存微信视频附件到本机失败";
    throw new WechatMediaDownloadError(`${reason}${downloadFailureDetail(error, deadline)}。`);
  } finally {
    stream.destroy();
    if (!response.body.locked) await response.body.cancel().catch(() => {});
  }
}
