import { randomUUID } from "node:crypto";
import { openTopicBrief } from "./brief.mjs";
import { checkConfig } from "./selection.mjs";
import { renderHistory, renderSettings, renderBookmarks, renderAccessNotice } from "./views.mjs";

function draftFrom(form) {
  const names = form.getAll("sourceName");
  const urls = form.getAll("sourceUrl");
  const sources = Array.from({ length: Math.max(names.length, urls.length) }, (_, index) => ({
    name: (names[index] ?? "").trim(), url: (urls[index] ?? "").trim(),
  })).filter(source => source.name || source.url);
  const keywords = (form.get("keywords") ?? "").split(/[\r\n,，、]+/u).map(value => value.trim()).filter(Boolean);
  return { topic: form.get("topic") ?? "", keywords, sources, time: form.get("time") ?? "", limit: Number(form.get("limit")) };
}

async function goalsFrom(listGoals) {
  try { return await listGoals?.(); }
  catch { return undefined; }
}

function notificationFor(id, notificationStatus) {
  if (!id || !notificationStatus) return;
  try { return notificationStatus(id); }
  catch { return undefined; }
}

export function createWebWorkspace(host, { fetchFeed, clock = Date.now } = {}) {
  const { config, notificationStatus, scoreKnowledgeRelevance } = host;
  // The host redirects POST to GET. Keep unsaved drafts and notices out of URLs and the edition database.
  const responses = new Map();
  const open = () => openTopicBrief(config, { fetchFeed, scoreKnowledgeRelevance, notificationScope: host.notificationScope });
  const memory = config.stateFile === ":memory:" ? open() : null;
  function redirect(data, params = {}) {
    while (responses.size >= 12) responses.delete(responses.keys().next().value);
    const result = randomUUID();
    responses.set(result, { ...data, expires: Date.now() + 15 * 60_000 });
    return new URLSearchParams({ ...params, result });
  }

  function response(params) {
    if (!params.has("result")) return {};
    const data = responses.get(params.get("result"));
    if (data?.expires > Date.now()) return data;
    return { error: "临时结果已过期，请重新查看保存的内容或再试跑一次。" };
  }

  async function withBrief(action) {
    if (memory) return action(memory);
    const brief = open();
    try { return await action(brief); }
    finally { brief.close(); }
  }

  async function subscription(brief, { form }) {
    const draft = draftFrom(form);
    const revision = Number(form.get("revision"));
    const action = form.get("action");
    try {
      checkConfig(draft);
    } catch (error) {
      return redirect({ error: error.message, draft, revision });
    }
    if (new Set(draft.sources.map(source => source.name)).size !== draft.sources.length ||
        new Set(draft.sources.map(source => new URL(source.url).href)).size !== draft.sources.length) {
      return redirect({ error: "请为每个来源填写不同的名称和地址。", draft, revision });
    }
    if (action === "preview") {
      const now = clock();
      const preview = await brief.preview(draft, now, AbortSignal.timeout(20_000));
      return redirect({ preview, now, draft, revision });
    }
    if (action !== "save" || !form.has("revision") || !brief.configure(draft, revision)) {
      return redirect({ error: "订阅已更新，请核对最新设置后重新提交。" });
    }
    return redirect({ message: "订阅已保存。下次定时筛选会读取新设置，当天已出刊的内容保持不变。" });
  }

  async function feedback(brief, { form, listGoals }, saved = false) {
    const action = form.get("action");
    const day = form.get("day");
    const goal = form.get("goal");
    const key = form.get("key");
    const params = saved ? { goal: form.get("filter") ?? "" } :
      { day: day ?? "", page: form.get("page") ?? "1" };
    if (!saved && ["多看", "屏蔽", "恢复"].includes(action)) {
      const result = brief.updatePreference({ id: "web:" + randomUUID(), args: { action, keyword: form.get("keyword") } });
      return redirect(result.ok ? { message: result.text } : { error: result.text }, params);
    }
    if (saved && action !== "取消收藏") return redirect({ error: "请核对收藏操作。" });
    if (action === "收藏") {
      if (!goal) return redirect({ error: "请先选择一个收藏目标。" }, params);
      const goals = await goalsFrom(listGoals);
      if (!goals?.some(item => item.id === goal && item.active)) {
        return redirect({ error: "目标已暂停或暂不可用，请重新选择。" }, params);
      }
    }
    if (!day || !key || !brief.mark({ day, key, action, goal })) {
      return redirect({ error: "未找到可操作的条目，请重新打开本期。" }, params);
    }
    const messages = { 无关: "已标记无关，后续筛选将排除同一链接。", 漏选: "已记录漏选，可用「多看」提高相关条目的优先级。",
      清除标记: "已清除标记。", 收藏: "已收藏到目标，可在「目标收藏」查看。", 取消收藏: "已取消收藏。" };
    return redirect({ message: messages[action] }, params);
  }

  function page(id, title, render, submit) {
    return {
      id, title, remoteForm: true,
      render(request) {
        // The host only issues a form for the local workspace or the authenticated owner route.
        // A read-only frame must not load even a cached preview or a notification status.
        const { path, token } = request.formAction ?? {};
        if (typeof path !== "string" || !path.trim() || typeof token !== "string" || !token.trim()) return renderAccessNotice();
        return withBrief(brief => render(brief, { ...request, result: response(request.searchParams) }));
      },
      submit: request => withBrief(brief => submit(brief, request)),
    };
  }

  return { title: "主题晨报", pages: [
    page("history", "出刊历史", async (brief, context) => {
      const days = brief.days();
      const day = context.searchParams.get("day") || days[0];
      const edition = day ? brief.edition(day) : null;
      return renderHistory(context, { days, edition, held: brief.heldEditions(), preferences: brief.preferences(),
        goals: await goalsFrom(context.listGoals),
        notification: edition?.bindingIssue ? undefined : notificationFor(edition?.id, notificationStatus) });
    }, feedback),
    page("subscription", "订阅与试跑", (brief, context) =>
      renderSettings(context, brief.settings(), brief.preferences(), config.useWiki === true), subscription),
    page("saved", "目标收藏", async (brief, context) => {
      const filter = context.searchParams.get("goal") || "";
      return renderBookmarks(context, { filter, bookmarks: brief.bookmarks(filter), goals: await goalsFrom(context.listGoals) });
    }, (brief, context) => feedback(brief, context, true)),
  ] };
}
