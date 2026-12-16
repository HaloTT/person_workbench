import { createWechatConfirmations, requiresConfirmation } from "./confirmations.mjs";
import { runWorkspace } from "./workspace-tools.mjs";
import { webHandoff } from "../../agent/handoff.mjs";
import { discussionOnly } from "../../agent/workspace.mjs";
import { answerVideoBrief, videoBrief } from "../../agent/video-brief.mjs";
import { createHash } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { extractPublicVideoUrl } from "../../submissions/public-video-source.mjs";
import { discoveryIntent } from "../../submissions/video-discovery-search.mjs";
import { DoubaoFallbackError } from "../../video-notes/codex-summary.mjs";
import { startConfiguredPlugins } from "../local-plugins.mjs";
import { startAgentPluginHost } from "../../agent/plugins.mjs";
import { asksForInstructions, disabledCapabilityMessage, instructions, interpretWechatMessage } from "./conversation.mjs";
import { createIlink, maxIncomingVideoMiB, WechatMediaDownloadError } from "./ilink.mjs";
import { createWechatOutbox, wechatReceiverDatabasePath } from "./outbox.mjs";
import { createWechatImageCardDelivery, renderWechatImageCards } from "./image-cards.mjs";
import { buildResultAttachment } from "./result-attachment.mjs";
import { assistantRequest, runAssistantTask } from "./assistant.mjs";
import { checkDevelopmentPlan, describeDevelopmentPlan, planDevelopment } from "./development-plan.mjs";
import { createDevelopmentJobs } from "./development-jobs.mjs";
import { createWechatActivity, receiptDeliveryLabel } from "./activity.mjs";
import { loadWechatCapabilities } from "./capabilities.mjs";
import { searchWechatWeb, WechatResearchError } from "./web-search.mjs";
import { configureRemoteWorkspace } from "../remote-workspace.mjs";
import { createSuolShortener } from "./suol.mjs";
import { compactVideoResultTitle } from "./video-result-title.mjs";
import { createWechatAgentSteps } from "./agent-steps.mjs";
import { knowledgeReply } from "./knowledge-reply.mjs";
import { describeWechatGoal, practiceCommand, recordWechatPractice } from "./goal-practice.mjs";
import { createReceiverHealth } from "./health.mjs";
import { createDeliveryJournal, notificationScope } from "./notifications.mjs";
import { createAnswerReceipts } from "./answer-receipts.mjs";

const decisions = { reply: "直接回复这条消息", answer: "依据已核对的资料作答", result: "领取指定的视频笔记",
  goals: "查询当前目标", knowledge: "查询知识库与自测依据", assistant_status: "查询助手任务进度", development: "准备开发方案",
  clarify: "需要补充任务参数", capability_gap: "所需能力当前不可用",
  web_search: "查询公开网页", agent_tool: "选择已安装的 Agent 工具",
  disabled: "所请求的能力已关闭" };
const financePlanHeading = "已确认的开发方案（含金融插件）";
const intakeCapability = { url: "videoSubmission", media: "videoSubmission", "development-plan": "development" };
const settingsUnavailable = "暂时无法读取微信助手的能力设置。可以在工作台微信浮窗左上角查看设置。";

