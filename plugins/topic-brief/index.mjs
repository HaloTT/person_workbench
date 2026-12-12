import { setTimeout as wait } from "node:timers/promises";
import { openTopicBrief } from "./brief.mjs";
export { createWebWorkspace } from "./workspace.mjs";

export function start({ config, signal, notify, notificationScope, scoreKnowledgeRelevance, registerWechatCommand, registerWechatAgentTool }) {
  const brief = openTopicBrief(config, { notify, notificationScope, scoreKnowledgeRelevance });
  const stopped = new AbortController();
  const lifecycle = AbortSignal.any([signal, stopped.signal]);
  try {
    registerWechatCommand({ ...brief.command, conversationFallback: Boolean(registerWechatAgentTool) });
    registerWechatAgentTool?.({
      name: "preferences", description: "查看主题晨报的主题、关键词和目前的筛选偏好。",
      inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      handle: brief.readPreferences,
    });
    registerWechatAgentTool?.({
      name: "set-preference", effect: "write", description: "为下一期主题晨报调整一个关键词。多看增加关注，屏蔽过滤，恢复取消对该词的设置。",
      inputSchema: { type: "object", additionalProperties: false, required: ["action", "keyword"], properties: {
        action: { type: "string", enum: ["多看", "屏蔽", "恢复"] },
        keyword: { type: "string", minLength: 1, maxLength: 40 },
      } },
      handle: brief.updatePreference,
    });
  } catch (error) {
    brief.close();
    throw error;
  }
  async function poll() {
    while (!lifecycle.aborted) {
      let delay = 60_000;
      try {
        await brief.run(Date.now(), lifecycle);
      } catch {
        if (lifecycle.aborted) break;
        console.warn("主题晨报本轮未完成，15 分钟后重试。");
        delay = 15 * 60_000;
      }
      try { await wait(delay, undefined, { signal: lifecycle }); }
      catch (error) { if (!lifecycle.aborted) throw error; }
    }
  }
  const running = poll().finally(brief.close);
  return async () => { stopped.abort(); await running; };
}
