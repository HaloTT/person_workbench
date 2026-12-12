import { evidenceDigest, verifyVideoReferences } from "./video-references.mjs";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const aliases = [
  ["降噪", "去噪", "消噪", "去除噪声", "消除噪音"],
  ["自动字幕", "字幕识别", "智能字幕", "自动生成字幕"],
  ["语音转文字", "语音识别", "语音转写", "asr"],
  ["静音剪除", "静音剪切", "删除静音", "自动剪除静音"],
  ["人工智能", "ai"], ["大语言模型", "大模型", "llm"],
  ["帧率", "每秒帧数", "fps"], ["比特率", "码率"], ["后期剪辑", "视频剪辑"]
];
const normalize = text => text.trim().normalize("NFKC").toLowerCase();
const words = text => [...new Set(normalize(text).split(/\s+/u).filter(Boolean))];

// Explicit space-separated keywords remain conjunctive. Only natural questions lose
// question words. Multiple archive lookups are bounded even with a long alias list.
function variantsFor(query, groups) {
  const variants = [words(query)];
  function add(terms) {
    if (terms.length && !variants.some(group => group.join(" ") === terms.join(" "))) variants.push(terms);
  }
  const question = normalize(query);
  let keywords = variants[0];
  if (/[?？]|如何|什么|哪些|怎么|怎样|请问|帮我|告诉我|说说|能否|是不是|为什么|吗$|呢$/u.test(question)) {
    const cleaned = question
      .replace(/(?:我(?:的|之前|以前)?(?:收藏|保存|归档|投递|存)(?:过)?的?|在我的|我的)(?:资料|笔记|视频|知识库)?(?:中|里)?/gu, " ")
      .replace(/(?:请问|帮我|告诉我|说说|能否|是不是|为什么|有什么|有哪些|哪些|什么|怎么(?:样|做|用)?|如何|怎样|需要注意|的方法|的步骤|的原理|的区别|的含义|的用法|是吗|吗|呢|的[?？]|[，,。？！!?:：、])/gu, " ")
      .replace(/(?:是|有|在|的|做|用|了|里|中|上|方法|步骤|区别|技巧|经验|建议|注意事项|用法)\s*$/u, "");
    const terms = words(cleaned);
    if (terms.length) {
      keywords = terms;
      add(terms);
    }
  }
  for (const group of groups) {
    if (variants.length >= 7) break;
    const family = [...new Set(group.map(normalize).filter(value => value.length > 1))].sort((a, b) => b.length - a.length);
    for (const [i, term] of keywords.entries()) {
      const hit = family.find(name => term === name || (/\p{Script=Han}/u.test(name) && term.includes(name)));
      if (!hit) continue;
      for (const alternative of family) {
        if (variants.length >= 7) break;
        if (alternative !== hit) {
          const changed = keywords.slice();
          changed.splice(i, 1, term.replace(hit, () => " " + alternative + " "));
          add(words(changed.join(" ")));
        }
      }
    }
  }
  if (keywords !== variants[0] || (keywords.length === 1 && /\p{Script=Han}{4}/u.test(keywords[0]))) {
    const split = [];
    for (const word of keywords) {
      let chars = "";
      for (const row of segmenter.segment(word)) {
        if (!row.isWordLike) continue;
        if (row.segment.length === 1) { chars += row.segment; continue; }
        if (chars) split.push(chars);
        chars = "";
        split.push(row.segment);
      }
      if (chars) split.push(chars);
    }
    if (split.length > 1) add([...new Set(split)]);
  }
  return variants;
}

export function matchesKnowledge(text, query, page = "", names = []) {
  const content = normalize(text);
  const variants = variantsFor(query, names.length ? [[page, ...names], ...aliases] : aliases);
  return variants.some(terms => terms.every(term => content.includes(term)));
}

function lookup(variants, limit, select, key) {
  const hits = new Map();
  for (const terms of variants) {
    for (const row of select(terms)) {
      const id = key(row);
      if (!hits.has(id)) hits.set(id, row);
      if (hits.size === limit) return [...hits.values()];
    }
  }
  return [...hits.values()];
}

