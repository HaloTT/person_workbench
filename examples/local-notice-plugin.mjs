export async function start({ config, notify, readArchivedNote, publishReadingPage, signal }) {
  if (config.readingPage && publishReadingPage) {
    const id = "synthetic-reading-page";
    const url = await publishReadingPage({ id, html: '<!doctype html><meta charset="utf-8"><h1>插件合成阅读页</h1>' });
    signal.throwIfAborted();
    await notify({ id, text: "【插件合成示例】\n" + url });
    return;
  }
  const note = config.taskId ? await readArchivedNote(config.taskId) : null;
  signal.throwIfAborted();
  await notify({
    id: "synthetic-example",
    text: "【插件合成示例】工作台已加载本机插件。" + (note ? "\n复盘标题：" + note.title : ""),
  });
}
