import { knowledgeTerms, searchWiki } from "./search.mjs";
import { comparisonLabels } from "./personalization.mjs";
import { importedDocuments, importedRanges } from "./library-store.mjs";

const kinds = ["notes", "clips", "external", "points", "questions", "feedback", "observations", "personal", "comparisons"];

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function day(value) {
  if (!value) return null;
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) invalid("请选择有效的归档日期。");
  const stamp = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== value) invalid("归档日期不存在。");
  return stamp - 8 * 3_600_000;
}

function filters(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("请填写查询条件。");
  const { query = "", goal = "", source = "", tag = "", read = "", kind = "", from = "", to = "", page = 1 } = input;
  if (![query, goal, source, tag, read, kind, from, to].every(v => typeof v === "string" && v.length <= 300) ||
      (kind && !kinds.includes(kind)) || !["", "read", "unread"].includes(read) ||
      !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) invalid("请检查查询条件，关键词最多 300 字。");
  if (from && to && from > to) invalid("归档开始日期不能晚于结束日期。");
  return { terms: knowledgeTerms(query), goalId: goal || null, source, tag, read, kind, page,
    start: day(from), end: to ? day(to) + 86_400_000 : null };
}

function snippet(text, terms) {
  const lower = text.toLowerCase();
  const found = terms.map(term => lower.indexOf(term)).filter(index => index >= 0);
  const start = Math.max(0, (found.length ? Math.min(...found) : 0) - 60);
  const excerpt = text.slice(start, start + 380);
  return (start ? "…" : "") + excerpt + (start + excerpt.length < text.length ? "…" : "");
}

function observations(store, terms, goalId, taskIds, offset, limit) {
  const rows = [];
  for (let cursor = 0; rows.length < limit; cursor += 100) {
    const batch = store.mastery.list({ query: terms, goalId, limit: 100, offset: cursor });
    for (const item of batch) {
      const refs = item.refs.filter(ref => !taskIds || taskIds.has(ref.task_id));
      if (taskIds && !refs.length) continue;
      if (offset > 0) { offset--; continue; }
      rows.push({ ...item, refs });
      if (rows.length === limit) break;
    }
    if (batch.length < 100) break;
  }
  return rows;
}

