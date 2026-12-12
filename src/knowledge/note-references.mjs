// Use the same precedence as Wiki verification. An original row with these exact
// timestamps takes precedence over a corrected line, including on rollback.
function citationCheck(id, note, store, wiki) {
  let current;
  const before = new Map(), after = new Map();
  function matches(ref, sources) {
    current ??= store.findById(id);
    const task = sources === before ? current : { ...current, note };
    try {
      wiki.verify([ref], { findById: () => task, sources });
      return true;
    } catch (error) {
      if (error.code) throw error;
      return false;
    }
  }
  return (start, end, digest) => {
    if (!wiki?.verify) return "unchecked";
    const ref = { task_id: id, start, end, digest };
    const valid = matches(ref, before);
    if (matches(ref, after)) return valid ? "retained" : "restored";
    return valid ? "changed" : "stale";
  };
}

// A summary or an untimed paragraph may describe any part of the video.
export function reviewNoteReferences({ id, note, undo, wiki, store }) {
  const wholeNote = Boolean(undo.summary || undo.transcript);
  const changed = (undo.cleaned_transcript ?? []).map(({ index }) => note.cleaned_transcript[index]);
  if (!wholeNote && !changed.length) return [];

  const { ids, rows } = store.noteRevisions.references(id);
  const check = citationCheck(id, note, store, wiki);
  const matches = new Map();
  function consider({ kind, title, start, end, digest }) {
    if (!wholeNote && !changed.some(row => row.start < end && start < row.end)) return;
    const item = { kind, title, start, end };
    if (digest) item.evidence = check(start, end, digest);
    matches.set(JSON.stringify(item), item);
  }
  for (const ref of rows) consider(ref);
  function cited(refs, kind, title) {
    for (const ref of refs) {
      if (ids.has(ref.task_id.toLowerCase())) consider({ ...ref, kind, title });
    }
  }

  let incomplete = false;
  try {
    for (const pending of store.wikiState?.reviews() ?? []) {
      cited(pending.refs, "Wiki 待确认", pending.name);
    }
    for (const name of wiki?.names() ?? []) {
      let page;
      try { page = wiki.read(name); }
      catch { incomplete = true; continue; }
      for (const [kind, entries] of [["主题", page.points], ["问答", page.questions]]) {
        for (const entry of entries) cited(entry.refs, kind, name);
      }
    }
  } catch { incomplete = true; }

  const warnings = [...matches.values()];
  if (incomplete) warnings.push({ kind: "检查未完成", title: "部分知识页无法读取，请手动复核引用。" });
  return warnings;
}
