import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export function readGoalEvidence(store, goalId, query = "") {
  if (!store.goals.get(goalId)) throw Object.assign(new Error("找不到这个目标。"), { statusCode: 404 });
  if (typeof query !== "string" || query.length > 300) throw invalid("请使用 300 字以内的检索词。");
  const filters = { goalId, query: query.trim().split(/\s+/u).filter(Boolean) };
  return { evidence: store.readingFeedback.listEvidence(filters), observations: store.mastery.list(filters) };
}

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function text(value, label, max, required = false) {
  if (typeof value !== "string") throw invalid(`${label}需要填写文字。`);
  const trimmed = value.trim();
  if (required && !trimmed) throw invalid(`请填写${label}。`);
  if ([...trimmed].length > max) throw invalid(`${label}最多 ${max} 个字。`);
  return trimmed;
}

function fromRow(row) {
  if (!row) return null;
  const { confirmed_plan, ...fields } = row;
  return { ...fields, active: Boolean(row.active), ...(confirmed_plan ? { plan: JSON.parse(confirmed_plan) } : {}) };
}

function conflict() {
  return Object.assign(new Error("目标或访谈已经更新，请重新读取后继续。"), { statusCode: 409 });
}

function validateProposal(proposal) {
  text(proposal?.title, "目标名称", 100, true);
  text(proposal.context, "背景", 600);
  text(proposal.experience, "已有经验", 600);
  text(proposal.interests, "关注内容", 600);
  if (typeof proposal.outcome !== "string" || !proposal.outcome.trim() || !Array.isArray(proposal.stages) || !proposal.stages.length ||
      proposal.stages.some(stage => [stage?.title, stage?.approach, stage?.done_when].some(value => typeof value !== "string" || !value.trim()))) {
    throw invalid("目标计划需要成果和有完成条件的阶段。");
  }
}

export function createGoalStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, context TEXT NOT NULL DEFAULT '',
    experience TEXT NOT NULL DEFAULT '', interests TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL CHECK (active IN (0,1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS goal_interviews (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id), revision INTEGER NOT NULL,
    state TEXT NOT NULL, confirmed_plan TEXT
  )`);
  const joined = "SELECT goals.*, i.confirmed_plan FROM goals LEFT JOIN goal_interviews i ON i.goal_id=goals.id";
  const selectAll = db.prepare(joined + " ORDER BY active DESC, updated_at DESC, goals.rowid DESC");
  const selectGoal = db.prepare(joined + " WHERE goals.id=?");
  const insert = db.prepare(`INSERT INTO goals (id,title,context,experience,interests,active,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?) RETURNING *`);
  const update = db.prepare(`UPDATE goals SET title=coalesce(?,title), context=coalesce(?,context),
    experience=coalesce(?,experience), interests=coalesce(?,interests), active=coalesce(?,active),
    updated_at=CASE WHEN updated_at < ? THEN ? ELSE strftime('%Y-%m-%dT%H:%M:%fZ',updated_at,'+0.001 seconds') END
    WHERE id=? RETURNING *, (SELECT confirmed_plan FROM goal_interviews WHERE goal_id=goals.id) AS confirmed_plan`);
  const selectInterview = db.prepare(`SELECT i.revision,i.state FROM goals g
    LEFT JOIN goal_interviews i ON i.goal_id=g.id WHERE g.id=?`);
  const writeInterview = db.prepare(`INSERT INTO goal_interviews (goal_id,revision,state,confirmed_plan) VALUES (?,?,?,?)
    ON CONFLICT(goal_id) DO UPDATE SET revision=excluded.revision,state=excluded.state,
    confirmed_plan=coalesce(excluded.confirmed_plan,goal_interviews.confirmed_plan)`);

  function save(input, id) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("请填写目标信息。");
    const creating = id === undefined;
    const title = creating || input.title !== undefined ? text(input.title, "目标名称", 100, true) : null;
    const fields = [["context", "背景"], ["experience", "已有经验"], ["interests", "关注内容"]];
    const details = fields.map(([key, label]) => input[key] === undefined ? null : text(input[key], label, 600));
    if (input.active !== undefined && typeof input.active !== "boolean") throw invalid("目标启用状态需要布尔值。");
    const active = input.active === undefined ? null : Number(input.active);
    const now = new Date().toISOString();
    if (creating) return fromRow(insert.get(randomUUID(), title, ...details.map(value => value ?? ""), active ?? 1, now, now));
    if (title === null && details.every(value => value === null) && active === null) throw invalid("请提供要修改的目标信息。");
    return fromRow(update.get(title, ...details, active, now, now, id));
  }

  function get(id) { return fromRow(selectGoal.get(id)); }

  function interview(id) {
    const row = selectInterview.get(id);
    if (!row) return null;
    return row.state ? { ...JSON.parse(row.state), revision: row.revision }
      : { revision: 0, status: "new", messages: [], proposal: null };
  }

  function saveInterview(id, revision, state, { confirmation, goalUpdatedAt } = {}) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw invalid("访谈版本无效。");
    if (!["question", "proposal", "confirmed"].includes(state?.status) || !Array.isArray(state.messages) ||
        state.messages.some(message => !["agent", "user"].includes(message?.role) || typeof message.text !== "string" || !message.text.trim())) {
      throw invalid("目标访谈记录格式无效。");
    }
    if ((state.status === "confirmed") !== Boolean(confirmation) ||
        (state.status === "proposal" ? !state.proposal : state.proposal !== null)) throw invalid("目标访谈状态与草案不一致。");
    if (state.status === "proposal") validateProposal(state.proposal);

    // Model generation happens outside this transaction. Both records must still match its inputs.
    db.exec("BEGIN IMMEDIATE");
    try {
      let goal = get(id);
      if (!goal) { db.exec("COMMIT"); return null; }
      const previous = interview(id);
      if (revision !== previous.revision || (goalUpdatedAt !== undefined && goalUpdatedAt !== goal.updated_at)) throw conflict();
      const next = { status: state.status, messages: state.messages, proposal: state.proposal };
      if (state.status === "proposal") {
        if (state.goal_updated_at !== undefined && state.goal_updated_at !== goal.updated_at) throw conflict();
        next.goal_updated_at = goal.updated_at;
      } else if (state.goal_updated_at !== undefined) next.goal_updated_at = state.goal_updated_at;

      let plan = null;
      if (confirmation) {
        if (previous.status !== "proposal" || previous.goal_updated_at !== goal.updated_at ||
            !isDeepStrictEqual(previous.proposal, confirmation)) throw conflict();
        const { title, outcome, stages } = confirmation;
        plan = JSON.stringify({ title, outcome, stages });
      }
      writeInterview.run(id, revision + 1, JSON.stringify(next), plan);
      if (confirmation) {
        const { title, context, experience, interests } = confirmation;
        goal = save({ title, context, experience, interests }, id);
      }
      db.exec("COMMIT");
      return { interview: { ...next, revision: revision + 1 }, goal };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  return { list: () => selectAll.all().map(fromRow), get, save, interview, saveInterview };
}
