import { createHash } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { extractShareUrl } from "../../submissions/douyin.mjs";
import { startConfiguredPlugins } from "../local-plugins.mjs";
import { instructions, interpretWechatMessage } from "./conversation.mjs";
import { createIlink } from "./ilink.mjs";
import { createWechatOutbox, wechatReceiverDatabasePath } from "./outbox.mjs";
import { buildResultAttachment } from "./result-attachment.mjs";
import { assistantRequest, runAssistantTask } from "./assistant.mjs";

function actions(message) {
  const result = [];
  const plainText = [];
  const items = Array.isArray(message.item_list) ? message.item_list : [];
  for (const item of items.slice(0, 32)) {
    if (item?.type === 4 || item?.type === 5) {
      result.push({ kind: "media", item });
    } else if (item?.type === 1 && typeof item.text_item?.text === "string") {
      const text = item.text_item.text.trim();
      const query = /^(?:查(?:结果|进度)|进度|结果)(?:\s*#?(\d{1,14}))?$/.exec(text);
      const assistantQuery = /^(?:查(?:助手|开发)任务(?:进度)?|(?:助手|开发)任务进度)(?:\s*#?(\d{1,14}))?$/.exec(text);
      if (assistantQuery) result.push({ kind: "assistant-query", ticket: Number(assistantQuery[1]) || null });
      else if (query) result.push({ kind: "query", ticket: Number(query[1]) || null });
      else {
        try { result.push({ kind: "url", url: extractShareUrl(text.slice(0, 32_768)) }); }
        catch { if (text) plainText.push(text); }
      }
    }
  }
  if (result.length) return result; // Captions accompanying a supported submission aren't separate requests.
  const text = plainText.join("\n");
  if (!text) return [{ kind: "help" }];
  const direct = items.length === 1 && items[0]?.type === 1 && ![message, items[0], items[0].text_item]
    .some(item => item?.ref_msg || item?.quoted_item || item?.forward_msg);
  const job = direct ? assistantRequest(text) : null;
  return [job ?? { kind: "conversation", text: text.slice(0, 3000) }];
}

export function createReceiver({ db, account, workbench, transport, dataDirectory, urlFor,
  readResult = buildResultAttachment, generate, runAssistant = runAssistantTask }) {
  const { enqueue: queue, notify } = createWechatOutbox(db);
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(
      ticket INTEGER PRIMARY KEY, message_key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
      payload TEXT, state TEXT NOT NULL DEFAULT 'new', task TEXT, result TEXT, next_check INTEGER NOT NULL DEFAULT 0,
      summary_started INTEGER NOT NULL DEFAULT 0
    );`);
  if (!db.prepare("PRAGMA table_info(inbox)").all().some(column => column.name === "summary_started")) {
    db.exec("ALTER TABLE inbox ADD COLUMN summary_started INTEGER NOT NULL DEFAULT 0");
  }
  const recovering = new Set(db.prepare("SELECT task FROM inbox WHERE state='tracking' AND task IS NOT NULL").all().map(row => row.task));
  const getMeta = key => db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value ?? "";
  const setMeta = (key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(key, value);
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function accept(batch) {
    if (batch.msgs !== undefined && !Array.isArray(batch.msgs)) throw new Error("微信返回的收件列表无效。");
    if (batch.get_updates_buf !== undefined && typeof batch.get_updates_buf !== "string") throw new Error("微信返回的游标无效。");
    transaction(() => {
      for (const message of batch.msgs || []) {
        if (!message || message.message_type !== 1 || message.group_id || message.from_user_id !== account.owner ||
            (message.to_user_id && message.to_user_id !== account.bot)) continue;
        const id = message.message_id ?? message.client_id ?? message.seq;
        if (!["string", "number"].includes(typeof id) || !String(id).length || String(id).length > 256) continue;
        for (const [index, action] of actions(message).entries()) {
          const key = JSON.stringify([String(id), index]);
          const row = db.prepare("INSERT OR IGNORE INTO inbox(message_key,kind,payload) VALUES(?,?,?)")
            .run(key, action.kind, JSON.stringify(action));
          if (!row.changes) continue;
          if (typeof message.context_token === "string" && message.context_token.length <= 8192 && message.context_token) {
            setMeta("context", message.context_token);
          }
          if (["url", "media"].includes(action.kind)) {
            const ticket = Number(row.lastInsertRowid);
            queue("received:" + ticket, `已收到投递 #${ticket}。我会在这次会话里回复结果；也可发“查结果 ${ticket}”。`);
          } else if (action.kind === "assistant") {
            const ticket = Number(row.lastInsertRowid);
            queue("received:" + ticket, `已接下助手任务 #${ticket}。处理后会在这里回复，也可发“查助手任务 ${ticket}”。`);
          }
        }
      }
      if (batch.get_updates_buf) setMeta("cursor", batch.get_updates_buf);
    });
  }

  function finish(row, body, noteId = null, success = true) {
    transaction(() => {
      db.prepare("UPDATE inbox SET state=?,payload=NULL,result=? WHERE ticket=?").run(success ? "done" : "failed", body, row.ticket);
      queue("reply:" + row.ticket, body, noteId);
    });
  }

  // Work may have modified the repository before an interruption. Never replay that task automatically.
  for (const row of db.prepare("SELECT ticket FROM inbox WHERE kind='assistant' AND state='assistant_running'").all()) {
    finish(row, `助手任务 #${row.ticket} 因本机服务重启而中断。如果是开发任务，请先查看仓库中的已有改动。`, null, false);
  }

  function assistantStatus(request, before) {
    const row = request
      ? db.prepare("SELECT ticket,state,result FROM inbox WHERE ticket=? AND kind='assistant'").get(request)
      : db.prepare("SELECT ticket,state,result FROM inbox WHERE ticket<? AND kind='assistant' ORDER BY ticket DESC LIMIT 1").get(before);
    if (!row) return null;
    return row.result || `助手任务 #${row.ticket} ${row.state === "assistant_running" ? "正在处理" : "已排队"}。`;
  }

  async function processAssistant(row, signal) {
    // Claim before invoking Codex so replays and parallel status queries cannot rerun side effects.
    const claimed = db.prepare("UPDATE inbox SET state='assistant_running' WHERE ticket=? AND state='new'").run(row.ticket);
    if (!claimed.changes) return;
    let action;
    try {
      action = JSON.parse(row.payload);
      const answer = await runAssistant(action, { signal, dataDirectory, ticket: row.ticket });
      if (typeof answer !== "string" || !answer.trim()) throw new Error("Empty assistant output");
      finish(row, `助手任务 #${row.ticket}\n${answer.trim().slice(0, 3000)}`);
    } catch (error) {
      if (signal?.aborted) throw error;
      const detail = action?.mode === "development" ? "请先查看任务输出目录，再决定如何继续。" : "可以稍后重新发送。";
      finish(row, `助手任务 #${row.ticket} 未能完成。${detail}`, null, false);
    }
  }

  async function processOne(signal, lane = "all") {
    const kinds = { control: "AND kind IN ('query','assistant-query','help')", video: "AND kind IN ('url','media')",
      conversation: "AND kind='conversation'", assistant: "AND kind='assistant'" }[lane] || "";
    const row = db.prepare(`SELECT * FROM inbox WHERE (state='new' OR (state='tracking' AND next_check<=?)) ${kinds} ORDER BY next_check,ticket LIMIT 1`).get(Date.now());
    if (!row) return false;
    if (row.kind === "assistant") { await processAssistant(row, signal); return true; }
    if (row.kind === "assistant-query") {
      finish(row, assistantStatus(JSON.parse(row.payload).ticket, row.ticket) || "没有找到这条助手任务。");
      return true;
    }
    if (row.kind === "help") { finish(row, instructions); return true; }
    if (row.kind === "query" || row.kind === "conversation") {
      let { ticket, text } = JSON.parse(row.payload);
      if (row.kind === "query" && ticket) {
        const body = assistantStatus(ticket, row.ticket);
        if (body) { finish(row, body); return true; }
      }
      if (row.kind === "conversation") {
        const recent = db.prepare("SELECT ticket,state,task FROM inbox WHERE ticket<? AND kind IN ('url','media') ORDER BY ticket DESC LIMIT 4").all(row.ticket);
        let reply;
        try { reply = await interpretWechatMessage({ text, recent, workbench, generate, signal }); }
        catch (error) {
          if (signal?.aborted) throw error;
          finish(row, "这次没能连上本机 Codex 理解你的问题，可以稍后再问。\n" + instructions);
          return true;
        }
        if (reply.action !== "result") { finish(row, reply.text); return true; }
        ticket = reply.ticket;
      }
      const source = ticket
        ? db.prepare("SELECT * FROM inbox WHERE ticket=? AND kind IN ('url','media')").get(ticket)
        : db.prepare("SELECT * FROM inbox WHERE ticket<? AND kind IN ('url','media') ORDER BY ticket DESC LIMIT 1").get(row.ticket);
      let body = source ? (source.result || `投递 #${source.ticket} 正在处理，稍后可以再查。`) : "没有找到这条投递。";
      let noteId = source?.state === "done" ? source.task : null;
      // Another entry may have retried and completed a previously failed submission.
      if (source?.task && source.state !== "done") {
        try {
          const task = await workbench.getVideoTask(source.task);
          if (task.status === "complete") {
            body = `投递 #${source.ticket} 的笔记已完成。`;
            noteId = source.task;
          } else if (task.status !== "failed" && !task.error) {
            const label = { queued: "排队中", transcribing: "正在转录", ready: "转录已就绪", summarizing: "正在整理笔记" }[task.status] || "正在处理";
            body = `投递 #${source.ticket} ${label}。`;
          }
        } catch { body = source.result || "暂时无法读取任务进度，请稍后再查。"; }
      }
      finish(row, body, noteId);
      return true;
    }
    try {
      if (!row.task) {
        const action = JSON.parse(row.payload);
        const task = action.kind === "media"
          ? await workbench.submitUpload(await transport.download(action.item, join(dataDirectory, "uploads"), signal))
          : await workbench.submitVideo(action.url);
        db.prepare("UPDATE inbox SET task=?,state='tracking',payload=NULL WHERE ticket=?").run(task.task_id, row.ticket);
      } else {
        const task = await workbench.getVideoTask(row.task);
        if (recovering.has(row.task) && (task.status === "queued" ||
            (task.status === "failed" && task.error?.stage === "transcription"))) {
          // A receiver may have exited while it owned the transcription lease.
          // Resume a pending submission once per restart through the public workbench operation.
          recovering.delete(row.task);
          await workbench.retryTask(row.task);
          db.prepare("UPDATE inbox SET next_check=? WHERE ticket=?").run(Date.now() + 3000, row.ticket);
        } else if (task.status === "complete") {
          finish(row, `投递 #${row.ticket} 的笔记已完成。`, row.task);
        } else if (task.status === "failed" || (task.status === "ready" && task.error && row.summary_started)) {
          const stage = { resolution: "获取原作", transcription: "转录", summary: "整理笔记" }[task.error?.stage] || "处理";
          finish(row, `投递 #${row.ticket} 未能完成${stage}。具体原因保存在工作台，可在那里重试，或重新投递。`, null, false);
        } else {
          if (task.status === "ready") {
            db.prepare("UPDATE inbox SET summary_started=1 WHERE ticket=?").run(row.ticket);
            await workbench.summarizeTask(row.task);
          }
          db.prepare("UPDATE inbox SET next_check=? WHERE ticket=?").run(Date.now() + 3000, row.ticket);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error; // Leave the source replayable on shutdown.
      const detail = row.kind === "media" && !row.task
        ? "附件可能已失效、格式不支持或超过 100 MiB。请重新发送，长视频可从工作台网页上传。"
        : "请检查工作台任务记录后重试。";
      finish(row, `投递 #${row.ticket} 处理失败。${detail}`, null, false);
    }
    return true;
  }

  async function deliverOne(signal) {
    const context = getMeta("context");
    if (!context) return false;
    const row = db.prepare("SELECT * FROM outbox WHERE state='pending' AND next_try<=? ORDER BY rowid LIMIT 1").get(Date.now());
    if (!row) return false;
    // A stable client ID also identifies ambiguous HTTP retries to the upstream.
    const deliveryId = row.note_id ? "html:" + row.id : row.id;
    const clientId = createHash("sha256").update(JSON.stringify([account.bot, account.owner, deliveryId])).digest("hex").slice(0, 32);
    try {
      let readingUrl;
      if (row.note_id) {
        const task = await workbench.getVideoTask(row.note_id, undefined, { refreshPlayback: true });
        readingUrl = urlFor ? await urlFor(row.note_id) : undefined;
        const upload = task.source?.platform === "upload" ? workbench.getUpload?.(task.source.id) : undefined;
        const { bytes, filename } = await readResult(task, { readingUrl, upload });
        await transport.sendFile({ bytes, filename, context, clientId, signal });
      } else {
        await transport.send(row.body, context, clientId, signal);
      }
      transaction(() => {
        db.prepare("UPDATE outbox SET state='sent' WHERE id=?").run(row.id);
        if (readingUrl) queue("browser:" + row.id, "在手机上打开网页，可点时间码和连播精华：\n" + readingUrl);
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const attempts = row.attempts + 1;
      const paused = attempts >= 3 || error.apiCode !== undefined;
      db.prepare("UPDATE outbox SET state=?,attempts=?,next_try=? WHERE id=?")
        .run(paused ? "undelivered" : "pending", attempts, Date.now() + 5000 * 2 ** attempts, row.id);
      console.warn(paused ? "微信回复未获确认，可在该会话发“查结果”重新获取。" : "微信回复暂未获确认，稍后重试。");
    }
    return true;
  }
  return { accept, processOne, deliverOne, notify, cursor: () => getMeta("cursor") };
}

export async function runReceiver({ account, directory, dataDirectory, signal }) {
  const { openLocalWorkbench } = await import("../../local-workbench.mjs");
  const { summarizeWithCodex } = await import("../../video-notes/codex-summary.mjs");
  let urlFor;
  if (process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL) {
    const { createReadingLinks, loadReadingLinkSecret } = await import("../reading-links.mjs");
    ({ urlFor } = createReadingLinks({
      secret: await loadReadingLinkSecret(dataDirectory), baseUrl: process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL,
    }));
  }
  const dbPath = wechatReceiverDatabasePath(directory, account);
  const db = new DatabaseSync(dbPath);
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const loops = [];
  let workbench;
  let stopPlugins;
  try {
    ({ workbench } = openLocalWorkbench({ summarize: summarizeWithCodex }));
    await chmod(dbPath, 0o600);
    const transport = createIlink(account);
    const receiver = createReceiver({ db, account, workbench, transport, dataDirectory, urlFor });
    stopPlugins = await startConfiguredPlugins({
      file: process.env.WORKBENCH_PLUGINS_FILE, signal: stop,
      notify: receiver.notify, readArchivedNote: workbench.readArchivedNote,
    });
    async function poll() {
      let delay = 1000;
      while (!stop.aborted) {
        let batch;
        try { batch = await transport.updates(receiver.cursor(), stop); }
        catch (error) {
          if (error.apiCode === -14) throw new Error("微信登录已失效，请运行 login 重新绑定。");
          if (stop.aborted) return;
          console.warn("微信收件暂不可用，稍后重试。");
          await sleep(delay, undefined, { signal: stop });
          delay = Math.min(60_000, delay * 2);
          continue;
        }
        receiver.accept(batch);
        delay = 1000;
        if (!batch.msgs?.length) await sleep(300, undefined, { signal: stop });
      }
    }
    async function drain(operation) {
      while (!stop.aborted) {
        if (!await operation(stop)) await sleep(350, undefined, { signal: stop });
      }
    }
    console.log("微信接收器已启动，只处理扫码者本人的私聊投递。");
    // Slow attachment downloads must not block a fresh query or receipt delivery.
    loops.push(poll(), drain(s => receiver.processOne(s, "control")), drain(s => receiver.processOne(s, "video")),
      drain(s => receiver.processOne(s, "conversation")), drain(s => receiver.processOne(s, "assistant")), drain(receiver.deliverOne));
    await Promise.all(loops);
  } finally {
    controller.abort();
    await Promise.allSettled(loops);
    try {
      await stopPlugins?.();
    } finally {
      try { await workbench?.close(); }
      finally { db.close(); }
    }
  }
}
