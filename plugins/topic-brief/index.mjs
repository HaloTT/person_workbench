import { setTimeout as wait } from "node:timers/promises";
import { openTopicBrief } from "./brief.mjs";

export function start({ config, signal, notify, registerWechatCommand }) {
  const brief = openTopicBrief(config, { notify });
  const stopped = new AbortController();
  const lifecycle = AbortSignal.any([signal, stopped.signal]);
  try {
    registerWechatCommand(brief.command);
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
