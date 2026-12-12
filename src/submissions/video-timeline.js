// A close duration is necessary but cannot confirm the same edit or starting point.
export function matchesRecordingDuration(duration, actual) {
  return Number.isFinite(duration) && duration > 0 && Number.isFinite(actual) && actual > 0 &&
    Math.abs(duration - actual) <= Math.min(1, duration * 0.02);
}
