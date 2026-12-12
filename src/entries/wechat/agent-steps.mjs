import { createHash } from "node:crypto";

const maxSteps = 8;
const timeLimit = 240_000;

export function createWechatAgentSteps(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS wechat_agent_steps(
    ticket INTEGER NOT NULL, id TEXT NOT NULL, request TEXT NOT NULL, result TEXT, PRIMARY KEY(ticket,id)
  )`);
  const list = db.prepare("SELECT id,request,result FROM wechat_agent_steps WHERE ticket=? ORDER BY rowid");
  const add = db.prepare("INSERT INTO wechat_agent_steps(ticket,id,request) VALUES(?,?,?)");
  const save = db.prepare("UPDATE wechat_agent_steps SET result=? WHERE ticket=? AND id=?");
  const remove = db.prepare("DELETE FROM wechat_agent_steps WHERE ticket=?");

  async function run({ ticket, messageId, signal, interpret, execute, allow }) {
    const timeout = AbortSignal.timeout(timeLimit);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const rows = list.all(ticket);
    const steps = [];
    async function perform({ id, request, result }) {
      const call = JSON.parse(request);
      const outcome = result ? JSON.parse(result) : await execute(call, id, stop);
      if (!result) save.run(JSON.stringify(outcome), ticket, id);
      steps.push({ ...call, ...outcome });
    }
    function finish(text, includeFailures = !text) {
      const completed = new Set(steps.filter(step => step.ok && step.operationKey)
        .map(step => JSON.stringify([step.toolId, step.operationKey])));
      const receipts = steps.filter(step => {
        const recovered = step.operationKey && completed.has(JSON.stringify([step.toolId, step.operationKey]));
        return (step.ok || ((includeFailures || step.effect === "write") && !recovered)) &&
          (step.effect === "write" || step.action === "web_search" || includeFailures);
      });
      const body = [...receipts.map(step => step.text), text].filter(Boolean);
      return { action: "reply", text: [...new Set(body)].join("\n\n").slice(0, 3000) };
    }

    try {
      for (const row of rows) await perform(row);
      for (;;) {
        stop.throwIfAborted();
        const reply = await interpret(steps, stop);
        const call = allow(reply, steps.length > 0);
        if (!call) {
          if (!steps.length) return reply;
          if (reply.action === "agent_tool") return { ...reply, prefix: finish("", false).text };
          return finish(reply.text);
        }
        if (steps.length >= maxSteps) return finish("这轮先交付已完成的结果，其余步骤还没有完成。", true);
        const request = JSON.stringify(call);
        const id = createHash("sha256").update(JSON.stringify([messageId, call.action, call.toolId, call.args ?? call.query])).digest("hex");
        if (rows.some(row => row.id === id)) return finish("这项操作已经尝试过，以上是目前拿到的结果。", true);
        add.run(ticket, id, request);
        const row = { id, request };
        rows.push(row);
        await perform(row);
      }
    } catch (error) {
      if (signal?.aborted || !steps.length) throw error;
      return finish("这轮处理提前结束，以上是已返回的结果。", true);
    }
  }

  return { run, clear: ticket => remove.run(ticket) };
}
