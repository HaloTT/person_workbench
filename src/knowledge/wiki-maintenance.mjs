import { applyProposal, combinePoints, inspectCitations, normalizeTopic } from "./wiki-ingest.mjs";

export function readWikiPages(wiki) {
  const pages = [];
  for (const name of wiki.names()) {
    try { pages.push(wiki.read(name)); }
    catch { /* Keep malformed pages on disk and surface the problem in check(). */ }
  }
  return pages;
}

function versioned(page) {
  return { ...page, base_revision: page.revision };
}

function requireCurrent(page, revision) {
  if (!page || page.revision !== revision) {
    throw Object.assign(new Error("页面已变化，请刷新后重新核对。"), { statusCode: 409 });
  }
}

function move(wiki, { action, name, to, revision, index }) {
  const pages = wiki.names().map(wiki.read);
  const old = pages.find(page => page.name === name);
  requireCurrent(old, revision);
  if (typeof to !== "string" || !to.trim() || to !== to.trim() || to.toLowerCase() === name.toLowerCase()) {
    throw new Error("请使用新的有效主题名称。");
  }
  const target = pages.find(page => page.name === to);
  if (action === "merge") {
    if (!target || target.kind !== old.kind) throw new Error("请选取同类主题进行合并。");
  } else if (target) throw new Error("已经有同名主题。");
  if (action === "split") {
    if (!Number.isInteger(index) || !old.points[index] || old.points.length < 2) throw new Error("请选择可拆分的知识点。");
    const [point] = old.points.splice(index, 1);
    old.related.push(to);
    return wiki.commit([versioned(old), { name: to, type: old.type, goals: old.goals, points: [point], related: [name] }], action);
  }
  const next = target ? {
    ...target, points: combinePoints([...target.points, ...old.points]), questions: [...target.questions, ...old.questions],
    summary: [...new Set([target.summary, old.summary].filter(Boolean))].join("\n"),
    aliases: [...(target.aliases ?? []), ...(old.aliases ?? []), name],
    goals: [...(target.goals ?? []), ...(old.goals ?? [])], related: [...target.related, ...old.related],
    relations: [...(target.relations ?? []), ...(old.relations ?? [])], starred: target.starred || old.starred
  } : { ...old, name: to, aliases: [...(old.aliases ?? []), name], revision: null };
  const remap = value => value === name ? to : value;
  function update(page) {
    return { ...versioned(page), related: page.related.map(remap).filter(link => link !== page.name),
      relations: (page.relations ?? []).map(link => ({ ...link, name: remap(link.name) })).filter(link => link.name !== page.name) };
  }
  const backlinks = pages.filter(page => page !== old && page !== target && page.related.includes(name));
  return wiki.commit([update(next), ...backlinks.map(update), { name, base_revision: revision, remove: true }], action);
}

function decide(wiki, state, { id, accept }) {
  const row = state.reviews().find(entry => entry.id === id);
  if (!row || typeof accept !== "boolean") throw new Error("请刷新后核对待确认的更新。");
  if (accept) {
    const page = wiki.names().includes(row.name) ? wiki.read(row.name) :
      { name: row.name, kind: "topic", type: row.proposal.type, points: [], questions: [] };
    const repair = inspectCitations(wiki, page);
    if (row.kind === "stale") {
      if (row.id !== repair?.review.id) throw new Error("引用状态已变化，请重新检查。");
      wiki.save(versioned(repair.next), "复核失效引用");
    } else {
      if (repair) throw new Error("请先确认该页的出处变动。");
      if (row.before && !page.points.some(point => point.text === row.before)) {
        throw new Error("原知识点已经变化，不能直接确认。请重新整理该来源。");
      }
      applyProposal(page, row.proposal);
      wiki.save(versioned(page), "accept");
    }
  }
  state.decide(id, accept);
}

