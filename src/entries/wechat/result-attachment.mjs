import { readFile, stat } from "node:fs/promises";
import { renderVideoNote } from "../../video-notes/render.mjs";

const embeddedVideoLimit = 8 * 1024 ** 2;

export async function buildResultAttachment(task, { readingUrl, upload } = {}) {
  const filename = "视频笔记-" + task.task_id.slice(0, 8) + ".html";
  if (task.source.platform !== "upload") {
    return { filename, bytes: await readFile(task.reading_path) };
  }

  const note = JSON.parse(await readFile(task.note_path, "utf8"));
  const renderOptions = { output: task.reading_path };
  if (readingUrl) {
    const page = new URL(readingUrl);
    const media = new URL("video", page);
    media.search = page.search;
    renderOptions.video = media.href;
  } else if (upload && /^video\/[a-z0-9.+-]+$/i.test(upload.type)) {
    const info = await stat(upload.path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info?.isFile() && info.size <= embeddedVideoLimit) {
      const bytes = await readFile(upload.path);
      if (bytes.length <= embeddedVideoLimit) renderOptions.embeddedVideo = { type: upload.type, bytes };
    }
  }
  const html = await renderVideoNote(note, renderOptions);
  return { filename, bytes: Buffer.from(html) };
}
