import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const validitySeconds = 3 * 24 * 60 * 60;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const secretPattern = /^[a-f0-9]{64}$/;
export const pluginReadingRoute = /^\/plugin-reading\/([a-f0-9]{64})\/$/u;

export async function loadReadingLinkSecret(directory) {
  await mkdir(directory, { recursive: true });
  const destination = join(directory, "reading-link-key");
  let secret = await readFile(destination, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (secret === null) {
    const temporary = destination + "." + randomBytes(8).toString("hex") + ".tmp";
    try {
      await writeFile(temporary, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
      await link(temporary, destination).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      secret = await readFile(destination, "utf8");
    } finally {
      await rm(temporary, { force: true });
    }
  }
  if (!secretPattern.test(secret)) throw new Error("结果链接密钥格式无效。");
  return secret;
}

export async function configureReadingLinks(directory, env = process.env) {
  if (!env.WORKBENCH_WECHAT_PUBLIC_BASE_URL) return;
  return createReadingLinks({
    secret: await loadReadingLinkSecret(directory),
    baseUrl: env.WORKBENCH_WECHAT_PUBLIC_BASE_URL,
    permanent: env.WORKBENCH_WECHAT_PERMANENT_READING_LINKS === "1",
  });
}

export function createReadingLinks({ secret, baseUrl, permanent = false, now = Date.now }) {
  if (!secretPattern.test(secret)) throw new Error("结果链接密钥格式无效。");
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("结果页地址需要是独立的 HTTPS 站点源地址。");
  }
  const key = Buffer.from(secret, "hex");
  const timestamp = () => Math.floor(now() / 1000);
  const sign = value => createHmac("sha256", key).update(value).digest("hex");
  const librarySignature = sign("video-note-library");
  const matches = (actual, expected) => secretPattern.test(actual ?? "") &&
    timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));

  function signedUrl(path, scope, id) {
    const url = new URL(path, base);
    const expires = permanent ? "0" : String(timestamp() + validitySeconds);
    url.searchParams.set("expires", expires);
    url.searchParams.set("signature", sign(`${scope}\n${id}\n${expires}`));
    return url.href;
  }

  function validSignature(scope, id, params) {
    const expires = params.get("expires");
    if (!/^\d{1,12}$/.test(expires ?? "") ||
        (!(permanent && expires === "0") && Number(expires) <= timestamp())) return false;
    return matches(params.get("signature"), sign(`${scope}\n${id}\n${expires}`));
  }

  function urlFor(taskId) {
    const id = taskId.toLowerCase();
    if (!taskIdPattern.test(id)) throw new Error("结果链接需要有效的任务 ID。");
    return signedUrl(`/results/${id}/`, "video-note", id);
  }

  function verify(taskId, params) {
    return taskIdPattern.test(taskId) && validSignature("video-note", taskId, params);
  }

  function videoUrl(taskId, params) {
    const url = new URL(`/results/${taskId}/video`, base);
    for (const name of ["expires", "signature"]) url.searchParams.set(name, params.get(name));
    return url.href;
  }

  function libraryUrl(page = 1) {
    if (!permanent) return;
    const url = new URL("/results/", base);
    url.searchParams.set("signature", librarySignature);
    if (page > 1) url.searchParams.set("page", String(page));
    return url.href;
  }

  function verifyLibrary(params) {
    return permanent && matches(params.get("signature"), librarySignature);
  }

  function pluginPageUrl(id) {
    if (!secretPattern.test(id)) throw new Error("插件阅读页标识无效。");
    return signedUrl(`/plugin-reading/${id}/`, "plugin-reading", id);
  }

  function verifyPluginPage(id, params) {
    return secretPattern.test(id) && validSignature("plugin-reading", id, params);
  }

  return { urlFor, verify, videoUrl, libraryUrl, verifyLibrary, pluginPageUrl, verifyPluginPage };
}
