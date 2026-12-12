export function buildTaskHistory(tasks, discoveries) {
  const videoIds = new Set(tasks.map(task => task.task_id));
  const upgrades = new Map();
  const requests = [];
  for (const discovery of discoveries) {
    if (discovery.status !== "complete") {
      requests.push({ discovery });
      continue;
    }
    for (const note of discovery.notes ?? []) {
      if (note.upgrade_available && videoIds.has(note.note_id) && !upgrades.has(note.note_id)) {
        upgrades.set(note.note_id, discovery.id);
      }
    }
    // Keep indices stable for item recovery, including older receipts without counts.
    if (discovery.notes?.length > 1 || discovery.notes?.some(note => !note.note_id)) requests.push({ discovery });
  }
  return { rows: [...requests, ...tasks], upgrades };
}
