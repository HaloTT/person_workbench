export function parseZonedInstant(value) {
  const date = typeof value === "string" &&
    /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/u.exec(value)?.[1];
  const instant = date ? Date.parse(value) : NaN;
  // Date.parse rolls a nonexistent calendar day into the next month. Validate the local date before offset conversion.
  if (!Number.isFinite(instant) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date) {
    throw new Error("请使用含有效日期和时区的 ISO 时间。");
  }
  return instant;
}
