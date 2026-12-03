export async function buildResultAttachment(task, renderReadingPage) {
  const filename = "视频笔记-" + task.task_id.slice(0, 8) + ".html";
  const html = await renderReadingPage(task.task_id, { refreshPlayback: true });
  if (!html) throw new Error("阅读页尚未生成。");
  return { filename, bytes: Buffer.from(html, "utf8") };
}
