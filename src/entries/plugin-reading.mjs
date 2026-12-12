import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const pagesDirectory = dataDirectory => join(dataDirectory, "plugin-reading");
const maxBytes = 2 * 1024 * 1024;

function instancePageId(pluginId, id) {
  if (typeof pluginId !== "string" || !pluginId.trim() || typeof id !== "string" || !id.trim() || id.length > 200) {
    throw new Error("插件阅读页需要有效的插件和页面 ID。");
  }
  return createHash("sha256").update(JSON.stringify([pluginId, id])).digest("hex");
}

export async function readPublishedPage(dataDirectory, pluginId, id) {
  return readPluginReadingPage(dataDirectory, instancePageId(pluginId, id));
}

export async function publishPluginReadingPage({ dataDirectory, readingLinks, pluginId, id, html }) {
  if (typeof html !== "string" || !html.trim() || Buffer.byteLength(html) > maxBytes) {
    throw new Error("插件阅读页需要有效的页面 ID 和最多 2 MiB 的 HTML。");
  }
  const pageId = instancePageId(pluginId, id);
  const directory = pagesDirectory(dataDirectory);
  const destination = join(directory, pageId + ".html");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(temporary, html, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await link(temporary, destination).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await rm(temporary, { force: true });
  }
  return readingLinks.pluginPageUrl(pageId);
}

export function readPluginReadingPage(dataDirectory, pageId) {
  return readFile(join(pagesDirectory(dataDirectory), pageId + ".html"), "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}
