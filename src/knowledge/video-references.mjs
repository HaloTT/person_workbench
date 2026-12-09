const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function readKnowledgeSource(findById, id) {
  if (!uuid.test(id)) throw new Error("来源需要完整的任务 UUID。");
  const task = findById(id);
  if (task?.status !== "complete" || !task.note) throw new Error(`找不到已归档视频笔记：${id}`);
  const original = { ...task.note.source, title: task.source.title, duration_seconds: task.source.duration_seconds };
  return { task_id: task.id, source: original, note: task.note, transcript: task.transcript ?? [] };
}

export function verifyVideoReferences(entries = [], findById, sources = new Map()) {
  if (!Array.isArray(entries)) throw new Error("refs 需要是数组。");
  const result = new Map();
  for (const reference of entries) {
    const { task_id, start, end } = reference ?? {};
    if (!sources.has(task_id)) {
      const entry = readKnowledgeSource(findById, task_id);
      const rows = [...entry.transcript, ...entry.note.highlights, ...(entry.note.cleaned_transcript ?? [])];
      const times = new Set(rows.map(row => `${row.start}/${row.end}`));
      const record = { id: entry.task_id, title: entry.note.title || entry.source.id, times };
      sources.set(task_id, record);
      sources.set(entry.task_id, record);
    }
    const record = sources.get(task_id);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !record.times.has(`${start}/${end}`)) {
      throw new Error(`原片没有可核对的区间 ${start}–${end} 秒（${record.id}）。请从 source 结果复制同一行的起止秒数。`);
    }
    result.set(`${record.id}/${start}/${end}`, { task_id: record.id, start, end });
  }
  return [...result.values()];
}
