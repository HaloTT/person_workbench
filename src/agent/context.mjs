import { createHash } from "node:crypto";

function reject(message) { throw Object.assign(new Error(message), { statusCode: 400 }); }

export function createAgentContext({ db, workbench, plugins }) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_grants (plugin TEXT PRIMARY KEY, version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS agent_saved_answers (turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE)`);

  function catalog() {
    const tools = plugins?.list() ?? [];
    const groups = Map.groupBy(tools, item => item.plugin);
    const grants = new Map(db.prepare("SELECT * FROM agent_grants").all().map(row => [row.plugin, row.version]));
    const online = [...groups].map(([plugin, items]) => {
      const version = createHash("sha256").update(JSON.stringify(items.map(t => [t.id, t.version]).sort())).digest("hex");
      return { plugin, version, enabled: grants.get(plugin) === version, items };
    });
    const offline = [...grants].filter(([plugin]) => !groups.has(plugin)).map(([plugin, version]) =>
      ({ plugin, version, enabled: true, offline: true, items: [] }));
    return online.concat(offline);
  }
  function grant(value) {
    if (!value || typeof value.plugin !== "string" || typeof value.enabled !== "boolean") reject("请先选择插件。");
    const item = catalog().find(row => row.plugin === value.plugin);
    if (!value.enabled) db.prepare("DELETE FROM agent_grants WHERE plugin=?").run(value.plugin);
    else if (item && !item.offline && item.version === value.version) {
      db.prepare("INSERT OR REPLACE INTO agent_grants VALUES(?,?)").run(item.plugin, item.version);
    } else reject("插件版本已变更或已离线，请刷新。");
  }
  const authorized = {
    list: () => catalog().filter(row => row.enabled).flatMap(row => row.items),
    execute(request) {
      if (!authorized.list().some(tool => tool.id === request.tool.id && tool.version === request.tool.version)) {
        reject("请重新授权此插件。");
      }
      return plugins.execute(request);
    }
  };
  function records(refs) {
    const extra = [];
    for (const { type, id } of refs) {
      if (type === "chat") {
        const row = db.prepare("SELECT title FROM chats WHERE id=?").get(id);
        if (!row) reject("所选对话已删除，请移除引用。");
        const turns = db.prepare(`SELECT question,answer FROM turns WHERE chat=? AND state='done'
          ORDER BY rowid DESC LIMIT 4`).all(id);
        const text = turns.reverse().map(row => JSON.parse(row.question).text.slice(0, 500) + "\n" + row.answer.slice(0, 1000)).join("\n");
        extra.push({ title: "对话 · " + row.title, text });
      }
      if (type === "wiki") {
        let page;
        try { page = workbench.agentWikiPage(id); } catch { reject("知识页已不可用，请重新选择。"); }
        const text = [page.summary, ...page.points.map(p => p.text), ...page.questions.map(q => q.question + "\n" + q.answer)]
          .filter(Boolean).join("\n").slice(0, 6000);
        extra.push({ title: page.name, href: "/#wiki/page/" + encodeURIComponent(page.name), text });
      }
      if (type === "plugin" && !catalog().some(row => row.enabled && !row.offline && row.plugin === id)) {
        reject("请检查插件是否在线，并在工具中授权。");
      }
    }
    return extra;
  }

  function saveAnswer(chat, turn) {
    if (typeof turn !== "string") reject("请选择要保存的回答。");
    const row = db.prepare("SELECT * FROM turns WHERE chat=? AND id=? AND state='done'").get(chat, turn);
    if (!row || !workbench.rememberKnowledgeAnswer) reject("无法保存这条回答。");
    if (db.prepare("SELECT 1 FROM agent_saved_answers WHERE turn=?").get(turn)) return;
    const refs = [];
    for (const source of JSON.parse(row.sources) ?? []) {
      const note = /^\/notes\/([a-f0-9-]{36})\/#t=/i.exec(source.href);
      const wiki = /^\/#wiki\/source\/(ext-[a-f0-9]{64})\/(\d+)\/(\d+)$/.exec(source.href);
      if (note) refs.push({ task_id: note[1], start: source.start, end: source.end });
      if (wiki) refs.push({ task_id: wiki[1], start: Number(wiki[2]), end: Number(wiki[3]) });
    }
    if (!refs.length) reject("只能保存有可核实片段或原文出处的问答。");
    try {
      workbench.rememberKnowledgeAnswer({ channel: "agent", messageId: turn, question: JSON.parse(row.question).text,
        answer: row.answer, related: [], refs });
    } catch { reject("引用已失效或内容不符合知识库要求，请先核对来源和问答长度。"); }
    db.prepare("INSERT INTO agent_saved_answers VALUES(?)").run(turn);
  }
  const saved = db.prepare("SELECT 1 FROM agent_saved_answers WHERE turn=?");
  return {
    records, grant, authorized, saveAnswer, saved: id => Boolean(saved.get(id)),
    catalog: () => catalog().map(({ items, ...info }) => ({ ...info, tools: items.map(t => ({ name: t.title || t.id, effect: t.effect })) }))
  };
}
