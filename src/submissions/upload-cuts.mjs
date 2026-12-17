// Only remove speech with known boundaries. Keep untranscribed gaps (e.g. silent demos).
export function cutRanges(transcript, rows, cleaned) {
  if (!Array.isArray(rows) || !rows.length || !cleaned?.length) return [];
  const rejected = new Set(rows);
  const ranges = [];
  for (const [index, line] of transcript.entries()) {
    if (line.start < (transcript[index - 1]?.end ?? 0)) return [];
    if (!rejected.has(index + 1) || cleaned.some(item => item.start < line.end && item.end > line.start)) continue;
    const start = Math.ceil(line.start * 100) / 100;
    const end = Math.floor(line.end * 100) / 100;
    if (end <= start) continue;
    const prior = ranges.at(-1);
    if (prior && start === prior.end) prior.end = end;
    else ranges.push({ start, end });
  }
  return ranges;
}

// Use the same 10 ms clock for audio packets and cut boundaries. Retimestamp video
// from its original PTS, so rounding at frame boundaries never accumulates.
export function cutFilters(ranges, tracks) {
  const skip = ranges.map(({ start, end }) => "gte(t," + start + ")*lt(t," + end + ")").join("+");
  const shift = ranges.map(({ start, end }) => "gte(T," + end + ")*" + (end - start).toFixed(2)).join("+");
  return [
    "[uncut]fps='max(source_fps,10)',select='not(" + skip + ")',settb=AVTB,setpts='PTS-(" + shift + ")/TB'[video]",
    ...tracks.map((_, index) => "[0:a:" + index + "]aresample=48000:async=1:first_pts=0,asetnsamples=n=480:p=0," +
      "aselect='not(" + skip + ")',asetpts=N/SR/TB[a" + index + "]")
  ].join(";");
}
