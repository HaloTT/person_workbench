import { join } from "node:path";
import { DevelopmentConflict } from "./assistant.mjs";
import { CodexGenerationError } from "../../video-notes/codex-summary.mjs";

const minute = 60_000;
export const developmentLimits = Object.freeze({ round: 30 * minute, total: 60 * minute, quiet: 5 * minute, stalled: 12 * minute });

export function needsNewPlan(row) {
  // Older runs could misclassify edits to the same file as an external change. Recheck those drafts once.
  return row.blocked && row.reason !== "受影响的源码已变化，需要重新核对方案。";
}

export function createDevelopmentJobs(db, { checkpointDirectory, now = Date.now, watch = tick => {
  const timer = setInterval(tick, 5000);
  return () => clearInterval(timer);
} }) {
  db.exec(`CREATE TABLE IF NOT EXISTS development_runs(
    ticket INTEGER PRIMARY KEY, attempt INTEGER NOT NULL DEFAULT 0, elapsed INTEGER NOT NULL DEFAULT 0,
    started INTEGER, heartbeat INTEGER, progressed INTEGER, stage TEXT, reason TEXT, blocked INTEGER NOT NULL DEFAULT 0,
    next_state TEXT
  )`);
  const read = db.prepare("SELECT * FROM development_runs WHERE ticket=?");
  const save = db.prepare(`UPDATE development_runs SET elapsed=?,started=NULL,heartbeat=NULL,reason=?,blocked=?,next_state=? WHERE ticket=?`);
  const elapsedAt = (row, end) => {
    const elapsed = row.elapsed + (row.started === null ? 0 : Math.max(0, Math.min(developmentLimits.round, end - row.started)));
    return elapsed;
  };
  return {
    add(ticket) { db.prepare("INSERT OR IGNORE INTO development_runs(ticket) VALUES(?)").run(ticket); },
    has(ticket) { return Boolean(read.get(ticket)); },
    recover(ticket) {
      const row = read.get(ticket);
      if (!row) return null;
      if (row.next_state) return row.next_state;
      const reason = "本机服务重启，已保留可恢复的进度。";
      const used = elapsedAt(row, row.heartbeat ?? now());
      const state = used >= developmentLimits.total ? "assistant_paused" : "new";
      save.run(used, reason, 0, state, ticket);
      return state;
    },
    status(ticket, state) {
      const row = read.get(ticket);
      if (!row) return null;
      const lines = [`开发任务 #${ticket} ${state === "assistant_paused" ? "已暂停" : state === "assistant_running" ? "正在处理" : "已排队"}。`];
      if (row.stage) lines.push("最近进展：" + row.stage + "（北京时间 " +
        new Date(row.progressed).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "）。");
      if (row.reason) lines.push(row.reason);
      if (state === "assistant_running" && now() - Math.max(row.progressed ?? 0, row.started ?? 0) >= developmentLimits.quiet) {
        lines.push("超过 5 分钟没有新的可见进展，仍在等待开发进程。");
      }
      if (state === "assistant_paused" && !needsNewPlan(row)) lines.push(`回复「继续开发任务 #${ticket}」可重新校验并继续。`);
      return lines.join("\n");
    },
    resume(ticket) {
      if (needsNewPlan(read.get(ticket))) return false;
      db.prepare("UPDATE development_runs SET elapsed=0,reason=NULL,blocked=0,next_state=NULL WHERE ticket=?").run(ticket);
      return true;
    },
    async run(ticket, signal, execute, onActivity) {
      const started = now();
      const claim = db.prepare(`UPDATE development_runs SET attempt=attempt+1,started=?,heartbeat=?,reason=NULL,next_state=NULL
        WHERE ticket=? RETURNING *`).get(started, started, ticket);
      const round = Math.min(developmentLimits.round, Math.max(0, developmentLimits.total - claim.elapsed));
      if (round === 0) return { state: "assistant_paused", attempt: claim.attempt };
      const controller = new AbortController();
      const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      let progressed = started;
      let quiet = false;
      let reason;
      const advance = stage => {
        if (stop.aborted) return;
        progressed = now();
        quiet = false;
        db.prepare("UPDATE development_runs SET progressed=?, stage=?, heartbeat=? WHERE ticket=?")
          .run(progressed, stage, progressed, ticket);
      };
      const unwatch = watch(() => {
        const time = now();
        db.prepare("UPDATE development_runs SET heartbeat=? WHERE ticket=?").run(time, ticket);
        if (stop.aborted) return;
        if (time - progressed >= developmentLimits.stalled) reason = "长时间无可见进展";
        else if (time - started >= round) reason = "本轮时间额度用完";
        if (reason) { controller.abort(); return; }
        if (!quiet && time - progressed >= developmentLimits.quiet) {
          quiet = true;
          onActivity("decision", "超过 5 分钟没有新的可见进展，仍在等待开发进程");
        }
      });
      try {
        let noDraft = false;
        const answer = await execute({ signal: stop, timeoutMs: round, onProgress: advance, onNoDraft() { noDraft = true; },
          checkpointPath: join(checkpointDirectory, ticket + ".sqlite") });
        stop.throwIfAborted();
        if (noDraft) {
          advance("未生成草案");
          save.run(elapsedAt(claim, now()), String(answer).slice(0, 1000), 0, "assistant_paused", ticket);
          return { state: "assistant_paused", attempt: claim.attempt };
        }
        return { answer };
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof CodexGenerationError && error.reason === "timeout" && !reason) {
          reason = now() - progressed >= developmentLimits.stalled ? "长时间无可见进展" : "本轮时间额度用完";
        }
        const blocked = error instanceof DevelopmentConflict;
        const expired = reason === "本轮时间额度用完";
        const message = blocked ? error.message : reason === "长时间无可见进展"
          ? "连续 12 分钟没有新的可见进展，疑似卡住，已停止本轮。"
          : expired ? "本轮时间额度用完，已保留可恢复的进度。"
          : error instanceof CodexGenerationError && error.reason === "missing-cli" ? "开发进程启动失败，找不到 Codex CLI。"
          : error instanceof CodexGenerationError ? "开发进程退出或未返回可读结果。"
          : "处理开发草案时发生错误，已保留可恢复的进度。";
        const row = read.get(ticket);
        const used = elapsedAt(row, expired ? started + round : now());
        const state = expired && used < developmentLimits.total ? "new" : "assistant_paused";
        const detail = expired && state === "assistant_paused" ? "已用完本次 60 分钟运行额度，已保留可恢复的进度。" : message;
        save.run(used, detail, Number(blocked), state, ticket);
        return { state, attempt: claim.attempt };
      } finally { unwatch(); }
    },
  };
}
