import { verifyVideoReferences } from "./video-references.mjs";

export function knowledgeTerms(query) {
  return [...new Set(query.trim().toLowerCase().split(/\s+/u).filter(Boolean))];
}

export function searchWiki({ wiki, store }, terms, { limit, offset = 0, taskIds = null }) {
  const points = [];
  const questions = [];

  function collect(results, page, item, body) {
    const text = body.toLowerCase();
    const content = page.toLowerCase() + " " + text;
    if (!terms.every(term => content.includes(term))) return;
    const score = terms.filter(term => text.includes(term)).length;
    results.push({ score, entry: { page, ...item } });
  }

  for (const name of wiki.names()) {
    let page;
    // A single Markdown file may be malformed or disappear after the directory listing.
    try { page = wiki.read(name); } catch { continue; }
    for (const item of page.points) collect(points, name, item, item.text);
    for (const item of page.questions) collect(questions, name, item, item.question + " " + item.answer);
  }

  const sources = new Map();
  function best(results, requireSource) {
    const selected = [];
    let offsetRemaining = offset;
    for (const { entry } of results.sort((a, b) => b.score - a.score)) {
      const references = new Map();
      for (const ref of entry.refs) {
        let verified;
        try { [verified] = verifyVideoReferences([ref], store.findById, sources); }
        catch (error) {
          if (error.code) throw error;
          continue;
        }
        if (taskIds && !taskIds.has(verified.task_id)) continue;
        references.set(`${verified.task_id}/${verified.start}/${verified.end}`, verified);
      }
      if ((requireSource || taskIds) && !references.size) continue;
      if (offsetRemaining > 0) { offsetRemaining--; continue; }
      selected.push({ ...entry, refs: [...references.values()] });
      if (selected.length === limit) break;
    }
    return selected;
  }
  return { points: best(points, true), questions: best(questions, false) };
}

export function createKnowledgeSearch({ wiki, store }) {
  return function search(query, { limit = 8 } = {}) {
    if (typeof query !== "string" || !query.trim() || query.length > 300 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
      throw Object.assign(new Error("请输入 1 至 300 字的知识库关键词，每类结果可取 1 至 20 条。"), { statusCode: 400 });
    }
    const terms = knowledgeTerms(query);
    const clips = store.searchArchivedClips(terms, limit);
    const feedback = store.readingFeedback.listEvidence({ query: terms, limit });
    const observations = store.mastery.list({ query: terms, limit });
    return { clips, ...searchWiki({ wiki, store }, terms, { limit }), feedback, observations };
  };
}
