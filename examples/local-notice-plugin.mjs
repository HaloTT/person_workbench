import { readFile } from "node:fs/promises";

export async function start({ config, notify, readArchivedNote, publishReadingPage, registerWechatCommand, signal }) {
  registerWechatCommand?.({
    match: /^查看合成示例(?:状态|图片)[。？?]?$/u,
    async handle({text,signal}) {
      if (!text.includes("图片")) return "合成示例已启用。";
      const bytes = await readFile(new URL("./notice-chart.png", import.meta.url),{signal});
      return {images:[{filename:"合成图.png",mimeType:"image/png",bytes}]};
    },
  });
  if (config.readingPage && publishReadingPage) {
    const id = config.image ? "synthetic-reading-page-image" : "synthetic-reading-page";
    const url = await publishReadingPage({ id, html: '<!doctype html><meta charset="utf-8"><h1>插件合成阅读页</h1>' });
    signal.throwIfAborted();
    const image = config.image ? {
      mimeType: "image/png", bytes: await readFile(new URL("./notice-chart.png", import.meta.url)),
    } : undefined;
    await notify({ id, text: "【插件合成示例】\n" + url, image });
    return;
  }
  const note = config.taskId ? await readArchivedNote(config.taskId) : null;
  signal.throwIfAborted();
  await notify({
    id: "synthetic-example",
    text: "【插件合成示例】工作台已加载本机插件。" + (note ? "\n复盘标题：" + note.title : ""),
  });
}
