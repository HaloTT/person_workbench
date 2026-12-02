const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set("的 在 是 和 也 有 一种 一个 这个 那个 这样 那样 这些 那些 然后 这里 其实 我们 他们 大家 今天 可以 这个时候 的时候 因为 所以 主要 比较 一些 具体 就是 视频 内容 方法 重点 部分 进行 来看 来说 需要 注意 时候 一下 东西 一般 接下来 the a an is on at and to in of this that then our we with you your can should about video".split(" "));

function usable(phrase, text) {
  return typeof phrase === "string" && phrase.length <= 64 && [...phrase].length >= 2 && [...phrase].length <= 32 &&
    phrase.trim() === phrase && !/[\r\n]/u.test(phrase) && /[\p{L}\p{N}]/u.test(phrase) && text.includes(phrase);
}

export function exactPhrases(values, text) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(phrase => usable(phrase, text)))].slice(0, 2);
}

function wordBoundaryMatch(hint, phrase) {
  let start = hint.indexOf(phrase);
  while (start >= 0) {
    const before = hint[start - 1] ?? "";
    const after = hint[start + phrase.length] ?? "";
    if (!(/[a-z0-9]/.test(before) && /^[a-z0-9]/.test(phrase)) &&
        !(/[a-z0-9]/.test(after) && /[a-z0-9]$/.test(phrase))) return true;
    start = hint.indexOf(phrase, start + 1);
  }
  return false;
}

// Match contiguous words in the row against its own highlights. Avoid partial English words and boilerplate.
function fallbackSpan(text, hints, budget) {
  if (!hints.length) return;
  const words = [...segmenter.segment(text)].filter(word => word.isWordLike);
  let best;
  for (let i = 0; i < words.length; i++) {
    if (common.has(words[i].segment.toLowerCase())) continue;
    const start = words[i].index;
    for (let j = i; j < Math.min(words.length, i + 8); j++) {
      if (j > i && !/^[ \t-]*$/u.test(text.slice(words[j - 1].index + words[j - 1].segment.length, words[j].index))) break;
      let end = words[j].index + words[j].segment.length;
      if (/[\d]/u.test(text[end - 1]) && /[%％℃°]/u.test(text[end] ?? "")) end++;
      const phrase = text.slice(start, end).toLowerCase();
      if (phrase.length > Math.min(budget, 24)) break;
      if (phrase.length < 2 || common.has(words[j].segment.toLowerCase()) || /^\d+$/u.test(phrase)) continue;
      for (const hint of hints) {
        if (phrase.length < 4 && !hint.title) continue;
        if (!wordBoundaryMatch(hint.text, phrase)) continue;
        const score = hint.priority + Math.min(phrase.length, 20);
        if (!best || score > best.score || (score === best.score && end - start > best.end - best.start)) best = { start, end, score };
      }
    }
  }
  if (best) {
    const before = text.slice(Math.max(0, best.start - 12), best.start);
    const qualifier = /(?:不应当|不应该|不能|不要|不可|禁止|不得|并非|仅限|至少|最多|不|未|无|\bnot\s+|\bnever\s+)$/iu.exec(before);
    if (qualifier && best.end - best.start + qualifier[0].length <= budget) best.start -= qualifier[0].length;
  }
  return best;
}

export function transcriptEmphasis(rows, note, timed = true) {
  const clips = [...note.highlights.map(item => ({ ...item, personal: false })),
    ...(note.personal_points ?? []).map(item => ({ ...item, summary: item.reason, personal: true }))];
  const hints = clips.flatMap(clip => [
    { start: clip.start, end: clip.end, text: clip.title.toLowerCase(), title: true, priority: clip.personal ? 16 : 12 },
    { start: clip.start, end: clip.end, text: clip.summary.toLowerCase(), title: false, priority: clip.personal ? 12 : 8 }
  ]);
  const candidates = [];
  for (const [index, row] of rows.entries()) {
    const nearby = timed ? hints.filter(hint => hint.start < row.end && row.start < hint.end) : hints;
    const budget = Math.min(64, Math.max(12, Math.floor(row.text.length * 0.55)));
    const phrases = exactPhrases(row.emphasis, row.text);
    const before = candidates.length;
    for (const phrase of phrases) {
      if (phrase.length > budget) continue;
      const start = row.text.indexOf(phrase);
      candidates.push({ index, start, end: start + phrase.length, score: 100 + (nearby[0]?.priority ?? 0) });
    }
    if (candidates.length === before) {
      const fallback = fallbackSpan(row.text, nearby, budget);
      if (fallback) candidates.push({ index, ...fallback });
    }
  }
  // Bound the density across the document as well as inside individual lines.
  const spans = rows.map(() => []);
  const seen = new Set();
  const limit = Math.min(48, Math.max(2, Math.ceil(rows.length / 4)));
  for (const span of candidates.sort((a, b) => b.score - a.score || (b.end - b.start) - (a.end - a.start))) {
    const row = spans[span.index], text = rows[span.index].text;
    const phrase = text.slice(span.start, span.end).toLowerCase();
    if (seen.has(phrase) || row.some(prev => span.start < prev.end && prev.start < span.end)) continue;
    const markedLength = row.reduce((sum, prev) => sum + prev.end - prev.start, span.end - span.start);
    if (markedLength > Math.max(12, Math.floor(text.length * 0.55))) continue;
    row.push({ start: span.start, end: span.end });
    seen.add(phrase);
    if (seen.size >= limit) break;
  }
  return spans.map(row => row.sort((a, b) => a.start - b.start));
}
