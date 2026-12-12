import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { reviewNoteReferences } from "../knowledge/note-references.mjs";
import { createKnowledgeWiki } from "../knowledge/wiki.mjs";
import { validateVideoNote } from "../video-notes/render.mjs";
import { exactPhrases } from "../video-notes/transcript-emphasis.mjs";

const transcripts = ["cleaned_transcript", "transcript"];
const conflict = "笔记已在别处更新，请查看最新版本后再修改。";

function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function requireFields(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(field => !allowed.includes(field))) {
    fail("只能修改标签、摘要和已有段落的文字。");
  }
}

function text(value, limit, name) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit || value.includes("\0")) {
    fail(name + "需要填写 1 至 " + limit + " 个字符。");
  }
  return value.trim();
}

function edit(note, edits) {
  requireFields(edits, ["tags", "summary", ...transcripts]);
  if (edits.tags !== undefined) {
    if (!Array.isArray(edits.tags) || edits.tags.length > 20) fail("最多填写 20 个标签。");
    note.tags = [...new Set(edits.tags.map(value => {
      const tag = text(value, 80, "每个标签");
      if (/[\r\n]/u.test(tag)) fail("每个标签请写在一行。");
      return tag;
    }))];
  }
  if (edits.summary !== undefined) note.summary = text(edits.summary, 4000, "摘要");
  for (const key of transcripts) {
    if (edits[key] === undefined) continue;
    if (!Array.isArray(edits[key])) fail("请按段落修改文字。");
    const seen = new Set();
    for (const change of edits[key]) {
      requireFields(change, ["index", "text"]);
      const { index } = change;
      if (!Number.isSafeInteger(index) || index < 0 || !note[key]?.[index] || seen.has(index)) {
        fail("段落编号无效或重复，请重新读取笔记。");
      }
      seen.add(index);
      const row = note[key][index];
      row.text = text(change.text, 65_536, "段落");
      if (row.emphasis) row.emphasis = exactPhrases(row.emphasis, row.text);
    }
  }
}

// Store only replaced fields. A tag correction on a long recording costs a few bytes.
function difference(before, after) {
  const undo = {};
  if (!isDeepStrictEqual(before.tags, after.tags)) undo.tags = before.tags ?? null;
  if (before.summary !== after.summary) undo.summary = before.summary;
  for (const key of transcripts) {
    for (const [index, row] of (before[key] ?? []).entries()) {
      const next = after[key][index];
      if (row.text !== next.text || !isDeepStrictEqual(row.emphasis, next.emphasis)) {
        (undo[key] ??= []).push({ index, text: row.text, emphasis: row.emphasis });
      }
    }
  }
  return undo;
}

function rewind(note, undo) {
  if (undo.tags === null) delete note.tags;
  else if (undo.tags) note.tags = undo.tags;
  if (undo.summary !== undefined) note.summary = undo.summary;
  for (const key of transcripts) {
    for (const { index, text, emphasis } of undo[key] ?? []) {
      const row = note[key][index];
      row.text = text;
      if (emphasis) row.emphasis = emphasis;
      else delete row.emphasis;
    }
  }
}

// Match the owner reading page's exact range and whitespace rules. Never copy
// unpaired original rows, raw text or comparison fields into the note or undo log.
function ownerRows(cleaned = [], original) {
  const raw = new Map();
  for (const { start, end, text } of original) {
    if (Number.isFinite(start) && start >= 0 && Number.isFinite(end) && end > start && typeof text === "string" && text.trim()) {
      raw.set(start + "/" + end, text);
    }
  }
  return cleaned.map(({ start, end, text, speaker }) => {
    const key = start + "/" + end;
    const source = raw.get(key);
    raw.delete(key);
    return { start, end, text, speaker, ...(source && source.trim() !== text.trim() && { originalText: source }) };
  });
}

export function createNoteRevisions({ store, dataDirectory }) {
  const log = store.noteRevisions;
  const wiki = dataDirectory && createKnowledgeWiki({ store, dataDirectory });

  function current(id) {
    const base = log.current(id);
    if (!base) fail("找不到已归档的阅读笔记。", 404);
    return base;
  }

  function atVersion(base, version) {
    if (!Number.isSafeInteger(version) || version < 0 || version > base.revision) fail("找不到这个笔记版本。", 404);
    const note = JSON.parse(base.note);
    if (version !== base.revision) {
      for (const undo of log.changes(base, version)) rewind(note, undo);
    }
    return note;
  }

  function read(id, version) {
    const base = current(id);
    version ??= base.revision;
    const note = atVersion(base, version);
    const original = JSON.parse(base.transcript) ?? [];
    const history = log.history(base);
    history.push({ revision: 0, saved_at: base.archived_at, fields: [], review_count: 0 });
    return {
      revision: base.revision, version, history, review: log.review(base.id, version),
      ...(store.wikiState && { wiki_source: original.length ? "original" : note.cleaned_transcript?.length ? "cleaned" : "highlights" }),
      tags: note.tags ?? [], summary: note.summary,
      cleaned_transcript: ownerRows(note.cleaned_transcript, original),
      transcript: (note.transcript ?? []).map(({ heading, text }) => ({ heading, text })),
    };
  }

  function save(id, input) {
    requireFields(input, ["revision", "edits", "restore", "confirmation"]);
    const base = current(id);
    if (!Number.isSafeInteger(input.revision) || input.revision < 0) fail("请先读取笔记版本。");
    if (input.revision !== base.revision) fail(conflict, 409);
    if ((input.restore === undefined) === (input.edits === undefined)) fail("请选择保存修订或回退版本。");
    const note = atVersion(base, input.restore === undefined ? base.revision : input.restore);
    if (input.edits !== undefined) edit(note, input.edits);
    const undo = difference(JSON.parse(base.note), note);
    if (!Object.keys(undo).length) return read(id);
    validateVideoNote(note);

    const review = reviewNoteReferences({ id: base.id, note, undo, wiki, store });
    if (review.length) {
      const confirmation = createHash("sha256").update(JSON.stringify([base.id, base.revision, note, review])).digest("hex");
      if (input.confirmation !== confirmation) return { review, confirmation };
    }
    if (!log.append(base, note, undo, review, input.restore)) fail(conflict, 409);
    return read(id);
  }

  return { read, save };
}
