const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

function matchingExcerpt(value, terms) {
  const text = value.trim();
  const matches = excerpt => terms.every(term => excerpt.toLowerCase().includes(term));
  if (!matches(text)) return;
  if (text.length <= 500) return text;
  for (const { segment } of sentences.segment(text)) {
    if (segment.length <= 500 && matches(segment)) return segment.trim();
  }
}

// Past questions and user observations remain retrievable without becoming source material for another saved answer.
export function selectCitedAnswer({ points, clips }, query) {
  const terms = query.trim().toLowerCase().split(/\s+/u);
  for (const point of points) {
    const answer = matchingExcerpt(point.text, terms);
    if (answer && point.refs.length) return { answer, refs: point.refs, related: [point.page] };
  }
  for (const clip of clips) {
    const answer = matchingExcerpt(clip.text, terms);
    if (answer) return { answer, refs: [{ task_id: clip.task_id, start: clip.start, end: clip.end }], related: [] };
  }
}
