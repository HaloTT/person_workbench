import { evidenceDigest } from "./video-references.mjs";
import { createKnowledgeSearch } from "./search.mjs";
import { answerKnowledge } from "./cited-answer.mjs";
import { wikiInsights } from "./wiki-insights.mjs";
import { checkWiki, maintainWiki, readWikiPages } from "./wiki-maintenance.mjs";
import { extractWikiPoints, publishWikiPoints } from "./wiki-ingest.mjs";

const week = 7 * 24 * 3600_000;
const fingerprint = rows => evidenceDigest(JSON.stringify(rows));
const fail = message => { throw new Error(message); };

export function createWikiService({ store, wiki, searchKnowledge = createKnowledgeSearch({ store, wiki }),
  searchWeb, generate, worker = true }) {
  const state = store.wikiState;
  const lifetime = new AbortController();
  let running;
  let active;
  let timer;
  let nextCheck = 0;

  function material(id) {
    const { source, note, transcript } = wiki.source(id);
    // Prefer original words. Only use the archived note if the source lacks a timed transcript.
    const rows = transcript.length ? transcript :
      note.cleaned_transcript?.length ? note.cleaned_transcript :
      note.highlights.map(({ start, end, summary }) => ({ start, end, text: summary }));
    return { id, title: note?.title || source.title || id, rows, fingerprint: fingerprint(rows) };
  }

  function sources() {
    const video = store.listArchivedSources("", -1, 0).map(({ task_id, title }) => ({
      id: task_id, title: title || task_id, personal: Boolean(store.readingFeedback.getPersonalText(task_id).text.trim())
    }));
    return [...video, ...wiki.transfer.list()];
  }

  function snapshot() {
    const pages = readWikiPages(wiki);
    const list = sources();
    const titles = new Map(list.map(row => [row.id, row.title]));
    const label = ref => ({ ...ref, title: titles.get(ref.task_id) });
    for (const page of pages) {
      for (const point of [...page.points, ...page.questions]) point.refs = point.refs.map(label);
    }
    return {
      pages, sources: list, jobs: state.jobs(), settings: state.settings(),
      reviews: state.reviews().map(({ proposal, ...row }) => ({ ...row, refs: row.refs.map(label) })),
      history: wiki.history(), report: state.get("report"), insights: wikiInsights({ store, pages }),
      backups: wiki.transfer.backups(), configured: wiki.transfer.configured
    };
  }

  async function processJob(job) {
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    active = { id: job.id, controller };
    const renew = setInterval(() => {
      try { if (!state.renew(job)) controller.abort(); }
      catch (error) { controller.abort(error); }
    }, 25_000).unref();
    try {
      const data = material(job.id);
      if (data.fingerprint !== job.fingerprint) fail("来源已更新，请重新整理。");
      const pages = readWikiPages(wiki);
      const goals = store.goals.list().filter(g => g.active).map(({ id, title }) => ({ id, title }));
      const proposals = await extractWikiPoints({ ...data, pages, goals, signal, generate });
      signal.throwIfAborted();
      state.atomic(() => {
        if (!state.current(job)) return;
        if (data.fingerprint !== material(job.id).fingerprint) fail("整理期间原文有变动，请重试。");
        const live = readWikiPages(wiki);
        const versions = new Map(live.map(page => [page.name, page.revision]));
        if (pages.some(page => page.kind !== "qa" && versions.get(page.name) !== page.revision) ||
          live.some(page => page.kind !== "qa" && !pages.some(old => old.name === page.name))) {
          fail("整理期间主题有变动，请重新对照。");
        }
        publishWikiPoints(wiki, state, live, proposals);
        state.finish(job, "done");
      });
    } catch (error) {
      const reason = String(error.message).replace(/(?:https?|file):\/\/\S+/gi, "[地址]").slice(0, 400);
      state.finish(job, lifetime.signal.aborted ? "queued" : "failed", lifetime.signal.aborted ? null : reason);
    } finally {
      active = undefined;
      clearInterval(renew);
    }
  }

  async function processQueue() {
    while (!lifetime.signal.aborted) {
      const job = state.claim();
      if (!job) return;
      await processJob(job);
    }
  }

  function drain() {
    return running ??= processQueue().finally(() => { running = undefined; });
  }

  function wake() {
    if (!worker || lifetime.signal.aborted) return;
    void drain().catch(error => console.warn("Wiki 整理队列暂不可用", error.code));
  }

  function archived(task) {
    if (!state.settings().auto) return;
    state.enqueue(material(task.id));
    wake();
  }

  async function importSource(input) {
    const record = await wiki.transfer.importSource(input);
    state.enqueue(material(record.id));
    wake();
    return { id: record.id };
  }

  async function ask(input) {
    const { query, previousQuery, publicQuery } = input;
    const result = await answerKnowledge({ searchKnowledge, query, previousQuery, publicQuery, generate, searchWeb, signal: lifetime.signal });
    if (input.save === true && result.refs.length) {
      const name = "问答-" + fingerprint([query, result.answer, result.refs]).slice(0, 24);
      const question = { question: query, answer: result.answer, refs: result.refs };
      wiki.save({ name, kind: "qa", questions: [question], related: result.related }, "answer");
      result.saved = name;
    }
    return result;
  }

  async function action(input) {
    if (!input || typeof input.action !== "string" || lifetime.signal.aborted) fail("请指定知识库操作。");
    const { id, limit = 5 } = input;
    switch (input.action) {
      case "ask": return ask(input);
      case "batch": {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail("批次大小须在 1 到 50 之间。");
        let count = 0;
        for (const source of sources()) {
          if (source.error) continue;
          if (state.enqueue(material(source.id))) count++;
          if (count === limit) break;
        }
        wake();
        return { queued: count };
      }
      case "retry": {
        const queued = state.enqueue(material(id), true);
        wake();
        return { queued };
      }
      case "skip": {
        state.atomic(() => {
          if (!state.skip(id)) {
            state.enqueue(material(id));
            state.skip(id);
          }
        });
        if (id === active?.id) active.controller.abort();
        return;
      }
      case "personal": {
        const { text } = store.readingFeedback.getPersonalText(id);
        if (!text.trim()) fail("该笔记没有个人文字。");
        return importSource({ title: ("个人自述 · " + material(id).title).slice(0, 160), text });
      }
      case "import": return importSource(input);
      default: return maintainWiki(wiki, state, input);
    }
  }

  function tick() {
    wake();
    if (Date.now() < nextCheck) return;
    nextCheck = Date.now() + 3600_000;
    try {
      if (state.settings().weekly && wiki.names().length) state.atomic(() => {
        const last = Date.parse(state.get("report")?.checked_at);
        if (!last || Date.now() - last >= week) checkWiki(wiki, state);
      });
    } catch (error) { console.warn("Wiki 定期检查失败", error.code); }
  }

  if (worker) {
    timer = setInterval(tick, 15_000).unref();
    wake();
  }

  async function close() {
    clearInterval(timer);
    lifetime.abort();
    await running;
  }
  // Only return per-article matches. The caller never receives personal answers or goal text.
  function scoreKnowledgeRelevance(texts) {
    if (!Array.isArray(texts) || texts.length > 2000 ||
        texts.some(text => typeof text !== "string" || text.length > 2000)) {
      fail("请提交至多 2000 段资料，每段至多 2000 字。");
    }
    const model = wikiInsights({ store, pages: readWikiPages(wiki) });
    const weights = new Map();
    for (const goal of model.goals.filter(item => item.active)) {
      for (const topic of goal.topics) {
        const word = topic.name.trim().normalize("NFKC").toLowerCase();
        if (word.length < 2) continue;
        const weight = topic.status === "review" ? 2 : ["self_report", "read", "collected"].includes(topic.status) ? 1 : 0;
        weights.set(word, Math.max(weight, weights.get(word) ?? 0));
      }
    }
    return texts.map(value => {
      const text = value.normalize("NFKC").toLowerCase();
      let score = 0;
      for (const [word, weight] of weights) if (text.includes(word)) score = Math.max(score, weight);
      return score;
    });
  }
  function excerpt(ref) {
    const sources = new Map();
    const [item] = wiki.verify([ref], { sources });
    const source = sources.get(item.task_id);
    const text = source.times ? source.times.get(item.start + "/" + item.end) : source.text.slice(item.start, item.end);
    return { title: source.title, text };
  }
  return { action, snapshot, archived, external: wiki.transfer.get, excerpt, drain, close, scoreKnowledgeRelevance };
}
