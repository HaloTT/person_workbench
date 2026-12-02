export async function start({ config, notify, readArchivedNote, signal }) {
  const note = config.taskId ? await readArchivedNote(config.taskId) : null;
  signal.throwIfAborted();
  await notify({
    id: "synthetic-example",
    text: "【插件合成示例】工作台已加载本机插件。" + (note ? "\n复盘标题：" + note.title : ""),
  });
}
