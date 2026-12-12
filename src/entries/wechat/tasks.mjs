import { createHash } from "node:crypto";
import { needsNewPlan } from "./development-jobs.mjs";
import { failedDeliveries, hasDeliveryJournal, retryDelivery } from "./notifications.mjs";

export function deliveryVersion(account, id, seq) {
  return createHash("sha256").update(JSON.stringify([account.bot, account.owner, id, seq])).digest("hex");
}

function deliveryTitle(id) {
  if (id.startsWith("plugin:")) {
    try { return JSON.parse(id.slice("plugin:".length)).join(" · "); }
    catch { return "旧插件通知"; }
  }
  if (id.startsWith("manual:")) return "手动消息 " + id.slice(-8);
  if (id.startsWith("web-upload:")) return "上传笔记 " + id.slice(-8);
  const ticket = /:(\d+)$/u.exec(id)?.[1];
  if (!ticket) return "历史消息";
  const label = id.startsWith("workspace-code:") ? "工作台登录" : id.startsWith("received:") ? "受理回执" : "回复";
  return label + " #" + ticket;
}

export function wechatTasks(db, account, visibleText) {
  if (!hasDeliveryJournal(db)) return { available: false, items: [] };
  const items = [];
  const plans = db.prepare(`SELECT p.ticket,i.result,a.time,o.state,o.queued_at FROM development_plans p
    JOIN inbox i ON i.ticket=p.ticket LEFT JOIN outbox o ON o.id='reply:' || p.ticket
    LEFT JOIN conversation_activity a ON a.ticket=p.ticket AND a.type='incoming'
    WHERE p.assistant_ticket IS NULL AND p.cancelled=0`).all();
  for (const plan of plans) {
    const id = String(plan.ticket);
    const ready = plan.state === "sent";
    const description = visibleText(plan.result).replace(/^开发方案 #\d+\n/u, "").replace(/\n回复「确认方案 #\d+」[^\n]*$/u, "");
    items.push({ kind: "plan", id, title: "待确认的开发方案 #" + id,
      detail: description + (ready ? "" : "\n等待微信确认收到方案后，才能开始开发。"),
      time: plan.queued_at ?? plan.time, action: ready ? "确认方案 #" + id : "查看方案",
      commands: [...(ready ? ["确认方案 #" + id] : []), "取消方案 #" + id] });
  }
  const paused = db.prepare(`SELECT d.* FROM development_runs d
    JOIN inbox i ON i.ticket=d.ticket WHERE i.kind='assistant' AND i.state='assistant_paused'`).all();
  for (const task of paused) {
    const id = String(task.ticket);
    const blocked = needsNewPlan(task);
    items.push({ kind: "paused", id, title: "已暂停的助手任务 #" + id,
      detail: visibleText([task.stage, task.reason, blocked && "请在本人微信重新提出开发请求。"].filter(Boolean).join("\n")),
      time: task.progressed, action: blocked ? "查看原因" : "继续开发任务 #" + id,
      commands: blocked ? [] : ["继续开发任务 #" + id] });
  }
  for (const item of failedDeliveries(db)) {
    const last = item.events.at(-1);
    items.push({ kind: "delivery", id: item.id, title: "微信发送暂停 · " + visibleText(deliveryTitle(item.id), 160),
      detail: item.reason, time: last?.time ?? item.queuedAt, action: item.retry ? "重试发送" : "查看原因",
      retry: item.retry, version: deliveryVersion(account, item.id, last?.seq) });
  }
  return { available: true, items: items.sort((a, b) => (b.time ?? 0) - (a.time ?? 0)) };
}

export function retryFailedDelivery(db, account, { id, version }) {
  if (!hasDeliveryJournal(db)) return false;
  const last = db.prepare("SELECT seq FROM delivery_events WHERE message_id=? ORDER BY seq DESC LIMIT 1").get(id);
  return Boolean(last && deliveryVersion(account, id, last.seq) === version && retryDelivery(db, id, last.seq));
}
