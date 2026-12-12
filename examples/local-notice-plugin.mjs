import { readFile } from "node:fs/promises";

function exampleId(config) {
  return config.image ? "synthetic-reading-page-image" : "synthetic-reading-page";
}

export async function start({ config, notify, readArchivedNote, publishReadingPage, registerWechatCommand, registerWechatAgentTool, signal }) {
  async function exampleImage({ signal }) {
    const bytes = await readFile(new URL("./notice-chart.png", import.meta.url),{signal});
    return {images:[{filename:"合成图.png",mimeType:"image/png",bytes}]};
  }
  registerWechatCommand?.({
    match: /^查看合成示例(?:状态|图片)[。？?]?$/u,
    conversationFallback: Boolean(registerWechatAgentTool),
    async handle({text,signal}) {
      if (!text.includes("图片")) return "合成示例已启用。";
      return exampleImage({signal});
    },
  });
  registerWechatAgentTool?.({
    name:"example", title:"合成示例状态与图片", description:"查看合成示例的状态，或发送合成示例图。",
    inputSchema: { type: "object", properties: { view: { type: "string", enum: ["status", "image"] } },
      required: ["view"], additionalProperties: false },
    handle: request => request.args.view === "image" ? exampleImage(request) : "合成示例已启用。",
  });
  if (config.readingPage && publishReadingPage) {
    const id = exampleId(config);
    const url = await publishReadingPage({ id, html: '<!doctype html><meta charset="utf-8"><h1>插件合成阅读页</h1>' });
    signal.throwIfAborted();
    const image = config.image ? {
      mimeType: "image/png", bytes: await readFile(new URL("./notice-chart.png", import.meta.url)),
    } : undefined;
    await notify({ id, text: "【插件合成示例】\n" + url, image, triggeredAt: Date.now() });
    return;
  }
  const note = config.taskId ? await readArchivedNote(config.taskId) : null;
  signal.throwIfAborted();
  await notify({
    id: "synthetic-example",
    triggeredAt: Date.now(),
    text: "【插件合成示例】工作台已加载本机插件。" + (note ? "\n复盘标题：" + note.title : ""),
  });
}

export function createWebWorkspace({ config, notificationStatus, readPublishedPage }) {
  const id = config.readingPage ? exampleId(config) : "synthetic-example";
  function statusText() {
    const states = { sent: "微信已确认发送", queued: "已入队", paused: "已暂停", expired: "已过期" };
    return states[notificationStatus?.(id)?.status] ?? "通知状态未知";
  }
  return {
    title: "合成示例",
    widgets: [{
      id: "notice", title: "示例通知", page: "status", description: "查看最近一次合成通知的发送状态",
      defaultWidth: 1, defaultHeight: 1, filterLabel: "通知关键词",
      load({ filter }) {
        const item = { title: "合成通知", detail: statusText() };
        return { items: [item].filter(row => (row.title + row.detail).includes(filter)) };
      },
    }],
    pages: [{ id: "status", title: "通知状态", async render() {
      let archive = config.readingPage ? "归档未知" : "未请求归档";
      if (config.readingPage && readPublishedPage) {
        try { archive = await readPublishedPage(id) ? "已归档" : "未找到原稿"; }
        catch { archive = "归档读取失败"; }
      }
      return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<h1>合成示例</h1><p>' + statusText() + '</p><p>' + archive + '</p>';
    } }],
  };
}
