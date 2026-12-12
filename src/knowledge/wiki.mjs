import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parsePage, renderPage } from "./markdown.mjs";
import { evidenceDigest, readKnowledgeSource, verifyVideoReferences } from "./video-references.mjs";
import { createWikiJournal } from "./wiki-journal.mjs";
import { createWikiTransfer } from "./wiki-transfer.mjs";

function plain(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`请填写${field}。`);
  if (/https?:\/\/[^\s<>]*(?:douyinvod\.com|[?&](?:x-signature|x-expires|signature|x-amz-signature|signed|token)=)/i.test(value)) {
    throw new Error("请通过任务 ID 引用视频，不要存入临时播放地址。");
  }
  return value.trim().replace(/\r\n?/g, "\n");
}

function pageName(value) {
  const name = plain(value, "页面名称").normalize("NFC");
  if (name.length > 90 || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /^[.]/.test(name) || /[.]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) throw new Error("页面名称不是有效的文件名。");
  return name;
}

function array(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} 需要是数组。`);
  return value;
}

function revision(content) { return createHash("sha256").update(content).digest("hex"); }

export function createKnowledgeWiki({ dataDirectory, store, transfer = createWikiTransfer({ dataDirectory }) }) {
  const directory = join(dataDirectory, "wiki");

  function source(id) {
    if (!/^ext-[a-z\d-]+$/i.test(id)) return readKnowledgeSource(store.findById, id);
    const record = transfer.get(id);
    if (!record) throw new Error("找不到已导入的资料。");
    const { title, text, url } = record;
    const transcript = [];
    for (const match of text.matchAll(/[^\r\n]{1,800}/gu)) {
      if (match[0].trim()) transcript.push({ start: match.index, end: match.index + match[0].length, text: match[0] });
    }
    return { task_id: id, source: { title, url }, transcript, text };
  }

  function verify(entries, { findById = store.findById, sources = new Map() } = {}) {
    const result = new Map();
    for (const item of array(entries, "refs")) {
      const { task_id: id, start, end, digest } = item ?? {};
      let ref;
      if (/^ext-[a-z\d-]+$/i.test(id)) {
        if (!sources.has(id)) {
          const record = source(id);
          sources.set(id, { ...record, title: record.source.title });
        }
        const text = sources.get(id).text;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end ||
            end > text.length || !text.slice(start, end).trim()) throw new Error("资料原文区间无效。");
        const actual = evidenceDigest(text.slice(start, end));
        if (digest !== undefined && actual !== digest) throw new Error("引用的资料已变化。");
        ref = { task_id: id, start, end, digest: actual };
      } else [ref] = verifyVideoReferences([item], findById, sources);
      result.set([ref.task_id, start, end].join("/"), ref);
    }
    return [...result.values()];
  }

  function verifiedPage(input) {
    const sources = new Map();
    const refs = entries => verify(entries, { sources });
    const name = pageName(input?.name);
    const kind = input.kind ?? "topic";
    if (!["topic", "qa"].includes(kind)) throw new Error("kind 需要是 topic 或 qa。");
    const points = array(input.points, "points").map((item) => {
      const point = { text: plain(item?.text, "知识点"), refs: refs(item?.refs) };
      if (!point.refs.length) throw new Error("每个知识点至少需要一条原片引用。");
      return point;
    });
    const questions = array(input.questions, "questions").map((item) => ({
      question: plain(item?.question, "问题"), answer: plain(item?.answer, "答复"), refs: refs(item?.refs)
    }));
    if (!points.length && !questions.length) throw new Error("页面至少需要一个知识点或一组问答。");
    const related = [...new Set(array(input.related, "related").map(pageName))];
    const page = { name, kind, points, questions, related };
    for (const field of ["goals", "aliases"]) {
      const values = array(input[field], field).map(value => plain(value, field));
      if (values.length) page[field] = [...new Set(values)];
    }
    if (input.summary?.trim()) page.summary = plain(input.summary, "主题摘要");
    if (input.type) page.type = plain(input.type, "页面类型");
    if (input.starred === true) page.starred = true;
    const relations = array(input.relations, "relations").map(({ name, kind }) => ({ name: pageName(name), kind: plain(kind, "关系") }));
    if (relations.length) {
      page.relations = relations;
      for (const relation of relations) if (!related.includes(relation.name)) related.push(relation.name);
    }
    return { page, sourceTitle: (id) => sources.get(id).title };
  }

  function read(name) {
    name = pageName(name);
    const markdown = readFileSync(join(directory, name + ".md"), "utf8");
    const page = parsePage(markdown);
    if (page.name !== name) throw new Error(`页面标题和文件名不一致：${name}`);
    return { ...page, revision: revision(markdown) };
  }

  function names() {
    try {
      return readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => entry.name.slice(0, -3)).sort((a, b) => a.localeCompare(b, "zh-CN"));
    } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }

  function candidates(ordered, plan) {
    return store.wikiState?.candidates(ordered, name => {
      const stat = statSync(join(directory, pageName(name) + ".md"), { bigint: true });
      return [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
    }, read, plan);
  }

  function list(query = "") {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = [];
    for (const name of names()) {
      const page = read(name);
      const content = [page.name, page.summary, ...(page.aliases ?? []), ...page.related, ...page.points.map((p) => p.text), ...page.questions.flatMap((q) => [q.question, q.answer])];
      const haystack = content.join("\n").toLowerCase();
      if (terms.every((term) => haystack.includes(term))) matches.push({ name, kind: page.kind, revision: page.revision });
    }
    return matches;
  }

  const atomic = store.wikiState?.atomic ?? (fn => fn());
  const journal = createWikiJournal({ directory, dataDirectory, names, read, pageName, revision, atomic });

  function commit(changes, action = "保存") {
    // Keep reference verification and the write in one transaction with archive cleanup.
    return atomic(() => journal.commit(changes.map(input => {
      if (input.remove) return { name: pageName(input.name), base: input.base_revision, markdown: null };
      const { page, sourceTitle } = verifiedPage(input);
      return { name: page.name, base: input.base_revision, markdown: renderPage(page, sourceTitle) };
    }), action));
  }

  function save(input, action) {
    const changed = commit([{ ...input, remove: false }], action);
    return { ...read(input.name), changed: Boolean(changed) };
  }

  function answerName(messageId, channel) {
    if (typeof messageId !== "string" || !messageId) throw new Error("留存问答需要消息标识。");
    return (channel === "agent" ? "Agent问答-" : "微信问答-") + createHash("sha256").update(messageId).digest("hex").slice(0, 32);
  }

  function rememberAnswer({ messageId, question, answer, refs, related, channel }) {
    if (!Array.isArray(refs) || !refs.length) throw new Error("留存问答需要原片出处。");
    const page = save({ name: answerName(messageId, channel), kind: "qa", questions: [{ question, answer, refs }], related },
      channel === "agent" ? "Agent 问答保存" : "微信问答保存");
    return { ...page.questions[0], revision: page.revision };
  }

  function forgetAnswer({ messageId, revision }) {
    const name = answerName(messageId);
    atomic(() => {
      if (!existsSync(join(directory, name + ".md"))) return;
      const page = read(name);
      if (page.kind !== "qa" || page.questions.length !== 1 || page.points.length || page.revision !== revision) {
        throw new Error("这条问答已被修改，请在 Wiki 中核对。");
      }
      commit([{ name, remove: true, base_revision: revision }], "微信问答撤销");
    });
  }

  function check() {
    const all = new Set(names());
    const connected = new Set();
    const errors = [];
    const warnings = [];
    for (const name of all) {
      try {
        const page = read(name);
        verifiedPage(page);
        const cited = new Set([...page.points, ...page.questions].flatMap((item) => item.refs.map((ref) => ref.task_id)));
        for (const id of cited) {
          if (!id.startsWith("ext-") && !existsSync(join(dataDirectory, "notes", id, "index.html"))) {
            warnings.push(`${name} 尚未导出离线阅读页（${id}）。可在工作台在线查看。`);
          }
        }
        for (const target of page.related) {
          if (!all.has(target)) errors.push(`${name} 指向不存在的页面「${target}」。`);
          else if (target !== name) { connected.add(name); connected.add(target); }
        }
      } catch (error) { errors.push(`${name}：${error.message}`); }
    }
    for (const name of all) if (!connected.has(name)) warnings.push(`${name} 尚未与其他 Wiki 页面关联。`);
    return { ok: !errors.length, errors, warnings };
  }
  function undo(id) {
    // A source may have been deleted since the last citation was removed.
    return atomic(() => journal.undo(id, markdown => {
      const page = parsePage(markdown);
      try { verify([...page.points, ...page.questions].flatMap(item => item.refs)); }
      catch (error) { throw new Error(`「${page.name}」的历史出处无法核对，未撤回。请先恢复原始资料。${error.message}`); }
    }));
  }
  return { source, verify, list, names, candidates, read, save, commit, rememberAnswer, forgetAnswer, check, transfer,
    history: journal.history, undo, rebuild: journal.rebuild };
}
