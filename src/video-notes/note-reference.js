// A fragment keeps private navigation on the page and leaves signed URL parameters intact.
export function noteReference({ task_id, start, end }, url = `/notes/${encodeURIComponent(task_id)}/`) {
  const page = url.split("#", 1)[0];
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start) return page;
  return page + "#t=" + start + "," + end;
}
