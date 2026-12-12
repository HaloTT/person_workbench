// A summary or an untimed paragraph may describe any part of the video.
export function reviewNoteReferences({ id, note, undo, wiki, references }) {
  const wholeNote = Boolean(undo.summary || undo.transcript);
  const changed = (undo.cleaned_transcript ?? []).map(({ index }) => note.cleaned_transcript[index]);
  if (!wholeNote && !changed.length) return [];

  const matches = new Map();
  function consider({ kind, title, start, end }) {
    if (!wholeNote && !changed.some(row => row.start < end && start < row.end)) return;
    const item = { kind, title, start, end };
    matches.set(JSON.stringify(item), item);
  }
  for (const ref of references(id)) consider(ref);

  let incomplete = false;
  try {
    for (const name of wiki?.names() ?? []) {
      let page;
      try { page = wiki.read(name); }
      catch { incomplete = true; continue; }
      for (const [kind, entries] of [["主题", page.points], ["问答", page.questions]]) {
        for (const entry of entries) {
          for (const ref of entry.refs) {
            if (ref.task_id.toLowerCase() === id) consider({ ...ref, kind, title: name });
          }
        }
      }
    }
  } catch { incomplete = true; }

  const warnings = [...matches.values()];
  if (incomplete) warnings.push({ kind: "检查未完成", title: "部分知识页无法读取，请手动复核引用。" });
  return warnings;
}
