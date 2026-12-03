import { readFile } from "node:fs/promises";

export async function buildResultAttachment(task) {
  const filename = "视频笔记-" + task.task_id.slice(0, 8) + ".html";
  return { filename, bytes: await readFile(task.reading_path) };
}