function actions(message, commands, conversationEnabled) {
  const result = [];
  const plainText = [];
  const items = Array.isArray(message.item_list) ? message.item_list.slice(0, 32) : [];
  const quoted = [message, ...items, ...items.map(item => item?.text_item)]
    .some(item => item?.ref_msg || item?.quoted_item || item?.forward_msg);
  const direct = !quoted && items.length === 1 && items[0]?.type === 1;
  const captions = items.filter(item => item?.type === 1).map(item => item.text_item?.text).filter(Boolean).join("\n");
  if (quoted || /(?:不要|先别|不用|别|只讨论|暂不|先不).{0,6}(?:投递|解析|提交|处理|生成|上传)|^(?:转发|引用)[：:]/u.test(captions)) {
    return [{ kind: "conversation", text: captions.slice(0, 6000) || "收到引用的附件。", direct: false }];
  }
  const request = videoBrief(captions);
  for (const item of items) {
    if (item?.type === 4 || item?.type === 5) {
      const name = item.type === 4 ? String(item.file_item?.file_name || "").split(/[\\/]/u).at(-1).slice(0, 160) : "";
      result.push({ kind: "media", item, request, display: name ? `文件：${name}` : item.type === 5 ? "视频附件" : "文件附件" });
    } else if (item?.type === 1 && typeof item.text_item?.text === "string") {
      const text = item.text_item.text.trim();
      const query = /^(?:查(?:结果|进度)|进度|结果)(?:\s*#?(\d{1,14}))?$/.exec(text);
      const assistantQuery = /^(?:查(?:助手|开发)任务(?:进度)?|(?:助手|开发)任务进度)(?:\s*#?(\d{1,14}))?$/.exec(text);
      if (assistantQuery) result.push({ kind: "assistant-query", ticket: Number(assistantQuery[1]) || null, display: text });
      else if (query) result.push({ kind: "query", ticket: Number(query[1]) || null, display: text });
      else {
        try {
          const url = extractPublicVideoUrl(text.slice(0, 32_768));
          const shared = new URL(url);
          const caption = text.replace(/(?:https?:\/\/|(?:v\.|www\.)?(?:douyin|iesdouyin)\.com\/)[^\s<>"'，。！？；：、（）【】《》“”‘’\p{Script=Han}]+/giu, "").trim();
          result.push({ kind: "url", url, request, display: [caption, shared.origin + shared.pathname + shared.search].filter(Boolean).join("\n") });
        }
        catch { if (text) plainText.push(text); }
      }
    }
  }
  if (result.length) return result; // Captions accompanying a supported submission aren't separate requests.
  const text = plainText.join("\n");
  if (!text) return [{ kind: "help", display: "收到其他类型的微信消息" }];
  if (direct && text === "工作台登录") return [{ kind: "workspace-login", display: text }];
  if (direct && practiceCommand.test(text)) return [{ kind: "conversation", text: text.slice(0, 6001), direct }];
  const decision = direct && /^(确认|取消)操作\s*#\s*(\d{1,14})[。！!]?$/u.exec(text.normalize("NFKC"));
  if (decision) return [{ kind: "plugin-decision", ticket: Number(decision[2]), cancel: decision[1] === "取消", display: text }];
  const receipt = direct && /^(保存问答|撤销保存)\s*#\s*(\d{1,14})[。！!]?$/u.exec(text.normalize("NFKC"));
  if (receipt) return [{ kind: "answer-receipt", undo: receipt[1] === "撤销保存", ticket: Number(receipt[2]), display: text }];
  const job = direct ? assistantRequest(text) : null;
  if (job?.mode === "development") return [{ kind: "development-plan", text: job.text, display: text }];
  const resume = direct ? /^继续开发任务\s*#?\s*(\d{1,14})[。！!]?$/u.exec(text.normalize("NFKC")) : null;
  if (resume) return [{ kind: "development-resume", ticket: Number(resume[1]), display: text }];
  const approval = direct ? /^(确认|取消)(?:开发)?方案\s*#?\s*(\d{1,14})[。！!]?$/u.exec(text.normalize("NFKC")) : null;
  if (approval) return [{ kind: "development-confirmation", planTicket: Number(approval[2]), cancel: approval[1] === "取消", display: text }];
  if (direct && /^(?:好[，,]\s*)?(?:确认方案|按(?:这个|刚才的)方案(?:做|执行))[。！!]?$/u.test(text)) {
    return [{ kind: "development-confirmation", planTicket: null, cancel: false, display: text }];
  }
  if (direct && !discussionOnly(text) && text.length <= 6000) {
    const matching = [...commands].filter(([, command]) =>
      !(conversationEnabled && (command.conversationFallback || command.description)) && command.match.test(text));
    if (matching.length) {
      return [{ kind: "plugin-command", pluginIds: matching.map(([id]) => id), text, display: text }];
    }
  }
  return [{ kind: "conversation", text: text.slice(0, 6000), direct }];
}

export function createReceiver({ db, account, workbench, transport, dataDirectory, urlFor, shortenVideoUrl, remoteWorkspace,
  readResult = task => buildResultAttachment(task, workbench.renderReadingPage), generate, runAssistant = runAssistantTask,
  proposeDevelopment = planDevelopment, searchWeb = searchWechatWeb, developmentClock,
  renderImageCards = renderWechatImageCards }) {
  const { enqueue: queue, enqueueAgentAttachments, notify, rememberResultText } = createWechatOutbox(db);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox(
      ticket INTEGER PRIMARY KEY, message_key TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
      payload TEXT, state TEXT NOT NULL DEFAULT 'new', task TEXT, result TEXT, next_check INTEGER NOT NULL DEFAULT 0,
      summary_started INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS conversation_turns(
      ticket INTEGER PRIMARY KEY, user_text TEXT NOT NULL, reply TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS development_plans(
      ticket INTEGER PRIMARY KEY, task_text TEXT NOT NULL, assistant_ticket INTEGER, cancelled INTEGER NOT NULL DEFAULT 0
    );`);
  if (!db.prepare("PRAGMA table_info(inbox)").all().some(column => column.name === "summary_started")) {
    db.exec("ALTER TABLE inbox ADD COLUMN summary_started INTEGER NOT NULL DEFAULT 0");
  }
  const { record } = createWechatActivity(db);
  const delivery = createDeliveryJournal(db);
  const answers = createAnswerReceipts(db, account, workbench);
  const agentSteps = createWechatAgentSteps(db);
  const confirmations = createWechatConfirmations(db);
  const development = createDevelopmentJobs(db, { ...developmentClock,
    checkpointDirectory: join(resolve(dataDirectory ?? "."), "development-checkpoints", createHash("sha256")
      .update(JSON.stringify([account.bot, account.owner])).digest("hex").slice(0, 20)) });
  const commands = new Map();
  const agentTools = new Map();
  function registerWechatAgentTool(pluginId, { name, title, description, inputSchema, handle, effect = "read", confirmation = false } = {}, lifecycle, identity) {
    const id = pluginId + "/" + name;
    if (typeof name !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/u.test(name) ||
        typeof description !== "string" || !description.trim() || description.length > 600 ||
        typeof handle !== "function" || !["read", "write"].includes(effect) || typeof confirmation !== "boolean" || agentTools.has(id) ||
        inputSchema?.type !== "object" || inputSchema.additionalProperties !== false) {
      throw new Error("无效或重复的微信 Agent 工具。");
    }
    const schema = structuredClone(inputSchema);
    const validator = z.fromJSONSchema(schema);
    function parseArgs(args) {
      if (!args || typeof args !== "object" || JSON.stringify(args).length > 2000) return null;
      const parsed = validator.safeParse(args);
      return parsed.success ? parsed.data : null;
    }
    const label = (typeof title === "string" && title.trim()) || description.trim().split(/[。；\n]/u)[0] || name;
    agentTools.set(id, { id, plugin: pluginId, title: label.slice(0, 40), identity,
      description: description.trim(), inputSchema: schema, parseArgs, handle, effect, confirmation, lifecycle });
    lifecycle.addEventListener("abort",() => agentTools.delete(id),{once:true});
  }
  function registerWechatCommand(pluginId, { match, handle, description, followUp, conversationFallback = false } = {}, lifecycle) {
    if (!(match instanceof RegExp) || match.global || match.sticky || typeof handle !== "function" || commands.has(pluginId)) {
      throw new Error("插件可注册一项微信指令，需要无 g、y 标记的正则和处理函数。");
    }
    if (description !== undefined && (typeof description !== "string" || !description.trim() || description.length > 600)) {
      throw new Error("微信指令说明需要 1 至 600 个字符。");
    }
    if (followUp !== undefined && (!(followUp instanceof RegExp) || followUp.global || followUp.sticky)) {
      throw new Error("微信指令补充参数需要无 g、y 标记的正则。");
    }
    commands.set(pluginId, { match, handle, lifecycle, description: description?.trim(), followUp, conversationFallback });
    lifecycle.addEventListener("abort", () => commands.delete(pluginId), { once: true });
  }
  const recovering = new Set(db.prepare("SELECT task FROM inbox WHERE state='tracking' AND task IS NOT NULL").all().map(row => row.task));
  const observed = new Map();
  function observeVideo(ticket, task) {
    if (observed.get(ticket) === task.status) return;
    observed.set(ticket, task.status);
    if (task.status === "transcribing") record(ticket, "tool", "视频任务正在转录");
    if (task.status === "summarizing") record(ticket, "tool", "笔记正在生成");
  }
  const getMeta = key => db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value ?? "";
  const setMeta = (key, value) => db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(key, value);
  const resumePluginImages = db.prepare(`UPDATE outbox SET
    state=CASE WHEN state='waiting_plugin_image' THEN 'pending_image' ELSE 'pending' END, attempts=0, next_try=0
    WHERE state IN ('waiting_plugin_text','waiting_plugin_image') AND image_resume_until>=?
    AND (expires_at IS NULL OR expires_at>?) RETURNING id`);
  const resumeImageCards = db.prepare(`UPDATE outbox SET attempts=0,next_try=0
    WHERE state='pending_image' AND image_card_group IN (
      SELECT substr(key,length('image-cards:')+1) FROM meta WHERE key GLOB 'image-cards:*' AND value=?
    ) AND expires_at>? RETURNING id`);
  function resumeImages(now) {
    for (const { id } of resumePluginImages.all(now, now)) delivery(id, "resumed");
  }
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function readCapabilities() {
    try { return loadWechatCapabilities(dataDirectory); }
    catch { return null; }
  }

  function accept(batch) {
    if (batch.msgs !== undefined && !Array.isArray(batch.msgs)) throw new Error("微信返回的收件列表无效。");
    if (batch.get_updates_buf !== undefined && typeof batch.get_updates_buf !== "string") throw new Error("微信返回的游标无效。");
    const capabilities = batch.msgs?.length ? readCapabilities() : null;
    transaction(() => {
      for (const message of batch.msgs || []) {
        if (!message || message.message_type !== 1 || message.group_id || message.from_user_id !== account.owner ||
            (message.to_user_id && message.to_user_id !== account.bot)) continue;
        const id = message.message_id ?? message.client_id ?? message.seq;
        if (!["string", "number"].includes(typeof id) || !String(id).length || String(id).length > 256) continue;
        for (const [index, { display, ...action }] of actions(message, commands, capabilities?.conversation).entries()) {
          const key = JSON.stringify([String(id), index]);
          const capability = intakeCapability[action.kind];
          const blocked = capability && !capabilities?.[capability];
          const row = db.prepare("INSERT OR IGNORE INTO inbox(message_key,kind,payload) VALUES(?,?,?)")
            .run(key, blocked ? "disabled" : action.kind, blocked ? null : JSON.stringify(action));
          if (!row.changes) continue;
          const ticket = Number(row.lastInsertRowid);
          record(ticket, "incoming", "收到本人微信消息", display ?? action.text, { createdAt: message.create_time_ms });
          if (typeof message.context_token === "string" && message.context_token.length <= 8192 && message.context_token.trim() &&
              !/[\u0000-\u001f\u007f]/u.test(message.context_token)) {
            for (const { id } of resumeImageCards.all(getMeta("context_ticket"), Date.now())) delivery(id, "resumed");
            setMeta("context", message.context_token);
            setMeta("context_ticket", String(ticket));
            resumeImages(Date.now());
          }
          if (blocked) {
            const body = capabilities ? disabledCapabilityMessage(capability) : settingsUnavailable;
            record(ticket, "decision", capabilities ? decisions.disabled : "暂时无法读取能力设置", body);
            complete(ticket, body);
          } else if (["url", "media"].includes(action.kind)) {
            const query = capabilities.videoLookup ? `也可发“查结果 ${ticket}”。` : "";
            const scope = action.request ? "\n附带要求：" + action.request.slice(0, 240) : "";
            queue("received:" + ticket, `已收到投递 #${ticket}。我会在这次会话里回复结果。` + query + scope);
          }
        }
      }
      if (batch.get_updates_buf) setMeta("cursor", batch.get_updates_buf);
    });
  }

  function remember(ticket, userText, reply) {
    if (!userText) return;
    db.prepare("INSERT OR REPLACE INTO conversation_turns(ticket,user_text,reply) VALUES(?,?,?)")
      .run(ticket, userText.slice(0, 4000), reply.slice(0, 2400));
    db.exec("DELETE FROM conversation_turns WHERE ticket IN (SELECT ticket FROM conversation_turns ORDER BY ticket DESC LIMIT -1 OFFSET 30)");
  }

  function historyBefore(ticket) {
    return db.prepare("SELECT user_text,reply FROM conversation_turns WHERE ticket<? ORDER BY ticket DESC LIMIT 8").all(ticket)
      .reverse().flatMap(turn => [{ role: "user", text: turn.user_text }, { role: "assistant", text: turn.reply }]);
  }

  function complete(ticket, body, noteId = null, success = true, userText, resultTicket = ticket) {
    db.prepare("UPDATE inbox SET state=?,payload=NULL,result=? WHERE ticket=?").run(success ? "done" : "failed", body, ticket);
    agentSteps.clear(ticket);
    if (!success) record(ticket, "error", "处理未完成", body);
    queue("reply:" + ticket, body, noteId, noteId ? resultTicket : null);
    remember(ticket, userText, body);
  }

  function finish(row, body, noteId = null, success = true, userText, resultTicket) {
    transaction(() => complete(row.ticket, body, noteId, success, userText, resultTicket));
    observed.delete(row.ticket);
  }

  // Work may have modified the repository before an interruption. Never replay that task automatically.
  for (const row of db.prepare("SELECT ticket FROM inbox WHERE kind='assistant' AND state='assistant_running'").all()) {
    transaction(() => {
      const state = development.recover(row.ticket);
      if (state) db.prepare("UPDATE inbox SET state=?,next_check=? WHERE ticket=?").run(state, Date.now(), row.ticket);
      else complete(row.ticket, `助手任务 #${row.ticket} 因本机服务重启而中断。`, null, false);
    });
  }

  // Old receivers called empty replies "done" and dropped the payload. Only restore confirmed
  // plans with that exact reply header. Never enqueue them until the owner requests continuation.
  const emptyRuns = db.prepare(`SELECT i.ticket, p.result AS plan FROM inbox i
    JOIN development_plans d ON d.assistant_ticket=i.ticket AND d.cancelled=0
    JOIN inbox p ON p.ticket=d.ticket JOIN development_runs r ON r.ticket=i.ticket
    WHERE i.kind='assistant' AND i.state='done' AND p.result IS NOT NULL
    AND i.result LIKE '助手任务 #' || i.ticket || char(10) || '本次没有生成源码改动。' || char(10) || '%'`).all();
  for (const { ticket, plan } of emptyRuns) {
    const text = ["已确认的开发方案", plan.split("\n").slice(1, -1).join("\n")].join("\n\n");
    const finance = /^影响范围：(?:涉及|需要|修改|调整)?(?:私有)?金融插件/mu.test(plan);
    transaction(() => {
      db.prepare("UPDATE inbox SET state='assistant_paused',result=NULL,payload=? WHERE ticket=?")
        .run(JSON.stringify({ mode: "development", text, finance }), ticket);
      db.prepare(`UPDATE development_runs SET started=NULL,heartbeat=NULL,stage='未生成草案',reason=?,
        blocked=0,next_state='assistant_paused' WHERE ticket=?`).run(finance
        ? "继续后会将主体与金融插件的已提交源码提供给开发模型。" : "原任务没有生成源码改动。", ticket);
    });
  }

  // A plugin binds writes to the stable message id and returns the same receipt on replay.
  db.exec("UPDATE inbox SET state='new' WHERE kind='plugin-command' AND state='plugin_running'");
  db.exec("UPDATE inbox SET state='new' WHERE kind IN ('conversation','development-plan') AND state='planning'");
  db.exec("UPDATE inbox SET state='new' WHERE kind='conversation' AND state='agent_running'");

  function finishAgentReply(row, reply, userText) {
    if (typeof reply === "string" && reply.trim()) {
      finish(row,reply.trim().slice(0,3000),null,true,userText);
      return;
    }
    const { images = [], files = [], text } = reply ?? {};
    if (!Array.isArray(images) || !Array.isArray(files) || !(images.length + files.length) ||
        (text !== undefined && typeof text !== "string")) throw new Error("Empty plugin reply");
    transaction(() => {
      enqueueAgentAttachments(row.ticket,images,files);
      const body = text?.trim().slice(0,3000);
      if (body) complete(row.ticket,body,null,true,userText);
      else {
        const summary = `已回复 ${images.length + files.length} 个附件。`;
        db.prepare("UPDATE inbox SET state='done',payload=NULL,result=? WHERE ticket=?").run(summary,row.ticket);
        agentSteps.clear(row.ticket);
        remember(row.ticket,userText,summary);
      }
    });
  }

  async function processPluginCommand(row, signal) {
    const { pluginIds, agentTool, agentCommand, args, prefix, text, userText, previousText } = JSON.parse(row.payload);
    if (!agentTool && !agentCommand && pluginIds.length !== 1) {
      finish(row, "这条消息同时匹配多个插件（" + pluginIds.join("、") + "）。请把要办理的事项分别说清楚。");
      return;
    }
    const commandId = agentTool ?? agentCommand ?? pluginIds[0];
    const command = agentTool ? agentTools.get(commandId) : commands.get(commandId);
    if (!command) { finish(row, "处理这条消息的插件已停用。", null, false); return; }
    const capabilities = readCapabilities();
    if (!capabilities?.pluginTools) {
      finish(row, capabilities ? disabledCapabilityMessage("pluginTools") : settingsUnavailable, null, false);
      return;
    }
    if ((agentTool || agentCommand) && !capabilities?.conversation) {
      finish(row, capabilities ? disabledCapabilityMessage("conversation") : settingsUnavailable, null, false);
      return;
    }
    if (agentTool && command.effect !== "read") {
      finish(row, "工具已变更，请重新提出请求。", null, false);
      return;
    }
    if (previousText && !capabilities?.conversationHistory) {
      finish(row, "请把完整请求和补充参数一起发给我。", null, false);
      return;
    }
    const claimed = db.prepare("UPDATE inbox SET state='plugin_running' WHERE ticket=? AND state='new'").run(row.ticket);
    if (!claimed.changes) return;
    const id = createHash("sha256").update(JSON.stringify([account.bot, account.owner, commandId, row.message_key])).digest("hex");
    const stop = signal ? AbortSignal.any([signal, command.lifecycle]) : command.lifecycle;
    try {
      record(row.ticket, "tool", agentTool ? "调用已安装的 Agent 工具" : "将本人指令交给插件", commandId);
      const parameters = agentTool ? command.parseArgs(args) : null;
      if (agentTool && !parameters) { finish(row, "工具参数校验失败，操作未执行。", null, false, userText); return; }
      const reply = await command.handle(agentTool ? { id, args: parameters, signal: stop } : { id, text, signal: stop,
        ...(command.followUp && { canClarify: Boolean(capabilities?.conversation && capabilities.conversationHistory) }),
        ...(previousText && { previousText }) });
      stop.throwIfAborted();
      const rememberText = capabilities?.conversationHistory ? userText ?? (agentTool ? null : text) : null;
      if (command.followUp && typeof reply?.clarification === "string" && reply.clarification.trim()) {
        const question = reply.clarification.trim().slice(0, 2800);
        transaction(() => {
          record(row.ticket, "decision", "等待补充插件参数", commandId);
          complete(row.ticket, question, null, true, rememberText);
        });
      } else if (agentTool) {
        const body = [prefix, typeof reply === "string" ? reply : reply?.text].filter(Boolean).join("\n\n");
        finishAgentReply(row, reply?.images?.length || reply?.files?.length ? { ...reply, text: body } : body, rememberText);
      } else finishAgentReply(row, reply, rememberText);
    } catch (error) {
      if (stop.aborted) throw error;
      finish(row, "插件未能返回处理结果。请查看插件中的记录。", null, false);
      return;
    }
  }

  async function dispatchAgentPlugin(row, request, signal) {
    const payload = JSON.stringify(request);
    const switched = db.prepare("UPDATE inbox SET kind='plugin-command',state='new',payload=? WHERE ticket=? AND kind='conversation' AND state IN ('new','agent_running')")
      .run(payload, row.ticket);
    if (switched.changes) await processPluginCommand({ ...row, payload }, signal);
  }

  function pendingPluginParameter(ticket, text) {
    const pending = db.prepare(`SELECT a.detail AS plugin, c.user_text AS previousText
      FROM conversation_activity a JOIN conversation_turns c ON c.ticket=a.ticket
      JOIN outbox o ON o.id='reply:' || a.ticket AND o.state='sent'
      WHERE a.ticket=(SELECT max(ticket) FROM inbox WHERE ticket<?)
      AND a.type='decision' AND a.label='等待补充插件参数'`).get(ticket);
    const command = commands.get(pending?.plugin);
    if (command && !command.conversationFallback && !command.description && command.followUp?.test(text)) return pending;
  }

  function assistantStatus(request, before) {
    record(before, "tool", "查询助手任务记录", request ? `助手任务 #${request}` : "最近一次助手任务");
    const row = request
      ? db.prepare("SELECT ticket,state,result FROM inbox WHERE ticket=? AND kind='assistant'").get(request)
      : db.prepare("SELECT ticket,state,result FROM inbox WHERE ticket<? AND kind='assistant' ORDER BY ticket DESC LIMIT 1").get(before);
    if (!row) return null;
    return row.result || development.status(row.ticket, row.state) ||
      `助手任务 #${row.ticket} ${row.state === "assistant_running" ? "正在处理" : "已排队"}。`;
  }

  function queueAssistantReceipt(ticket, text) {
    const body = `已接下助手任务 #${ticket}。处理好会在这里回复。`;
    queue("received:" + ticket, body);
    record(ticket, "handoff", "开发任务已交接", "已进入本机助手的后台队列。");
    remember(ticket, text, body);
  }

  async function prepareDevelopment(row, request, history, rememberText, signal) {
    if (!request.trim()) {
      finish(row, "你想让工作台实现什么结果？", null, true, rememberText);
      return;
    }
    const claimed = db.prepare("UPDATE inbox SET state='planning' WHERE ticket=? AND state IN ('new','agent_running')").run(row.ticket);
    if (!claimed.changes) return;
    const context = history.map(turn => ({ role: turn.role, text: turn.text.slice(0, 1000) }));
    const availableTools = [...commands.values(), ...agentTools.values()].flatMap(tool => tool.description ? [tool.description] : []);
    try {
      record(row.ticket, "agent", "调用开发方案助手（Codex）");
      const proposal = await proposeDevelopment({ request, context, availableTools }, { signal });
      const plan = { ...proposal, finance: proposal.repository === "finance" };
      signal?.throwIfAborted();
      if (plan.question) { finish(row, plan.question, null, true, rememberText); return; }
      if (plan.existing) {
        finish(row, "现有功能可以完成，不需要开发。\n" + plan.existing, null, true, rememberText);
        return;
      }
      const unavailable = await checkDevelopmentPlan(plan, signal);
      signal?.throwIfAborted();
      if (unavailable) { finish(row, unavailable, null, false, rememberText); return; }
      const body = describeDevelopmentPlan(row.ticket, plan);
      const taskText = [plan.finance ? financePlanHeading : "已确认的开发方案", body.split("\n").slice(1, -1).join("\n"),
        `原请求（用于理解目标）：${request}`].join("\n\n");
      transaction(() => {
        db.prepare("INSERT INTO development_plans(ticket,task_text) VALUES(?,?)").run(row.ticket, taskText);
        record(row.ticket, "decision", "开发方案已拟定，等待本人确认");
        complete(row.ticket, body, null, true, rememberText);
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      finish(row, "这次没能拟好开发方案。可以重发请求，或补充你希望达到的结果。", null, false, rememberText);
    }
  }

  function confirmDevelopment(row, { planTicket, cancel }, capabilities) {
    transaction(() => {
      const plan = db.prepare(`SELECT p.*, o.state AS delivery_state FROM development_plans p
        LEFT JOIN outbox o ON o.id='reply:' || p.ticket WHERE p.ticket=coalesce(?,(
          SELECT max(ticket) FROM inbox WHERE ticket<?
        )) AND p.ticket<?`).get(planTicket, row.ticket, row.ticket);
      if (!plan || plan.cancelled) {
        complete(row.ticket, planTicket === null ? "请回复「确认方案 #编号」，让我知道你确认的是哪份开发方案。"
          : "没有找到待确认的开发方案 #" + planTicket + "。");
        return;
      }
      if (plan.assistant_ticket) { complete(row.ticket, "该方案已确认，对应助手任务 #" + plan.assistant_ticket + "。"); return; }
      if (cancel) {
        db.prepare("UPDATE development_plans SET cancelled=1,task_text='' WHERE ticket=?").run(planTicket);
        complete(row.ticket, "已取消开发方案 #" + planTicket + "。");
        return;
      }
      if (!capabilities?.development) {
        complete(row.ticket, capabilities ? disabledCapabilityMessage("development") : settingsUnavailable);
        return;
      }
      if (plan.delivery_state !== "sent") { complete(row.ticket, "请先等微信收到开发方案，再确认。"); return; }
      const payload = JSON.stringify({ mode: "development", text: plan.task_text,
        ...(plan.task_text.startsWith(financePlanHeading) && { finance: true }) });
      db.prepare("UPDATE inbox SET kind='assistant',payload=? WHERE ticket=?").run(payload, row.ticket);
      development.add(row.ticket);
      db.prepare("UPDATE development_plans SET assistant_ticket=?,task_text='' WHERE ticket=?").run(row.ticket, plan.ticket);
      queueAssistantReceipt(row.ticket, capabilities.conversationHistory ? "确认方案 #" + plan.ticket : null);
    });
  }

  function resumeDevelopment(row, ticket, capabilities) {
    transaction(() => {
      if (!capabilities.development) { complete(row.ticket, disabledCapabilityMessage("development")); return; }
      const task = db.prepare("SELECT state FROM inbox WHERE ticket=? AND kind='assistant'").get(ticket);
      if (!task) { complete(row.ticket, "没有找到对应的开发任务。"); return; }
      if (!development.has(ticket)) {
        const previous = db.prepare(`SELECT i.result AS plan FROM development_plans p JOIN inbox i ON i.ticket=p.ticket
          WHERE p.assistant_ticket=?`).get(ticket);
        if (task.state !== "failed" || !previous?.plan) { complete(row.ticket, "这条任务没有可继续的开发方案。"); return; }
        development.add(ticket);
        const text = ["已确认的开发方案", previous.plan.split("\n").slice(1, -1).join("\n")].join("\n\n");
        db.prepare("UPDATE inbox SET payload=? WHERE ticket=?").run(JSON.stringify({ mode: "development", text }), ticket);
        record(ticket, "decision", "旧任务从已确认方案重新开始");
      } else {
        if (task.state !== "assistant_paused") {
          complete(row.ticket, task.state === "done" ? `开发任务 #${ticket} 已完成。` : development.status(ticket, task.state));
          return;
        }
        if (!development.resume(ticket)) { complete(row.ticket, development.status(ticket, task.state)); return; }
      }
      db.prepare("UPDATE inbox SET state='new',result=NULL,next_check=? WHERE ticket=?").run(Date.now(), ticket);
      record(ticket, "handoff", "继续原开发任务");
      complete(row.ticket, `已将开发任务 #${ticket} 重新排队。`);
    });
  }

  async function goalStatus(ticket) {
    if (workbench.listGoals) record(ticket, "tool", "读取工作台的目标与阶段");
    const active = (await workbench.listGoals?.() ?? []).filter(goal => goal.active);
    if (!active.length) return "你目前没有启用的目标。";
    const visible = active.slice(0, 5);
    const limit = Math.floor(2750 / visible.length);
    const descriptions = await Promise.all(visible.map(async (goal, index) =>
      `${index + 1}. ${await describeWechatGoal(goal, workbench.goalProgress, limit)}`));
    return ["你现在关注的目标", ...descriptions].join("\n\n");
  }

  async function runWebSearch(row, query, signal) {
    let body;
    let success = true;
    try {
      record(row.ticket, "tool", "正在搜索公开网页");
      const receivedAt = db.prepare("SELECT time FROM conversation_activity WHERE ticket=? AND type='incoming'").get(row.ticket)?.time;
      body = await searchWeb(query, { signal, receivedAt,
        onActivity: (type, label, detail) => record(row.ticket, type, label, detail) });
      if (typeof body !== "string" || !body.trim()) throw new Error("Empty web search reply");
    } catch (error) {
      if (signal?.aborted) throw error;
      body = error instanceof WechatResearchError ? error.message
        : error?.name === "TimeoutError" ? "公开查询在核实完成前超时。"
          : "这次公开查询没有完成。";
      success = false;
    }
    return { text: body, ok: success };
  }

  async function runAgentStep(row, call, id, stop, signal) {
    try {
      const capabilities = readCapabilities();
      if (call.action === "workspace") {
        return await runWorkspace(call, workbench, readCapabilities, stop, label => record(row.ticket, "tool", label));
      }
      if (call.action === "web_search") {
        if (!capabilities?.webSearch) return { ok: false, text: disabledCapabilityMessage("webSearch") };
        return await runWebSearch(row, call.query, stop);
      }
      const tool = agentTools.get(call.toolId);
      if (!capabilities?.conversation || !capabilities.pluginTools || !tool || tool.effect !== call.effect) {
        return { ok: false, text: "这项工具当前不可用。" };
      }
      const toolSignal = AbortSignal.any([stop, tool.lifecycle]);
      toolSignal.throwIfAborted();
      record(row.ticket, "tool", "调用已安装的 Agent 工具", call.toolId);
      const args = tool.parseArgs(call.args);
      if (!args) return { ok: false, text: "工具参数校验失败，操作未执行。" };
      const result = await tool.handle({ id, args, signal: toolSignal });
      if (typeof result === "string" && result.trim() && tool.effect === "read") {
        return { ok: true, text: result.trim().slice(0, 2800) };
      }
      if (typeof result?.ok === "boolean" && typeof result.text === "string" && result.text.trim()) {
        const { operationKey, data } = result;
        return { ok: result.ok, text: result.text.trim().slice(0, 2800),
          ...(data && typeof data === "object" && JSON.stringify(data).length <= 4000 && { data }),
          ...(typeof operationKey === "string" && operationKey.length <= 200 && { operationKey }) };
      }
      return { ok: false, text: tool.effect === "write"
        ? "工具没有返回可核对的操作回执。" : "这项工具未返回可供后续处理的文本结果。" };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, text: call.effect === "write"
        ? "操作没有返回回执，暂时无法确认是否已生效。" : "这项查询暂未返回结果。" };
    }
  }

  async function processAssistant(row, signal) {
    // Claim before invoking Codex so replays and parallel status queries cannot rerun side effects.
    const claimed = db.prepare("UPDATE inbox SET state='assistant_running' WHERE ticket=? AND state='new'").run(row.ticket);
    if (!claimed.changes) return;
    let action;
    try {
      action = JSON.parse(row.payload);
      if (action.mode === "development") development.add(row.ticket);
      record(row.ticket, "tool", "后台助手开始处理任务");
      const onActivity = (type, label, detail) => record(row.ticket, type, label, detail);
      const execute = options => runAssistant(action, { signal, dataDirectory, ticket: row.ticket, onActivity, ...options });
      let answer;
      if (development.has(row.ticket)) {
        const outcome = await development.run(row.ticket, signal, execute, onActivity);
        if (outcome.state) {
          transaction(() => {
            db.prepare("UPDATE inbox SET state=?,next_check=? WHERE ticket=?").run(outcome.state, Date.now(), row.ticket);
            const status = development.status(row.ticket, outcome.state);
            record(row.ticket, "decision", outcome.state === "new" ? "本轮结束，继续排队" : "开发任务已暂停", status);
            if (outcome.state === "assistant_paused") queue(`development-paused:${outcome.attempt}:${row.ticket}`, status);
          });
          return;
        }
        answer = outcome.answer;
      } else answer = await execute();
      if (typeof answer === "string" && answer.trim()) {
        const body = `助手任务 #${row.ticket}\n${answer.trim().slice(0, 3000)}`;
        const previous = development.has(row.ticket) && db.prepare("SELECT 1 FROM outbox WHERE id=?").get(`reply:${row.ticket}`);
        if (previous) {
          transaction(() => {
            complete(row.ticket, body);
            queue(`reply:continued:${row.ticket}`, body);
          });
        } else finish(row, body);
      } else finishAgentReply(row,answer);
    } catch (error) {
      if (signal?.aborted) throw error;
      const detail = action?.mode === "development" ? "请先查看任务输出目录，再决定如何继续。" : "可以稍后重新发送。";
      finish(row, `助手任务 #${row.ticket} 未能完成。${detail}`, null, false);
    }
  }

  function watchDiscovery(row, task, userText) {
    transaction(() => {
      const tracked = db.prepare("SELECT ticket FROM inbox WHERE kind='discovery' AND task=? AND state='tracking'").get(String(task.id));
      if (tracked) {
        complete(row.ticket, `视频解析 #搜${task.id} 已在本会话受理，完成后会发回阅读链接。`, null, true, userText);
        return;
      }
      db.prepare("UPDATE inbox SET kind='discovery',task=?,payload=?,state='tracking',next_check=0 WHERE ticket=?")
        .run(String(task.id), JSON.stringify({ userText, prompts: [] }), row.ticket);
      record(row.ticket, "decision", "已受理一句话视频解析", `任务 #搜${task.id}`);
      queue(`received:${row.ticket}`, `已受理视频解析 #搜${task.id}。可发“查进度 #搜${task.id}”。`);
    });
  }

  function discoveryText(task) {
    const label = `视频解析 #搜${task.id}`;
    if (task.status === "running") {
      const step = { search: "搜索公开发言", source: "核对视频来源", transcript: "取得带时间码的文字稿", summary: "整理阅读笔记" }[task.stage] || "等待处理";
      return `${label} 正在${step}。`;
    }
    if (task.status === "clarification") return `${label} 需要确认。${task.question}`;
    const notes = task.notes ?? [];
    const links = (task.candidates ?? []).map((url, index) => `待核实首发日期的候选 ${index + 1} ${url}`);
    const unavailable = notes.filter(note => !note.note_id).map(note => [note.error, note.original].filter(Boolean).join("\n"));
    const state = task.status === "complete" && unavailable.length ? `已完成 ${notes.length - unavailable.length}/${notes.length}，可在工作台逐条补救。` :
      task.status === "complete" ? (notes.length && notes.every(note => note.reused) ? "已复用已有笔记。" : "已完成。") :
      task.status === "failed" ? "处理失败。" : "没有找到符合条件的原作。";
    return [label + " " + state, task.error, ...unavailable, ...links,
      links.length && task.status !== "complete" ? `可回复“解析候选 1 #搜${task.id}”。` : ""].filter(Boolean).join("\n");
  }

  async function finishDiscovery(row, task, { userText, signal } = {}) {
    const body = discoveryText(task);
    const notes = (task.notes ?? []).filter(note => note.note_id);
    if (!notes.length) {
      finish(row, body, null, task.status !== "failed", userText);
      return;
    }
    const links = [];
    for (const note of notes) {
      const url = await urlFor?.(note.note_id);
      if (url) links.push(`${note.title}\n${await shortenVideoUrl?.(url, { signal }) ?? url}`);
    }
    if (!links.length) { finish(row, body, notes[0].note_id, true, userText); return; }
    const upgrade = notes.some(note => note.upgrade_available) ? `\n可回复“用完整版重做 #搜${task.id}”。` : "";
    finish(row, [body, ...links].join("\n") + upgrade, null, true, userText);
  }

  async function trackDiscovery(row, signal) {
    const task = workbench.videoDiscovery?.get(Number(row.task));
    if (!task) { finish(row, "找不到这项视频解析任务。", null, false); return; }
    const data = JSON.parse(row.payload || "{}");
    if (task.status === "running" || task.status === "clarification") {
      transaction(() => {
        const prompts = data.prompts ?? [];
        if (task.question && !prompts.includes(task.question)) {
          queue(`discovery-question:${prompts.length}:${row.ticket}`, `${discoveryText(task)}\n可以直接回复，或在回复前加 #搜${task.id}。`);
          prompts.push(task.question);
        }
        db.prepare("UPDATE inbox SET payload=?,next_check=? WHERE ticket=?")
          .run(JSON.stringify({ ...data, prompts }), Date.now() + 2200, row.ticket);
      });
      return;
    }
    await finishDiscovery(row, task, { userText: data.userText, signal });
  }

  async function routeDiscovery(row, text, capabilities, signal, userText) {
    const service = workbench.videoDiscovery;
    if (!service) return false;
    const command = /^(查(?:进度|结果)|进度|结果|用完整版重做|重试)\s*#?搜\s*(\d{1,14})[。！!？?]?$/u.exec(text);
    const candidate = /^解析候选\s*(\d)\s*#?搜\s*(\d{1,14})[。！!？?]?$/u.exec(text);
    const explicit = /^#?搜\s*(\d{1,14})[\s：:]+(.+)$/su.exec(text);
    const mode = discoveryIntent(text);
    const waiting = !command && !mode ? service.list().filter(task => task.status === "clarification") : [];
    if (!command && !candidate && !explicit && !mode && !waiting.length) return false;
    const block = !capabilities.webSearch ? "webSearch" : !capabilities.videoSubmission ? "videoSubmission" : null;
    try {
      if (command) {
        const [, action, number] = command;
        const task = service.get(Number(number));
        if (!task) finish(row, "没有找到这个视频解析任务。", null, false);
        else if (["用完整版重做", "重试"].includes(action)) {
          if (block) finish(row, disabledCapabilityMessage(block));
          else watchDiscovery(row, service.redo(task.id, action === "用完整版重做"), userText);
        } else if (!capabilities.videoLookup) finish(row, disabledCapabilityMessage("videoLookup"));
        else await finishDiscovery(row, task, { userText, signal });
      } else if (candidate) {
        if (block) finish(row, disabledCapabilityMessage(block));
        else watchDiscovery(row, service.choose(Number(candidate[2]), Number(candidate[1])), userText);
      } else if (mode === "search") {
        if (!capabilities.webSearch) finish(row, disabledCapabilityMessage("webSearch"));
        else {
          const result = await service.search(text, signal);
          const links = [...new Set([...result.events.map(event => event.original), ...result.candidates])];
          finish(row, [result.question || result.answer || (links.length ? "找到以下公开来源。" : "没有找到可核实的公开来源。"), ...links].join("\n"), null, true, userText);
        }
      } else if (block) finish(row, disabledCapabilityMessage(block));
      else if (mode === "note") watchDiscovery(row, service.submit(text), userText);
      else if (explicit || waiting.length === 1) {
        const id = Number(explicit?.[1] ?? waiting[0].id);
        const task = service.answer(id, explicit?.[2] ?? text);
        const tracking = db.prepare("SELECT ticket FROM inbox WHERE kind='discovery' AND task=? AND state='tracking'").get(String(id));
        if (tracking) db.prepare("UPDATE inbox SET state='done',payload=NULL,result=? WHERE ticket=?").run("已补充待确认信息。", row.ticket);
        else watchDiscovery(row, task, userText);
      } else finish(row, `有多项视频解析在等待确认。请在回复前加任务号：${waiting.map(task => `#搜${task.id}`).join("、")}。`);
    } catch (error) {
      if (signal?.aborted) throw error;
      finish(row, `视频搜索或处理失败。${error.message.replace(/https?:\/\/\S+/gu, "〔链接〕")}`, null, false, userText);
    }
    return true;
  }

  async function processOne(signal, lane = "all") {
    const kinds = { control: "AND kind IN ('query','assistant-query','help','workspace-login','development-resume')", video: "AND kind IN ('url','media')",
      conversation: "AND kind IN ('conversation','plugin-command','development-plan','development-confirmation','answer-receipt','plugin-decision')", assistant: "AND kind='assistant'",
      discovery: "AND kind='discovery'" }[lane] || "";
    const row = db.prepare(`SELECT * FROM inbox WHERE (state='new' OR (state='tracking' AND next_check<=?)) ${kinds} ORDER BY next_check,ticket LIMIT 1`).get(Date.now());
    if (!row) return false;
    if (row.kind === "discovery") { await trackDiscovery(row, signal); return true; }
    if (row.kind === "plugin-command") { await processPluginCommand(row, signal); return true; }
    if (row.kind === "plugin-decision") {
      const decision = JSON.parse(row.payload);
      const result = confirmations.decide(decision, row.ticket, agentTools, readCapabilities());
      if (!result.call) { finish(row, result.text); return true; }
      const id = createHash("sha256").update(JSON.stringify([account.bot, account.owner, "confirmed", decision.ticket])).digest("hex");
      const stop = AbortSignal.timeout(90_000);
      const receipt = await runAgentStep(row, result.call, id, signal ? AbortSignal.any([signal, stop]) : stop, signal);
      transaction(() => {
        result.forget();
        complete(row.ticket, receipt.text, null, receipt.ok);
      });
      return true;
    }
    if (row.kind === "answer-receipt") {
      const { ticket, undo } = JSON.parse(row.payload);
      const settings = readCapabilities();
      const result = undo ? answers.undo(ticket) : !settings ? settingsUnavailable :
        settings.videoLookup ? answers.save(ticket) : disabledCapabilityMessage("videoLookup");
      record(row.ticket, "decision", undo ? "撤销问答保存" : "单次保存问答", result);
      finish(row, result);
      return true;
    }
    if (row.kind === "workspace-login") {
      if (!remoteWorkspace) {
        finish(row, "当前未开启外网工作台登录。", null, false);
      } else {
        try {
          const { url, code } = remoteWorkspace.issueSignIn();
          transaction(() => {
            db.prepare("UPDATE inbox SET state='done',payload=NULL,result=? WHERE ticket=?")
              .run("已生成工作台登录链接和备用码。", row.ticket);
            queue("workspace-code:" + row.ticket, `点开登录个人工作台（24 小时内可重复使用）\n${url}\n备用登录码（10 分钟内有效，仅限一次）：${code}`);
          });
        } catch {
          finish(row, "暂时无法生成工作台登录码，请稍后重试。", null, false);
        }
      }
      return true;
    }
    if (row.kind === "assistant") { await processAssistant(row, signal); return true; }
    const needsSettings = ["assistant-query", "help", "query", "conversation", "development-plan", "development-confirmation", "development-resume"].includes(row.kind);
    const capabilities = needsSettings ? readCapabilities() : null;
    if (needsSettings && !capabilities) { finish(row, settingsUnavailable, null, false); return true; }
    if (row.kind === "development-resume") {
      resumeDevelopment(row, JSON.parse(row.payload).ticket, capabilities);
      return true;
    }
    if (row.kind === "development-confirmation") {
      confirmDevelopment(row, JSON.parse(row.payload), capabilities);
      return true;
    }
    if (row.kind === "development-plan") {
      const { text } = JSON.parse(row.payload);
      if (capabilities.development) {
        const history = capabilities.conversationHistory ? historyBefore(row.ticket) : [];
        await prepareDevelopment(row, text, history, capabilities.conversationHistory ? text : null, signal);
      } else finish(row, disabledCapabilityMessage("development"));
      return true;
    }
    if (row.kind === "assistant-query") {
      const body = capabilities.assistantStatus
        ? assistantStatus(JSON.parse(row.payload).ticket, row.ticket) || "没有找到这条助手任务。"
        : disabledCapabilityMessage("assistantStatus");
      finish(row, body);
      return true;
    }
    if (row.kind === "help") { record(row.ticket, "decision", "回复当前支持的消息类型"); finish(row, instructions(capabilities)); return true; }
    if (row.kind === "query" || row.kind === "conversation") {
      let { ticket, text, direct } = JSON.parse(row.payload);
      const rememberText = capabilities.conversationHistory && direct ? text : null;
      if (row.kind === "query" && ticket && capabilities.assistantStatus) {
        const body = assistantStatus(ticket, row.ticket);
        if (body) { finish(row, body); return true; }
      }
      if (row.kind === "conversation") {
        if (direct === true && practiceCommand.test(text)) {
          try {
            const body = await recordWechatPractice({ workbench, capabilities, text,
              messageId: [account.bot, account.owner, row.message_key] });
            finish(row, body);
          } catch (error) {
            finish(row, error.code ? "暂时无法记录实践，请稍后重试。" : error.message, null, false);
          }
          return true;
        }
        const history = capabilities.conversationHistory ? historyBefore(row.ticket) : [];
        if (direct === true && /^(?:那|那就|那你就|就)?(?:把|将)(?:这个|那个|这项|刚才的)功能补上[。！!]?$/u.test(text)) {
          if (!capabilities.development) finish(row, disabledCapabilityMessage("development"), null, true, rememberText);
          else if (!history.length) finish(row, "你希望工作台补上什么功能？告诉我你要达到的结果就行。", null, true, rememberText);
          else await prepareDevelopment(row, text, history, rememberText, signal);
          return true;
        }
        const handoff = direct && webHandoff(text, dataDirectory, capabilities);
        if (handoff?.error) { finish(row, handoff.error); return true; }
        if (handoff) record(row.ticket, "handoff", "接续本人指定的网页对话", handoff.title);
        if (!handoff && direct === true && !discussionOnly(text) && capabilities.conversation &&
            capabilities.pluginTools && capabilities.conversationHistory) {
          const pending = pendingPluginParameter(row.ticket, text);
          if (pending) {
            await dispatchAgentPlugin(row, { agentCommand: pending.plugin, text, previousText: pending.previousText }, signal);
            return true;
          }
        }
        if (!handoff && direct === true && !discussionOnly(text) && await routeDiscovery(row, text, capabilities, signal, rememberText)) return true;
        const recent = capabilities.videoLookup
          ? db.prepare("SELECT ticket,state,task FROM inbox WHERE ticket<? AND kind IN ('url','media') ORDER BY ticket DESC LIMIT 4").all(row.ticket) : [];
        const assistantTickets = capabilities.assistantStatus
          ? db.prepare("SELECT ticket FROM inbox WHERE ticket<? AND kind='assistant' ORDER BY ticket DESC LIMIT 4").all(row.ticket)
            .map(item => item.ticket) : [];
        const claimed = db.prepare("UPDATE inbox SET state='agent_running' WHERE ticket=? AND state='new'").run(row.ticket);
        if (!claimed.changes) return true;
        let reply;
        try {
          reply = await agentSteps.run({
            ticket: row.ticket, messageId: [account.bot, account.owner, row.message_key], signal,
            interpret: (steps, stop) => {
              const current = readCapabilities();
              if (!current) return { action: "reply", text: settingsUnavailable };
              if (Object.keys(capabilities).some(key => capabilities[key] && !current[key])) {
                return { action: "reply", text: "微信能力已变更，请按当前设置重新提问。" };
              }
              return interpretWechatMessage({ text, recent, assistantTickets, history: handoff ? [] : history, handoff, steps,
                direct: direct === true, agentTools: [...agentTools.values()], capabilities, workbench, generate, signal: stop,
                onActivity: (type, label, detail) => record(row.ticket, type, label, detail),
              });
            },
            allow: (decision, inProgress) => {
              if (decision.action === "workspace") return decision;
              if (decision.action === "agent_tool") {
                const tool = agentTools.get(decision.toolId);
                if (tool && decision.args && requiresConfirmation(tool, text, decision.args)) {
                  decision.action = "reply";
                  decision.text = confirmations.propose(row.ticket, tool, decision.args);
                  return;
                }
                if (tool && (tool.effect === "write" || decision.continue)) {
                  return { action: decision.action, toolId: decision.toolId, args: decision.args, effect: tool.effect };
                }
              }
              if (decision.action === "web_search" && (decision.continue || inProgress)) {
                return { action: decision.action, query: decision.query };
              }
            },
            execute: (call, id, stop) => runAgentStep(row, call, id, stop, signal),
          });
        }
        catch (error) {
          if (signal?.aborted) throw error;
          const detail = asksForInstructions(text) ? "\n" + instructions(capabilities) : "，你方便时可以再发一次。";
          const failure = error instanceof DoubaoFallbackError ? "刚才 Codex 和备用豆包都未能完成" : "刚才没能接通本机 Codex";
          finish(row, failure + detail, null, false);
          return true;
        }
        const reference = reply.ticket ? `对应${reply.action === "assistant_status" ? "助手任务" : "投递"} #${reply.ticket}` : "";
        record(row.ticket, "decision", decisions[reply.action] ?? "直接回复这条消息", reference);
        if (reply.action === "disabled") {
          finish(row, disabledCapabilityMessage(reply.capability), null, true, rememberText);
          return true;
        }
        if (reply.action === "development" && direct === true) {
          await prepareDevelopment(row, text, history, rememberText, signal);
          return true;
        }
        if (reply.action === "agent_tool") {
          await dispatchAgentPlugin(row, { agentTool: reply.toolId, args: reply.args, prefix: reply.prefix,
            userText: rememberText }, signal);
          return true;
        }
        if (reply.action === "assistant_status") {
          finish(row, assistantStatus(reply.ticket, row.ticket) || "我还没找到你说的那个助手任务。", null, true, rememberText);
          return true;
        }
        if (reply.action === "knowledge") {
          try {
            let receipt;
            const body = await knowledgeReply({ searchKnowledge: workbench.searchKnowledge, query: reply.query, urlFor,
              answerRequested: reply.answerRequested, question: text, signal, generate, sourceFor: workbench.wiki?.external,
              rememberAnswer: direct && workbench.rememberKnowledgeAnswer && (answer => {
                if (signal?.aborted) return;
                receipt = answers.offer(row.ticket, answer, capabilities.wikiAutoSave && readCapabilities()?.wikiAutoSave);
              }),
            });
            finish(row, receipt ? body + "\n\n" + receipt : body, null, true, rememberText);
          } catch {
            finish(row, "这次没能读取本地知识库，请稍后再查。", null, false, rememberText);
          }
          return true;
        }
        if (reply.action === "goals") {
          let body;
          try { body = await goalStatus(row.ticket); } catch {
            record(row.ticket, "error", "目标记录暂时无法读取");
            body = "现在没能读取工作台的目标，稍后可以再查。";
          }
          finish(row, body, null, true, rememberText);
          return true;
        }
        if (reply.action === "web_search") {
          const result = await runWebSearch(row, reply.query, signal);
          finish(row, result.text, null, result.ok, rememberText);
          return true;
        }
        if (reply.action === "capability_gap") {
          finish(row, reply.text + "\n这次没有执行该请求。", null, true, rememberText);
          return true;
        }
        if (reply.action !== "result") { finish(row, reply.text || "具体想让我做哪一件事？", null, true, rememberText); return true; }
        ticket = reply.ticket;
      }
      if (!capabilities.videoLookup) { finish(row, disabledCapabilityMessage("videoLookup")); return true; }
      record(row.ticket, "tool", "查询视频投递结果", ticket ? `投递 #${ticket}` : "最近一次视频投递");
      const source = ticket
        ? db.prepare("SELECT * FROM inbox WHERE ticket=? AND kind IN ('url','media')").get(ticket)
        : db.prepare("SELECT * FROM inbox WHERE ticket<? AND kind IN ('url','media') ORDER BY ticket DESC LIMIT 1").get(row.ticket);
      let body = source ? (source.result || `投递 #${source.ticket} 正在处理，稍后可以再查。`) : "没有找到这条投递。";
      let noteId = source?.state === "done" ? source.task : null;
      // Another entry may have retried and completed a previously failed submission.
      if (source?.task && source.state !== "done") {
        try {
          record(row.ticket, "tool", "核对视频任务的最新状态", `投递 #${source.ticket}`);
          const task = await workbench.getVideoTask(source.task);
          if (task.status === "complete") {
            body = `投递 #${source.ticket} 的笔记已完成。`;
            noteId = source.task;
          } else if (task.status === "deleted") {
            body = `投递 #${source.ticket} 的视频解析任务已删除。`;
          } else if (task.status !== "failed" && !task.error) {
            const label = { queued: "排队中", transcribing: "正在转录", ready: "转录已就绪", summarizing: "正在整理笔记" }[task.status] || "正在处理";
            body = `投递 #${source.ticket} ${label}。`;
          }
        } catch { record(row.ticket, "error", "暂时无法读取最新视频进度"); body = source.result || "暂时无法读取任务进度，请稍后再查。"; }
      }
      finish(row, body, noteId, true, rememberText, source?.ticket);
      return true;
    }
    try {
      if (!row.task) {
        const action = JSON.parse(row.payload);
        let task;
        if (action.kind === "media") {
          record(row.ticket, "tool", "从微信接收视频附件");
          const media = await transport.download(action.item, join(dataDirectory, "uploads"), signal).catch(error => {
            if (!signal?.aborted) {
              const detail = error instanceof WechatMediaDownloadError ? error.message : "微信附件下载未返回可记录的错误原因。";
              record(row.ticket, "error", "微信附件下载失败", detail);
            }
            throw error;
          });
          record(row.ticket, "tool", "提交本机视频到工作台");
          task = await workbench.submitUpload(media);
        } else {
          record(row.ticket, "tool", "将分享链接提交给视频工作台");
          task = await workbench.submitVideo(action.url);
        }
        const request = action.request ? JSON.stringify({ request: action.request }) : null;
        db.prepare("UPDATE inbox SET task=?,state='tracking',payload=? WHERE ticket=?").run(task.task_id, request, row.ticket);
        observeVideo(row.ticket, task);
      } else {
        const task = await workbench.getVideoTask(row.task);
        observeVideo(row.ticket, task);
        if (recovering.has(row.task) && (task.status === "queued" ||
            (task.status === "failed" && task.error?.stage === "transcription"))) {
          // A receiver may have exited while it owned the transcription lease.
          // Resume a pending submission once per restart through the public workbench operation.
          recovering.delete(row.task);
          record(row.ticket, "tool", "恢复中断的视频处理");
          await workbench.retryTask(row.task);
          db.prepare("UPDATE inbox SET next_check=? WHERE ticket=?").run(Date.now() + 3000, row.ticket);
        } else if (task.status === "deleted") {
          recovering.delete(row.task);
          finish(row, `投递 #${row.ticket} 的视频解析任务已删除。`, null, false);
        } else if (task.status === "complete") {
          record(row.ticket, "tool", "已取得归档的视频笔记");
          const request = row.payload && JSON.parse(row.payload).request;
          if (!request) finish(row, `投递 #${row.ticket} 的笔记已完成。`, row.task);
          else {
            let response;
            const current = readCapabilities();
            if (!current?.videoLookup || !current.conversation) response = "笔记已完成。对话或视频查询已关闭，未另行提取片段。";
            else {
              record(row.ticket, "tool", "按投递附带要求核对原片");
              try { response = await answerVideoBrief({ task: row.task, request, workbench, generate, signal }); }
              catch {
                if (signal?.aborted) throw signal.reason;
                response = "笔记已完成，附带要求暂未核实。可按投递编号继续追问。";
              }
            }
            transaction(() => {
              complete(row.ticket, `投递 #${row.ticket} 的笔记已完成。`, row.task);
              queue("brief:" + row.ticket, "投递 #" + row.ticket + "\n" + response);
              if (readCapabilities()?.conversationHistory) remember(row.ticket, request, response);
            });
            observed.delete(row.ticket);
          }
        } else if (task.status === "failed" || (task.status === "ready" && task.error &&
            (row.summary_started || task.source?.platform === "upload"))) {
          const stage = { resolution: "获取原作", transcription: "转录", summary: "整理笔记" }[task.error?.stage] || "处理";
          finish(row, `投递 #${row.ticket} 未能完成${stage}。具体原因保存在工作台，可在那里重试，或重新投递。`, null, false);
        } else {
          if (task.status === "ready") {
            const first = db.prepare("UPDATE inbox SET summary_started=1 WHERE ticket=? AND summary_started=0").run(row.ticket);
            if (first.changes) record(row.ticket, "tool", "根据时间稿整理视频笔记");
            await workbench.summarizeTask(row.task);
          }
          db.prepare("UPDATE inbox SET next_check=? WHERE ticket=?").run(Date.now() + 3000, row.ticket);
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error; // Leave the source replayable on shutdown.
      const detail = row.kind === "media" && !row.task
        ? `附件可能已失效、格式不支持或超过 ${maxIncomingVideoMiB} MiB。请重新发送，长视频可从工作台网页上传。`
        : "请检查工作台任务记录后重试。";
      finish(row, `投递 #${row.ticket} 处理失败。${detail}`, null, false);
    }
    return true;
  }

  const expireNotices = db.prepare(`UPDATE outbox SET state='expired',body='',image=NULL,image_card=NULL,image_card_batch=NULL
    WHERE expires_at<=? AND state IN ('pending','pending_image','waiting_plugin_text','waiting_plugin_image','undelivered')
    RETURNING id`);
  const nextDelivery = db.prepare(`SELECT id, body, note_id, result_ticket, result_text, state, attempts, image_resume_until, expires_at, image_first,
      image IS NOT NULL AS has_image, CASE WHEN state='pending_image' AND image_card_group IS NULL THEN image END AS image,
      attachment, attachment_kind, image_card_group, image_card_batch
    FROM outbox WHERE state IN ('pending','pending_image') AND next_try<=?
      AND NOT EXISTS (
        SELECT 1 FROM meta WHERE key='image-cards:' || outbox.image_card_group
          AND value=coalesce((SELECT value FROM meta WHERE key='context_ticket'),'')
      )
    ORDER BY id GLOB 'plugin:*', rowid LIMIT 1`);
  const deliverImageCards = createWechatImageCardDelivery({
    db, account, transport, transaction, getMeta, setMeta, delivery, render: renderImageCards,
  });

  async function resultText(row, task, ownUrl, ticket, signal) {
    if (row.result_text) return row.result_text;
    // Older queued replies only recorded the initial receipt number in the completion text.
    const original = row.result_ticket ?? Number(/^投递 #(\d+) 的笔记已完成。$/.exec(row.body)?.[1] ?? ticket);
    const name = compactVideoResultTitle({ title: workbench.readArchivedNote?.(row.note_id)?.title,
      sourceTitle: task.source?.title || task.label, platform: task.source?.platform });
    const url = await shortenVideoUrl?.(ownUrl, { signal }) ?? ownUrl;
    return rememberResultText(row.id, `${name}解析#${original} ${url}`);
  }

  function enqueueWebUploadResult() {
    if (!urlFor) return;
    const result = workbench.nextWechatUploadResult?.();
    if (!result) return;
    const title = compactVideoResultTitle({ title: result.title, platform: "upload" });
    // A restart between these writes reuses the same outbox key.
    queue("web-upload:" + result.id, `${title} · 笔记已完成`, result.id, null, null, Date.now());
    workbench.markWechatUploadResultQueued(result.id);
  }

  async function deliverOne(signal) {
    const now = Date.now();
    transaction(() => {
      for (const { id } of expireNotices.all(now)) delivery(id, "expired");
    });
    const context = getMeta("context");
    if (!context) return false;
    try { enqueueWebUploadResult(); }
    catch (error) { console.warn("网页上传笔记的微信通知入队失败，稍后重试。", error.code); }
    const contextTicket = getMeta("context_ticket");
    const row = nextDelivery.get(now);
    if (!row) return false;
    if (row.image_card_group) return deliverImageCards(row, signal);
    const imagePhase = row.state === "pending_image";
    const step = imagePhase ? "image" : row.attachment ? "attachment" : row.note_id ? "note" : "text";
    const waitingPhase = imagePhase ? "waiting_plugin_image" : "waiting_plugin_text";
    if (row.image_resume_until !== null && row.image_resume_until < Date.now()) {
      db.prepare("UPDATE outbox SET state=? WHERE id=?").run(waitingPhase, row.id);
      return true;
    }
    const manual = row.id.startsWith("manual:");
    const webUpload = row.id.startsWith("web-upload:");
    const ticket = manual ? NaN : Number(/(?:^|:)(\d+)$/u.exec(row.id)?.[1]);
    const continuedReply = row.id.startsWith("reply:continued:");
    const finalReply = row.id === `reply:${ticket}` || continuedReply || row.id.startsWith("plugin-reply:");
    const developmentPaused = row.id.startsWith("development-paused:");
    const loginCode = row.id.startsWith("workspace-code:");
    // Keep the original result delivery key so a retry after an upgrade also deduplicates.
    const deliveryId = row.note_id ? "html:" + row.id : row.state === "pending_image" ? "image:" + row.id : row.id;
    const clientId = createHash("sha256").update(JSON.stringify([account.bot, account.owner, deliveryId])).digest("hex").slice(0, 32);
    const remaining = row.expires_at === null ? Infinity : row.expires_at - Date.now();
    if (remaining <= 0) return true;
    const deliverySignal = remaining <= 2_147_483_647
      ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(remaining)])
      : signal;
    try {
      let linkedResult = false;
      let detail = "";
      if (row.note_id) {
        record(ticket, "tool", "准备视频解析结果");
        const readingUrl = urlFor ? await urlFor(row.note_id) : undefined;
        const task = await workbench.getVideoTask(row.note_id);
        linkedResult = Boolean(readingUrl);
        if (webUpload) {
          if (!readingUrl) throw new Error("网页上传笔记需要 HTTPS 阅读链接。");
          await transport.send(`${row.body}\n${readingUrl}`, context, clientId, signal);
        } else if (linkedResult) {
          await transport.send(await resultText(row, task, readingUrl, ticket, signal), context, clientId, signal);
        } else {
          const { bytes, filename } = await readResult(task);
          await transport.sendFile({ bytes, filename, context, clientId, signal });
          detail = `HTML 附件，${bytes.length} 字节。`;
        }
      } else if (row.attachment) {
        const media = { bytes: row.attachment, filename: row.body, context, clientId, signal };
        if (row.attachment_kind === "image") await transport.sendImage(media);
        else await transport.sendFile(media);
      } else if (row.state === "pending_image") {
        await transport.sendImage({ bytes: row.image, context, clientId, signal:deliverySignal });
        if (row.image_first) {
          transaction(() => {
            db.prepare("UPDATE outbox SET state='pending', attempts=0, next_try=0 WHERE id=?").run(row.id);
            delivery(row.id, "confirmed", step);
          });
          return true;
        }
      } else {
        await transport.send(row.body, context, clientId, deliverySignal);
        if (row.has_image && !row.image_first) {
          transaction(() => {
            db.prepare("UPDATE outbox SET state='pending_image', attempts=0, next_try=0 WHERE id=?").run(row.id);
            delivery(row.id, "confirmed", step);
          });
          return true;
        }
      }
      transaction(() => {
        db.prepare("UPDATE outbox SET state='sent',image=NULL,attachment=NULL,result_text=NULL,body=CASE WHEN ? THEN '' ELSE body END WHERE id=?")
          .run(Number(loginCode), row.id);
        delivery(row.id, "confirmed", step);
        const label = loginCode ? "微信已确认发送工作台登录码" :
          developmentPaused ? "微信已确认发送开发暂停通知" :
          continuedReply ? "微信已确认发送续办结果" :
          linkedResult || row.id.startsWith("browser:") ? "微信已确认发送阅读链接" :
          row.note_id ? "微信已确认发送笔记附件" : finalReply ? "微信已确认发送回复" : receiptDeliveryLabel;
        record(ticket, "delivery", label, detail, { notify: finalReply });
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deliverySignal?.aborted) return true;
      const attempts = row.attempts + 1;
      const paused = attempts >= 3 || error.apiCode !== undefined;
      if (row.has_image && row.id.startsWith("plugin:") && paused) {
        const now = Date.now();
        transaction(() => {
          db.prepare(`UPDATE outbox SET state=?,attempts=?,next_try=0,
            image_resume_until=COALESCE(image_resume_until,?) WHERE id=?`)
            .run(waitingPhase, attempts, now + 3_600_000, row.id);
          // An owner message may already have arrived while this send was in flight.
          delivery(row.id, "paused", step, error);
          if (getMeta("context_ticket") !== contextTicket) resumeImages(now);
        });
        const code = Number.isSafeInteger(error.apiCode) ? `，微信返回码 ${error.apiCode}` : "";
        console.warn(`插件图文提醒的${imagePhase ? "图片" : "正文"}发送未获确认（第 ${attempts} 次${code}），等待本人新会话。`);
        return true;
      }
      const code = Number.isSafeInteger(error.apiCode) ? ` 微信返回码 ${error.apiCode}。` : "";
      transaction(() => {
        record(ticket, "error", paused ? "微信发送未获确认，已暂停" : "微信发送未获确认，等待重试", `第 ${attempts} 次尝试。` + code);
        db.prepare(`UPDATE outbox SET state=?,attempts=?,next_try=?,
          body=CASE WHEN ? THEN '' ELSE body END,result_text=CASE WHEN ? THEN NULL ELSE result_text END,
          attachment=CASE WHEN ? THEN NULL ELSE attachment END WHERE id=?`)
          .run(paused ? "undelivered" : row.state, attempts, Date.now() + 5000 * 2 ** attempts,
            Number(loginCode && paused), Number(paused), Number(paused), row.id);
        delivery(row.id, paused ? "paused" : "retry", step, error);
      });
      console.warn(manual ? (paused ? "工作台消息未获微信确认，已暂停发送。" : "工作台消息暂未获微信确认，稍后重试。") :
        paused ? "微信回复未获确认，可在该会话发“查结果”重新获取。" : "微信回复暂未获确认，稍后重试。");
    }
    return true;
  }
  return { accept, processOne, deliverOne, notify, registerWechatCommand, registerWechatAgentTool,
    startAgentPlugins: (directory, signal) => startAgentPluginHost({ directory, tools: agentTools, signal }),
    cursor: () => getMeta("cursor") };
}

export async function runReceiver({ account, directory, dataDirectory, signal }) {
  const { openLocalWorkbench } = await import("../../local-workbench.mjs");
  const { summarizeWithCodex } = await import("../../video-notes/codex-summary.mjs");
  const { configureReadingLinks } = await import("../reading-links.mjs");
  const { publishPluginReadingPage } = await import("../plugin-reading.mjs");
  const readingLinks = await configureReadingLinks(dataDirectory);
  const dbPath = wechatReceiverDatabasePath(directory, account);
  const db = new DatabaseSync(dbPath);
  const controller = new AbortController();
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const loops = [];
  let workbench;
  let stopPlugins;
  let stopAgentPlugins;
  let health;
  let remoteWorkspace;
  try {
    ({ workbench } = openLocalWorkbench({ summarize: summarizeWithCodex }));
    remoteWorkspace = await configureRemoteWorkspace(dataDirectory, account);
    await chmod(dbPath, 0o600);
    const transport = createIlink(account);
    const shortenVideoUrl = readingLinks && process.env.WORKBENCH_WECHAT_VIDEO_SHORTLINK_PROVIDER === "suol"
      ? createSuolShortener({ origin: process.env.WORKBENCH_WECHAT_PUBLIC_BASE_URL }) : undefined;
    const receiver = createReceiver({ db, account, workbench, transport, dataDirectory,
      urlFor: readingLinks && (id => readingLinks.urlFor(workbench.resolveReadingId(id))), remoteWorkspace, shortenVideoUrl });
    if (shortenVideoUrl) console.log("微信视频解析短链已启用缩连网。");
    health = createReceiverHealth(db);
    const startup = startConfiguredPlugins({
      file: process.env.WORKBENCH_PLUGINS_FILE, signal: stop,
      onStatus: health.plugin,
      notificationScopeFor: id => notificationScope(id, account),
      notify: receiver.notify, readArchivedNote: workbench.readArchivedNote, listArchivedNotes: workbench.listArchivedNotes,
      scoreKnowledgeRelevance: workbench.wiki?.scoreKnowledgeRelevance,
      registerWechatCommand: receiver.registerWechatCommand,
      registerWechatAgentTool: receiver.registerWechatAgentTool,
      publishReadingPage: readingLinks && process.env.WORKBENCH_WECHAT_PUBLIC_PORT
        ? (pluginId, { id, html } = {}) => publishPluginReadingPage({ dataDirectory, readingLinks, pluginId, id, html })
        : undefined,
    }).then(dispose => {
      stopPlugins = dispose;
      try { stopAgentPlugins = receiver.startAgentPlugins(directory, stop); }
      catch { console.warn("网页 Agent 工具暂不可用，微信插件继续运行。"); }
    });
    async function poll() {
      let delay = 1000;
      let connected = false;
      while (!stop.aborted) {
        let batch;
        try { batch = await transport.updates(receiver.cursor(), stop); }
        catch (error) {
          if (stop.aborted) return;
          if (error.apiCode === -14) {
            health.update("rebind", "微信登录已失效，请在本机运行 pnpm wechat login 重新绑定。");
            throw new Error("微信登录已失效，请运行 login 重新绑定。");
          }
          health.update("retrying", "收件暂不可用，正在重试。");
          console.warn("微信收件暂不可用，稍后重试。");
          await sleep(delay, undefined, { signal: stop });
          delay = Math.min(60_000, delay * 2);
          continue;
        }
        // Poll immediately, but route messages only after command registrations settle.
        if (batch.msgs?.length) await startup;
        receiver.accept(batch);
        health.update("connected");
        if (!connected) {
          console.log("微信收件已连通。");
          connected = true;
        }
        delay = 1000;
        if (!batch.msgs?.length) await sleep(300, undefined, { signal: stop });
      }
    }
    async function drain(operation) {
      await startup;
      while (!stop.aborted) {
        if (!await operation(stop)) await sleep(350, undefined, { signal: stop });
      }
    }
    console.log("微信接收器已启动，只处理扫码者本人的私聊投递。");
    // Slow attachment downloads must not block a fresh query or receipt delivery.
    loops.push(startup, poll(), drain(s => receiver.processOne(s, "control")), drain(s => receiver.processOne(s, "video")),
      drain(s => receiver.processOne(s, "discovery")),
      drain(s => receiver.processOne(s, "conversation")), drain(s => receiver.processOne(s, "assistant")), drain(receiver.deliverOne));
    await Promise.all(loops);
  } finally {
    controller.abort();
    await Promise.allSettled(loops);
    health?.stop();
    try {
      try { await stopAgentPlugins?.(); }
      finally { await stopPlugins?.(); }
    } finally {
      try { await workbench?.close(); }
      finally {
        remoteWorkspace?.close();
        readingLinks?.close();
        db.close();
      }
    }
  }
}