export function createLibrary({ store, wiki }) {
  const library = store.library;
  function search(input) {
    const { terms, goalId, source, tag, read, kind, page, start, end } = filters(input);
    const catalog = library.notes();
    const linked = goalId && library.linkedNotes(goalId);
    const documents = importedDocuments(wiki);
    if (goalId && documents.length) {
      for (const name of wiki.names()) {
        let page;
        try { page = wiki.read(name); } catch { continue; }
        if (!page.goals?.includes(goalId)) continue;
        for (const item of [...page.points, ...page.questions]) {
          for (const ref of item.refs) {
            if (!ref.task_id.startsWith("ext-") || linked.has(ref.task_id)) continue;
            try { if (wiki.verify([ref]).length) linked.add(ref.task_id); }
            catch { /* Only current source versions establish a goal link. */ }
          }
        }
      }
    }
    const external = tag || read || (source && source !== "external") ? [] : documents.filter(item =>
      (!goalId || linked.has(item.task_id)) && (start === null || item.archived_at >= start) &&
      (end === null || item.archived_at < end));
    const notes = catalog.filter(note =>
      (!goalId || linked.has(note.task_id) || note.points.some(point => point.goal_id === goalId)) &&
      (!source || note.platform === source) && (!tag || note.tags.includes(tag)) &&
      (!read || (read === "read") === (note.read_at !== null)) &&
      (start === null || (note.archived_at !== null && note.archived_at >= start)) &&
      (end === null || (note.archived_at !== null && note.archived_at < end)));
    const noteFilter = Boolean(source || tag || read || start !== null || end !== null);
    const taskIds = noteFilter || goalId ? new Set(notes.map(note => note.task_id)) : null;
    const ids = taskIds && [...taskIds];
    for (const document of external) taskIds?.add(document.task_id);
    const byId = new Map([...catalog, ...documents].map(note => [note.task_id, note]));
    const facet = values => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
    const facets = {
      goals: store.goals.list().map(({ id, title }) => ({ id, title })),
      sources: facet([...catalog.map(note => note.platform), documents.length && "external"]),
      tags: facet(catalog.flatMap(note => note.tags))
    };
    // Browsing starts with one result per note. A keyword also searches inside every kind of source.
    const selected = kind ? [kind] : terms.length ? kinds : ["notes", "external"];
    const size = terms.length && !kind ? 4 : 15;
    const offset = (page - 1) * size;
    const limit = size + 1;
    const groups = {};
    let more = false;
    function collect(group, rows, render) {
      if (!selected.includes(group) || !rows.length) return;
      if (rows.length > size) more = true;
      groups[group] = rows.slice(0, size).map(render);
    }
    function matches(text) {
      const lower = text.toLowerCase();
      return terms.every(term => lower.includes(term));
    }
    function noteMeta({ task_id, title, platform, tags, read_at, archived_at }) {
      return { task_id, title, platform, tags, read: read_at !== null, archived_at };
    }
    function references(refs) {
      return refs.map(ref => ({ ...ref, title: ref.title || byId.get(ref.task_id)?.title }));
    }
    if (selected.includes("notes")) {
      collect("notes", notes.filter(note => matches([note.title, note.summary, ...note.tags].join(" ")))
        .slice(offset, offset + limit), note => ({ ...noteMeta(note), text: snippet(note.summary, terms),
          comparisons: selected.includes("comparisons") ? [] :
            library.comparisons(note.task_id, note.points.filter(point => !goalId || point.goal_id === goalId)) }));
    }
    if (selected.includes("personal")) {
      collect("personal", library.personalTexts(terms, ids, limit, offset), row =>
        ({ ...noteMeta(byId.get(row.task_id)), text: snippet(row.text, terms) }));
    }
    if (selected.includes("clips")) {
      collect("clips", store.searchArchivedClips(terms, limit, { ids, offset }), row =>
        ({ ...noteMeta(byId.get(row.task_id)), text: snippet(row.text, terms), start: row.start, end: row.end }));
    }
    if (selected.includes("external") && external.length) {
      collect("external", importedRanges(wiki, external, terms, offset, limit), row => row);
    }
    if (selected.includes("comparisons")) {
      const pairs = [];
      for (const note of notes) {
        for (const point of note.points) {
          if (goalId && point.goal_id !== goalId) continue;
          if (matches([note.title, point.goal_title, point.title, point.reason, point.comparison?.title].join(" "))) {
            pairs.push({ note, point });
          }
        }
      }
      collect("comparisons", pairs.slice(offset, offset + limit), ({ note, point }) => ({
        ...noteMeta(note), comparisons: library.comparisons(note.task_id, [point])
      }));
    }
    if (selected.includes("points") || selected.includes("questions")) {
      const results = searchWiki({ wiki, store }, terms, { taskIds, limit, offset });
      for (const group of ["points", "questions"]) collect(group, results[group], item => ({
        ...item, refs: references(item.refs)
      }));
    }
    if (selected.includes("feedback")) {
      collect("feedback", store.readingFeedback.listEvidence({ query: terms, goalId, ids, limit, offset }), row => ({
        title: row.topic, text: row.evidence.quote, goal_title: row.goal_title, correct: row.correct,
        answered_at: row.answered_at, refs: references([{ task_id: row.task_id, start: row.evidence.start, end: row.evidence.end }])
      }));
    }
    if (selected.includes("observations")) {
      // An observation can belong to a goal without citing a video.
      collect("observations", observations(store, terms, goalId, noteFilter ? taskIds : null, offset, limit), row => ({
        title: row.topic, text: row.text, goal_title: row.goal_title, observed_at: row.observed_at, refs: references(row.refs),
        ...(row.practice && { practice: { channel: row.practice.channel, stage: row.practice.stage,
          stage_title: row.practice.stage_title, review: row.practice.review } })
      }));
    }
    return { groups, facets, more, page, comparisonLabels };
  }
  return { search, comparisons: id => ({ points: library.comparisons(id), comparisonLabels }), correct: library.correct };
}
