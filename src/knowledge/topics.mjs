import * as videoReferences from "./video-references.mjs";

function stale() {
  return Object.assign(new Error("主题已更新，请重新读取并核对后再保存。"), { statusCode: 409 });
}

function sameClip(a, b) {
  return a.task_id === b.task_id && a.start === b.start && a.end === b.end;
}

export function createTopicOrganizer({ wiki, store }) {
  function verify(ref, sources) {
    const [verified] = wiki.verify
      ? wiki.verify([ref], { sources })
      : videoReferences.verifyVideoReferences([ref], store.findById, sources);
    return verified;
  }

  function citation(ref, sources) {
    const clip = verify(ref, sources);
    // Imported text already has a digest. Legacy Wikis only store video ranges.
    if (clip.digest || !wiki.verify) return clip;
    // The verifier resolves exact ranges in original, cleaned, then highlight priority.
    const words = sources.get(clip.task_id).times.get(`${clip.start}/${clip.end}`);
    return { ...clip, digest: videoReferences.evidenceDigest(words ?? "") };
  }

  function scan(visit) {
    const skipped = [];
    for (const name of wiki.names()) {
      let page;
      try { page = wiki.read(name); }
      catch { skipped.push(name); continue; }
      visit(page);
    }
    return skipped;
  }

  function list() {
    const topics = [];
    const skipped = scan(page => {
      if (page.kind === "topic") topics.push({ name: page.name, revision: page.revision, count: page.points.length });
    });
    return { topics, skipped };
  }

  function describe(ref, sources) {
    try {
      const verified = verify(ref, sources);
      return { ...verified, title: sources.get(verified.task_id).title, valid: true };
    } catch (error) {
      if (error.code) throw error;
      return { ...ref, valid: false };
    }
  }

  function pending() {
    const questions = [];
    const sources = new Map();
    const skipped = scan(page => {
      for (const item of page.questions) {
        const refs = item.refs.map(ref => describe(ref, sources));
        if (!refs.length || refs.some(ref => !ref.valid)) questions.push({ name: page.name, ...item, refs });
      }
    });
    return { questions, skipped };
  }

  function topic(name) {
    let page;
    try { page = wiki.read(name); }
    catch (error) {
      if (error.code === "ENOENT") throw stale();
      throw error;
    }
    if (page.kind !== "topic") throw new Error("请选择主题页，问答页不能用于整理片段。");
    return page;
  }

  function read(name) {
    const page = topic(name);
    const sources = new Map();
    const points = page.points.map(({ text, refs }) => ({ text, refs: refs.map(ref => describe(ref, sources)) }));
    return { name: page.name, revision: page.revision, points };
  }

  function save(input) {
    const { name, action, base_revision, point, ref } = input ?? {};
    if (!["add", "merge", "revise"].includes(action) || typeof ref?.task_id !== "string") {
      throw new Error("请选择片段和整理方式。");
    }
    const page = base_revision === null ? { name, points: [] } : topic(name);
    if ((page.revision ?? null) !== base_revision) throw stale();
    const sources = new Map();
    const clip = citation(ref, sources);
    const target = Number.isSafeInteger(point) && page.points[point];
    if (action !== "add" && !target) throw new Error("请选择已有知识点。");
    const index = target ? target.refs.findIndex(item => sameClip(item, clip)) : -1;
    // A new request without a digest cannot silently replace a stale recorded citation.
    if (index >= 0) verify(target.refs[index], sources);
    if (action === "merge") {
      if (index >= 0) return { name: page.name, revision: page.revision, changed: false };
      // Only append evidence. The existing wording and every previous citation stay intact.
      target.refs.push(clip);
    } else {
      const text = typeof input.text === "string" && input.text.trim().replace(/\r\n?/g, "\n");
      if (!text) throw new Error("请填写知识点。");
      if (action === "revise") {
        if (index < 0) throw new Error("所选出处不属于这个知识点。");
        if (text === target.text) return { name: page.name, revision: page.revision, changed: false };
        if (target.refs.length === 1) page.points[point] = { text, refs: [clip] };
        else {
          target.refs.splice(index, 1);
          page.points.splice(point + 1, 0, { text, refs: [clip] });
        }
      } else if (!page.points.some(item => item.text === text && item.refs.some(row => sameClip(row, clip)))) {
        page.points.push({ text, refs: [clip] });
      }
    }
    try {
      const result = wiki.save({ ...page, base_revision });
      return { name: result.name, revision: result.revision, changed: result.changed };
    } catch (error) {
      if (error.message.includes("base_revision")) throw stale();
      throw error;
    }
  }

  return { list, read, pending, check: wiki.check, save };
}
