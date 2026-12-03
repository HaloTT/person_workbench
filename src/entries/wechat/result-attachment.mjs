import { readFile } from "node:fs/promises";
import { applyReadingAppearance } from "../../video-notes/render.mjs";

export async function buildResultAttachment(task) {
  const filename = "视频笔记-" + task.task_id.slice(0, 8) + ".html";
  const html = await readFile(task.reading_path, "utf8");
  return { filename, bytes: Buffer.from(applyReadingAppearance(html), "utf8") };
}
