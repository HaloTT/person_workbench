import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const validitySeconds = 3 * 24 * 60 * 60;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const secretPattern = /^[a-f0-9]{64}$/;
export const pluginReadingRoute = /^\/plugin-reading\/([a-f0-9]{64})\/$/u;
export const shortReadingRoute = /^\/s\/([A-Za-z0-9_-]{22})$/u;
const videoReadingRoute = /^\/results\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/$/u;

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
  const secret = await loadReadingLinkSecret(directory);
  const shortLinks = openShortReadingLinks(join(directory, "reading-short-links.sqlite"));
  try {
    return createReadingLinks({
      secret, shortLinks,
      baseUrl: env.WORKBENCH_WECHAT_PUBLIC_BASE_URL,
      permanent: env.WORKBENCH_WECHAT_PERMANENT_READING_LINKS === "1",
    });
  } catch (error) {
    shortLinks.close();
    throw error;
  }
}

function openShortReadingLinks(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS reading_short_links (
      digest TEXT PRIMARY KEY, target TEXT NOT NULL, expires INTEGER NOT NULL CHECK (expires >= 0)
    );
    CREATE INDEX IF NOT EXISTS reading_short_link_expiry ON reading_short_links(expires) WHERE expires > 0;
    CREATE TABLE IF NOT EXISTS reading_note_revocations (
      task_id TEXT PRIMARY KEY, generation TEXT NOT NULL
    );`);
  const current = db.prepare("SELECT generation FROM reading_note_revocations WHERE task_id = ?");
  const rotate = db.prepare(`INSERT INTO reading_note_revocations VALUES (?, ?)
    ON CONFLICT(task_id) DO UPDATE SET generation = excluded.generation`);
  const digest = code => createHash("sha256").update(code).digest("hex");
  const select = db.prepare("SELECT target FROM reading_short_links WHERE digest = ? AND (expires = 0 OR expires > ?)");
  const insert = db.prepare("INSERT OR IGNORE INTO reading_short_links(digest,target,expires) VALUES(?,?,?)");
  const prune = db.prepare("DELETE FROM reading_short_links WHERE expires > 0 AND expires <= ?");
  let lastPruned = 0;
  return {
    put(code, target, expires, now) {
      if (now - lastPruned >= 3600) {
        prune.run(now);
        lastPruned = now;
      }
      const key = digest(code);
      const existing = select.get(key, now);
      if (existing?.target === target) return;
      if (!existing && insert.run(key, target, expires).changes) return;
      if (select.get(key, now)?.target !== target) throw new Error("无法为此阅读页生成短链接。");
    },
    get: (code, now) => select.get(digest(code), now)?.target ?? null,
    generation: id => current.get(id)?.generation,
    rotate: (id, generation) => rotate.run(id, generation),
    close: () => db.close(),
  };
}

export function createReadingLinks({ secret, baseUrl, permanent = false, now = Date.now, shortLinks }) {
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
    const issued = timestamp();
    const expires = permanent ? "0" : String(issued + validitySeconds);
    url.searchParams.set("expires", expires);
    url.searchParams.set("signature", sign(`${scope}\n${id}\n${expires}`));
    if (shortLinks) {
      const code = createHmac("sha256", key).update(`reading-short-v1\n${base.origin}\n${scope}\n${id}\n${expires}`)
        .digest().subarray(0, 16).toString("base64url");
      shortLinks.put(code, url.pathname + url.search, Number(expires), issued);
      return new URL(`/s/${code}`, base).href;
    }
    return url.href;
  }

  function resolveShort(code) {
    if (!shortReadingRoute.test("/s/" + code)) return null;
    const target = shortLinks?.get(code, timestamp());
    if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) return null;
    const url = new URL(target, base);
    if (url.origin !== base.origin || url.hash ||
        !(videoReadingRoute.test(url.pathname) || pluginReadingRoute.test(url.pathname))) return null;
    return url.pathname + url.search;
  }

  function validSignature(scope, id, params) {
    const expires = params.get("expires");
    if (!/^\d{1,12}$/.test(expires ?? "") ||
        (!(permanent && expires === "0") && Number(expires) <= timestamp())) return false;
    return matches(params.get("signature"), sign(`${scope}\n${id}\n${expires}`));
  }

  // Both the web server and the WeChat receiver read the current generation on each use.
  // Keep the original signature and short code for never-revoked links.
  const rotations = new Map();
  const generation = id => shortLinks?.generation ? shortLinks.generation(id) : rotations.get(id);
  function noteScope(id) {
    const current = generation(id);
    return current ? "video-note:" + current : "video-note";
  }

  function revoke(taskId) {
    const id = taskId.toLowerCase();
    if (!taskIdPattern.test(id)) throw new Error("撤销分享需要有效的任务 ID。");
    const next = randomBytes(16).toString("hex");
    if (shortLinks?.rotate) shortLinks.rotate(id, next);
    else rotations.set(id, next);
  }

  function urlFor(taskId) {
    const id = taskId.toLowerCase();
    if (!taskIdPattern.test(id)) throw new Error("结果链接需要有效的任务 ID。");
    return signedUrl(`/results/${id}/`, noteScope(id), id);
  }

  function verify(taskId, params, readingId = taskId) {
    // An existing signature covers its original path. Once the actual note is
    // revoked, no historical alias may grant access, including to the video.
    return taskIdPattern.test(taskId) && taskIdPattern.test(readingId) &&
      validSignature(noteScope(taskId), taskId, params) &&
      (taskId === readingId || !generation(readingId));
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

  return { urlFor, verify, revoke, listed: id => !generation(id), libraryUrl, verifyLibrary, pluginPageUrl, verifyPluginPage,
    ...(shortLinks && { resolveShort, close: () => shortLinks.close?.() }) };
}
