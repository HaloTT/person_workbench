import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { privateExcerpt } from "./workspace.mjs";

const request = /^(?:请|帮我|麻烦你|我想|我们|在微信里?)?\s*(?:继续|接着|接续|接上|回到|延续)(?:聊|讨论|一下|刚才|之前|昨天|上次|我在|在|的)*\s*(?:网页(?:版|端)?|电脑端)(?:上|里|的|那段|那个|那个叫|之前|刚才|AI|助手|会话|对话|聊天|主题|关于|\s|[:：])*/iu;
const unavailable = "没有找到可接续的网页问答。请用「继续网页对话《标题》」指定一段已完成的对话。";

// A handoff is a read of one selected conversation. Never open the chat service here:
// that would start workers, recover pending operations or change the original thread.
export function webHandoff(text, directory, settings) {
  const match = request.exec(text);
  if (!match) return;
  if (!settings.conversationHistory || !settings.conversation) return { error: "请先开启微信的日常对话与近期对话记忆。" };
  const selector = text.slice(match[0].length).trim();
  const quoted = /^[《「“"]([^》」”"]{1,100})[》」”"]/u.exec(selector);
  const title = (quoted?.[1] ?? selector.split(/[，,。？！?!：:\n]/u)[0]
    .replace(/(?:的)?(?:那段|那个)?(?:对话|会话|聊天|话题)(?:吧|聊)?$/u, "")).trim();
  if (!title || title.length > 100) return { error: unavailable };
  let db;
  try {
    db = new DatabaseSync(join(directory, "agent.sqlite"), { readOnly: true });
    const rows = db.prepare("SELECT id,title FROM chats WHERE instr(lower(title),lower(?)) ORDER BY updated DESC").all(title);
    const exact = rows.filter(item => item.title.toLowerCase() === title.toLowerCase());
    const candidates = exact.length ? exact : rows;
    if (!candidates.length) return { error: unavailable };
    const hidden = db.prepare("SELECT text FROM agent_memory WHERE shared=0").all();
    function safe(value, max) {
      if (!value || /登录码|工作台登录|备用码|验证码|密码|密钥|Bearer\s|github_pat_|\bsk-/iu.test(value)) return "";
      let clean = value;
      for (const row of hidden) clean = clean.replaceAll(row.text, "〔未共享内容〕");
      return privateExcerpt(clean, max);
    }
    if (candidates.length > 1) return { error: "有多段同名或相似的网页对话，请指定完整标题。重名时可先在网页改名。\n" +
      candidates.slice(0, 3).map(row => safe(row.title, 90)).filter(Boolean).join("、") };
    const [selected] = candidates;
    const turns = db.prepare("SELECT json_extract(question,'$.text') AS question,answer,sources FROM turns t " +
      "WHERE chat=? AND state='done' AND NOT EXISTS (SELECT 1 FROM agent_operations WHERE turn=t.id) " +
      "ORDER BY t.rowid DESC LIMIT 6").all(selected.id);
    const exchanges = turns.reverse().flatMap(row => {
      const sources = JSON.parse(row.sources ?? "[]");
      if (sources.some(item => item.title?.startsWith("插件 · ") && !settings.pluginTools ||
        item.href === "/#goals" && !settings.goalLookup ||
        /^\/(?:notes|transcripts|#wiki|#history)/u.test(item.href) && !settings.videoLookup)) return [];
      const question = safe(row.question, 1200);
      const answer = safe(row.answer, 2200);
      return question && answer ? [{ question, answer }] : [];
    });
    return exchanges.length ? { title: safe(selected.title, 100), exchanges } : { error: unavailable };
  } catch { return { error: unavailable }; }
  finally { db?.close(); }
}
