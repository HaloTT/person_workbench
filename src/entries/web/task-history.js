export function buildTaskHistory(tasks, discoveries) {
  const videoIds = new Set(tasks.map(task => task.task_id));
  const upgrades = new Map();
  const requests = [];
  for (const discovery of discoveries) {
    if (discovery.status !== "complete") {
      requests.push({ discovery });
      continue;
    }
    const failedSources = [];
    for (const note of discovery.notes ?? []) {
      if (!note.note_id) failedSources.push(note);
      if (note.upgrade_available && videoIds.has(note.note_id) && !upgrades.has(note.note_id)) {
        upgrades.set(note.note_id, discovery.id);
      }
    }
    if (failedSources.length) requests.push({ discovery: { ...discovery, notes: failedSources } });
  }
  return { rows: [...requests, ...tasks], upgrades };
}
