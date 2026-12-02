import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const validitySeconds = 3 * 24 * 60 * 60;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const secretPattern = /^[a-f0-9]{64}$/;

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

export function createReadingLinks({ secret, baseUrl, now = Date.now }) {
  if (!secretPattern.test(secret)) throw new Error("结果链接密钥格式无效。");
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("结果页地址需要是独立的 HTTPS 站点源地址。");
  }
  const key = Buffer.from(secret, "hex");
  const timestamp = () => Math.floor(now() / 1000);
  const sign = (taskId, expires) => createHmac("sha256", key)
    .update(`video-note\n${taskId}\n${expires}`).digest("hex");

  function urlFor(taskId) {
    const canonicalId = taskId.toLowerCase();
    if (!taskIdPattern.test(canonicalId)) throw new Error("结果链接需要有效的任务 ID。");
    const url = new URL(`/results/${canonicalId}/`, base);
    const expires = String(timestamp() + validitySeconds);
    url.searchParams.set("expires", expires);
    url.searchParams.set("signature", sign(canonicalId, expires));
    return url.href;
  }

  function verify(taskId, params) {
    const expires = params.get("expires");
    const signature = params.get("signature");
    if (!taskIdPattern.test(taskId) || !/^\d{1,12}$/.test(expires ?? "") ||
        !secretPattern.test(signature ?? "") || Number(expires) <= timestamp()) return false;
    return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(sign(taskId, expires), "hex"));
  }

  function videoUrl(taskId, params) {
    const url = new URL(`/results/${taskId}/video`, base);
    for (const name of ["expires", "signature"]) url.searchParams.set(name, params.get(name));
    return url.href;
  }

  return { urlFor, verify, videoUrl };
}