export function checkWiki(wiki, state) {
  const report = wiki.check();
  const pages = readWikiPages(wiki);
  const seen = new Map();
  const sources = new Map();
  function compare(key, page) {
    const name = seen.get(key);
    if (name && name !== page.name) report.warnings.push("「" + name + "」与「" + page.name + "」可能重复，建议对照后合并。");
    seen.set(key, page.name);
  }
  for (const page of pages) {
    const repair = inspectCitations(wiki, page, sources);
    if (repair) state.propose(repair.review);
    for (const label of [page.name, ...(page.aliases ?? [])]) compare(normalizeTopic(label), page);
    for (const point of page.points) {
      compare(normalizeTopic(point.text), page);
      if (/(最新|目前|现阶段|当前版本|截至|今年|本月|定价|限时|[vV]\d+\.\d+)/u.test(point.text)) {
        report.warnings.push("「" + page.name + "」含时效性信息，请核对版本或日期：" + point.text.slice(0, 70));
      }
      if (/^不同观点：/u.test(point.text)) report.warnings.push("「" + page.name + "」有并列观点，请比较各自的条件。");
    }
    if (page.questions.some(q => !q.refs.length)) report.warnings.push("「" + page.name + "」有待核实的答复。");
  }
  for (const item of state.reviews()) report.warnings.push("「" + item.name + "」待确认：" + item.reason);
  report.warnings = [...new Set(report.warnings)];
  report.checked_at = new Date().toISOString();
  wiki.rebuild();
  state.set("report", report);
  return report;
}

export function maintainWiki(wiki, state, input) {
  return state.atomic(() => {
    const { action, id, token, mode } = input;
    switch (action) {
      case "check": return checkWiki(wiki, state);
      case "rename": case "merge": case "split": return move(wiki, input);
      case "decide": return decide(wiki, state, input);
      case "undo": return wiki.undo(id);
      case "file-answer": {
        const { name, to, index } = input;
        const from = wiki.read(name);
        const topic = wiki.read(to);
        const qa = Number.isInteger(index) && from.questions[index];
        if (from.kind !== "qa" || topic.kind !== "topic" || !qa?.refs.length) {
          throw new Error("请选择已有出处的问答和对应主题。");
        }
        const duplicate = topic.questions.some(row => row.question === qa.question && row.answer === qa.answer);
        if (!duplicate) topic.questions.push(qa);
        from.related.push(to);
        return wiki.commit([versioned(topic), versioned(from)], "归入主题");
      }
      case "star": {
        const page = wiki.read(input.name);
        return wiki.save({ ...versioned(page), starred: !page.starred }, action);
      }
      case "edit": {
        const { page } = input;
        requireCurrent(wiki.read(page.name), page.revision);
        return wiki.save({ ...versioned(page), relations: page.relations?.filter(link => page.related.includes(link.name)) }, action);
      }
      case "settings": {
        if (typeof input.auto !== "boolean" || typeof input.weekly !== "boolean") throw new Error("请确认知识库设置。");
        state.set("settings", { auto: input.auto, weekly: input.weekly });
        return state.settings();
      }
      case "backup": return wiki.transfer.backup();
      case "preview": return wiki.transfer.preview(id);
      case "sync": case "restore": {
        const replacing = action === "restore" || mode === "pull";
        if (replacing && state.jobs().some(job => ["running", "queued"].includes(job.status))) {
          throw new Error("请在整理任务完成后再恢复备份。");
        }
        const before = replacing ? readWikiPages(wiki) : [];
        const result = action === "restore" ? wiki.transfer.restore(id, token) : wiki.transfer.sync(mode, token);
        if (replacing) {
          const restored = new Map(readWikiPages(wiki).map(p => [p.name, p.revision]));
          const affected = before.filter(p => p.revision !== restored.get(p.name))
            .flatMap(page => page.points.flatMap(point => point.refs.map(ref => ref.task_id)));
          state.invalidate(new Set(affected));
        }
        return result;
      }
      default: throw new Error("不支持的知识库操作。");
    }
  });
}
