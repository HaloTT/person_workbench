import { createHash } from "node:crypto";

function version(tool) {
  return createHash("sha256").update(JSON.stringify([tool.id, tool.identity, tool.title,
    tool.description, tool.effect, tool.inputSchema, tool.confirmation])).digest("hex");
}

export function requiresConfirmation(tool, text, args) {
  if (tool.effect !== "write") return false;
  const sensitive = /删除|删掉|移除|清空|撤销|取消|注销|覆盖|替换|授权|公开|发布|付款|支付|转账|密码|密钥|凭据|全部关闭|下单|交易|delete|remove|cancel|reset|purge|transfer|revoke|overwrite|disable|secret|password/iu;
  if (tool.confirmation || sensitive.test([text, tool.id, tool.title, JSON.stringify(args)].join(" "))) return true;
  // Unknown intents stay reviewable. A model's tool choice alone does not count as consent.
  return !/提醒我|通知我|给我.{0,12}提醒|帮我.{0,16}(?:设|加|建|记)|(?:设|建|加|开)(?:置|个|一条|一下|个新)?(?:.{0,24})提醒|加入|添加|新增|新建|创建|订阅|开启|启用|记录|保存|记下|改成|改为|调整为|更新为/u.test(text);
}

export function createWechatConfirmations(db) {
  db.exec("CREATE TABLE IF NOT EXISTS wechat_confirmations (" +
    "ticket INTEGER PRIMARY KEY, tool TEXT NOT NULL, version TEXT NOT NULL, args TEXT NOT NULL, " +
    "expires INTEGER NOT NULL, decision INTEGER UNIQUE)");
  const pending = db.prepare("SELECT c.*,o.state AS delivery FROM wechat_confirmations c " +
    "LEFT JOIN outbox o ON o.id='reply:' || c.ticket WHERE c.ticket=?");

  function propose(ticket, tool, args) {
    db.prepare("DELETE FROM wechat_confirmations WHERE expires<=?").run(Date.now());
    db.prepare("INSERT OR IGNORE INTO wechat_confirmations(ticket,tool,version,args,expires) VALUES(?,?,?,?,?)")
      .run(ticket, tool.id, version(tool), JSON.stringify(args), Date.now() + 30 * 60_000);
    const saved = pending.get(ticket);
    if (saved.version !== version(tool) || saved.args !== JSON.stringify(args)) return "拟执行内容已变化，请重新提出要求。";
    return "尚未执行「" + tool.title + "」。确认后会修改插件数据。\n" + tool.description.slice(0, 240) +
      "\n操作参数 " + saved.args + "\n30 分钟内回复「确认操作 #" + ticket + "」或「取消操作 #" + ticket + "」。";
  }

  function decide({ ticket, cancel }, receipt, tools, settings) {
    const row = pending.get(ticket);
    if (!row || row.delivery !== "sent" || row.expires <= Date.now() || row.decision && row.decision !== receipt) {
      return { text: "没有可确认的操作，可能已处理或过期。请先核对回执。" };
    }
    const forget = () => db.prepare("DELETE FROM wechat_confirmations WHERE ticket=?").run(ticket);
    if (cancel) { forget(); return { text: "已取消操作 #" + ticket + "。" }; }
    const tool = tools.get(row.tool);
    if (!settings?.conversation || !settings.pluginTools || !tool || tool.effect !== "write" ||
        tool.lifecycle.aborted || version(tool) !== row.version) {
      forget();
      return { text: "权限或工具已变更，操作未执行。请重新核对。" };
    }
    const args = tool.parseArgs(JSON.parse(row.args));
    if (!args) { forget(); return { text: "参数已失效，请重新提出要求。" }; }
    const claimed = db.prepare("UPDATE wechat_confirmations SET decision=? WHERE ticket=? AND (decision IS NULL OR decision=?)")
      .run(receipt, ticket, receipt);
    if (!claimed.changes) return { text: "该操作已处理，请先核对回执。" };
    return { call: { action: "agent_tool", effect: "write", toolId: tool.id, args }, forget };
  }
  return { propose, decide };
}