function importedExcerpts(wiki, variants, limit) {
  const excerpts = [];
  for (const { id, title, error } of wiki.transfer?.list() ?? []) {
    if (error) continue;
    let source;
    try { source = wiki.source(id); }
    catch { continue; }
    const name = normalize(title);
    const matches = [];
    for (const { start, end, text } of source.transcript) {
      const body = normalize(text);
      if (!variants.some(terms => terms.every(term => name.includes(term) || body.includes(term)))) continue;
      const exact = variants.some(terms => terms.every(term => body.includes(term)));
      matches.push({ exact, row: { task_id: id, title, text, start, end, digest: evidenceDigest(text) } });
      if (exact && matches.length >= limit) break;
    }
    excerpts.push(...matches.sort((a, b) => Number(b.exact) - Number(a.exact))
      .slice(0, limit).map((match, i) => ({ ...match, rank: i })));
  }
  return excerpts.sort((a, b) => Number(b.exact) - Number(a.exact) || a.rank - b.rank)
    .slice(0, limit).map(item => item.row);
}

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
        try {
          [verified] = wiki.verify ? wiki.verify([ref], { findById: store.findById, sources })
            : verifyVideoReferences([ref], store.findById, sources);
          if (verified.task_id.startsWith("ext-")) verified.title = sources.get(verified.task_id).title;
        }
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

    const pages = [];
    const families = [];
    const ordered = wiki.names();
    const plan = groups => variantsFor(query, [...groups, ...aliases]);
    const candidates = wiki.candidates?.(ordered, plan);
    for (const name of candidates?.names ?? ordered) {
      // A single Markdown file may be malformed or disappear after the directory listing.
      let page;
      try { page = wiki.read(name); } catch { continue; }
      pages.push(page);
      if (page.aliases?.length) families.push([name, ...page.aliases]);
    }
    const variants = candidates?.variants ?? plan(families);
    const archived = lookup(variants, limit, terms => store.searchArchivedClips(terms, limit),
      item => [item.task_id, item.start, item.end].join("/"));
    const imported = importedExcerpts(wiki, variants, limit);
    const clips = imported.length ? [...archived, ...imported].map((row, index) => {
      const body = normalize(row.text);
      const rank = index < archived.length ? index : index - archived.length;
      return { row, rank, exact: variants.some(terms => terms.every(term => body.includes(term))) };
    }).sort((a, b) => Number(b.exact) - Number(a.exact) || a.rank - b.rank).slice(0, limit).map(item => item.row) : archived;
    const feedback = lookup(variants, limit, terms => store.readingFeedback.listEvidence({ query: terms, limit }),
      item => [item.task_id, item.question_id].join("/"));
    const observations = lookup(variants, limit, terms => store.mastery.list({ query: terms, limit }), item => item.id);
    const points = [];
    const questions = [];

    function collect(results, page, item, body) {
      const text = normalize(body);
      const content = [page.name, ...(page.aliases ?? [])].map(normalize).join(" ") + " " + text;
      let score = -1;
      for (const [i, terms] of variants.entries()) {
        if (terms.every(term => content.includes(term))) {
          score = Math.max(score, terms.filter(term => text.includes(term)).length / terms.length * 10 + (i === 0 ? 1 : 0));
        }
      }
      if (score >= 0) results.push({ score, entry: { page: page.name, ...item,
        ...(page.aliases?.length ? { aliases: page.aliases } : {}) } });
    }

    for (const page of pages) {
      for (const item of page.points) collect(points, page, item, item.text);
      for (const item of page.questions) collect(questions, page, item, item.question + " " + item.answer);
    }

    const sources = new Map();
    function best(results, requireSource) {
      const selected = [];
      for (const { entry } of results.sort((a, b) => b.score - a.score)) {
        const references = new Map();
        for (const ref of entry.refs) {
          let verified;
          try {
            [verified] = wiki.verify ? wiki.verify([ref], { findById: store.findById, sources })
              : verifyVideoReferences([ref], store.findById, sources);
          } catch (error) {
            if (error.code) throw error;
            continue;
          }
          if (verified) references.set([verified.task_id, verified.start, verified.end].join("/"), verified);
        }
        if (requireSource && !references.size) continue;
        selected.push({ ...entry, refs: [...references.values()] });
        if (selected.length === limit) break;
      }
      return selected;
    }
    return { clips, points: best(points, true), questions: best(questions, false), feedback, observations };
  };
}
