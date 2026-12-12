import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePage, renderPage } from "./markdown.mjs";
import { readKnowledgeSource, verifyVideoReferences } from "./video-references.mjs";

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

export function createKnowledgeWiki({ dataDirectory, store }) {
  const directory = join(dataDirectory, "wiki");

  function source(id) { return readKnowledgeSource(store.findById, id); }

  function verifiedPage(input) {
    const sources = new Map();
    const refs = entries => verifyVideoReferences(entries, store.findById, sources);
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

  function list(query = "") {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = [];
    for (const name of names()) {
      const page = read(name);
      const content = [page.name, ...page.related, ...page.points.map((p) => p.text), ...page.questions.flatMap((q) => [q.question, q.answer])];
      const haystack = content.join("\n").toLowerCase();
      if (terms.every((term) => haystack.includes(term))) matches.push({ name, kind: page.kind, revision: page.revision });
    }
    return matches;
  }

  function withPageLock(name, operation) {
    const file = join(directory, name + ".md");
    const guard = file + ".lock";
    let handle;
    try { handle = openSync(guard, "wx"); }
    catch (error) {
      if (error.code === "EEXIST") throw new Error(`页面写入锁已占用，请稍后重试。若写入进程已异常退出，可在确认后删除 ${guard}。`);
      throw error;
    }
    try { return operation(file); }
    finally { closeSync(handle); rmSync(guard, { force: true }); }
  }

  function save(input) {
    const { page, sourceTitle } = verifiedPage(input);
    const markdown = renderPage(page, sourceTitle);
    mkdirSync(directory, { recursive: true });
    return withPageLock(page.name, file => {
      let previous;
      try { previous = read(page.name); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const next = revision(markdown);
      if (previous?.revision === next) return { ...page, revision: next, changed: false };
      if ((input.base_revision ?? null) !== (previous?.revision ?? null)) throw new Error("页面版本已变化，请 read 现有内容后带最新 base_revision 合并保存。");
      const temporary = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(temporary, markdown, { flag: "wx", mode: 0o600 });
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
      return { ...page, revision: next, changed: true };
    });
  }

  function answerName(messageId) {
    if (typeof messageId !== "string" || !messageId) throw new Error("留存问答需要消息标识。");
    return "微信问答-" + createHash("sha256").update(messageId).digest("hex").slice(0, 32);
  }

  function rememberAnswer({ messageId, question, answer, refs, related }) {
    if (!Array.isArray(refs) || !refs.length) throw new Error("留存问答需要原片出处。");
    const page = save({ name: answerName(messageId), kind: "qa", questions: [{ question, answer, refs }], related });
    return { ...page.questions[0], revision: page.revision };
  }

  function forgetAnswer({ messageId, revision }) {
    const name = answerName(messageId);
    if (!existsSync(directory)) return;
    withPageLock(name, file => {
      if (!existsSync(file)) return;
      const page = read(name);
      if (page.kind !== "qa" || page.questions.length !== 1 || page.points.length || page.revision !== revision) {
        throw new Error("这条问答已被修改，请在 Wiki 中核对。");
      }
      rmSync(file);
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
          if (!existsSync(join(dataDirectory, "notes", id, "index.html"))) errors.push(`${name} 引用的本地阅读页缺失：${id}。可从工作台重新打开该任务生成。`);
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
  return { source, list, names, read, save, rememberAnswer, forgetAnswer, check };
}
