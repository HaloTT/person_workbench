// Four desktop columns, two phone columns. Only an intentional phone edit stores overrides.
export const columns = phone => phone ? 2 : 4;
export const newId = () => "i" + crypto.getRandomValues(new Uint32Array(2)).join("-");
export const clamp = (n, low, high) => Math.max(low, Math.min(n, high));

export function bounds(def, phone) {
  const maxW = Math.min(def?.maxWidth || 4, columns(phone));
  const maxH = Math.min(def?.maxHeight || 6, 6);
  return {
    minW: Math.min(def?.minWidth || 1, maxW), maxW,
    minH: Math.min(def?.minHeight || 1, maxH), maxH,
  };
}

export function makeItem(def, x = 0, y = 0, w = def.defaultWidth || 2, h = def.defaultHeight || 2) {
  const { minW, maxW, minH, maxH } = bounds(def, false);
  return { id: newId(), type: def.id, title: "", filter: "", limit: def.limit || 5,
    x, y, w: clamp(w, minW, maxW), h: clamp(h, minH, maxH) };
}

export function preset(which, catalog) {
  const items = [];
  function add(type, ...rect) {
    const def = catalog.get(type);
    if (def) items.push(makeItem(def, ...rect));
  }
  if (which === "daily") {
    const finance = [...catalog.values()].find(def => def.id.endsWith("/updates") && /金融/.test(def.title));
    add("quick", 0, 0, finance ? 3 : 4, 2);
    add("notes", 0, 2, 3, 3);
    if (finance) add(finance.id, 3, 0, 1, 3);
    add("knowledge", 3, finance ? 3 : 2, 1, finance ? 2 : 3);
  } else if (which === "read") {
    add("notes", 0, 0, 3, 5);
    add("knowledge", 3, 0, 1, 3);
    add("links", 3, 3, 1, 2);
  } else if (which === "tasks") {
    add("stats", 0, 0, 2, 2);
    add("chart", 2, 0, 2, 2);
    add("pending", 0, 2, 2, 3);
    add("running", 2, 2, 2, 3);
    add("activity", 0, 5, 4, 2);
  }
  return items;
}

const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const order = (a, b) => a.y - b.y || a.x - b.x;

function firstFree(occupied, rect, cols, start = 0) {
  const trial = { ...rect };
  for (trial.y = start; ; trial.y++) {
    for (trial.x = 0; trial.x <= cols - trial.w; trial.x++) {
      if (!occupied.some(other => overlaps(other, trial))) return trial;
    }
  }
}

// Keep non-colliding positions stable. Give the dragged tile priority, then fill the vacated space.
function arrange(rects, cols, chosen) {
  const held = rects.find(r => r.id === chosen);
  const placed = held ? [held] : [];
  const displaced = [];
  for (const rect of rects) {
    if (rect === held) continue;
    if (rect.auto || placed.some(other => overlaps(other, rect))) displaced.push(rect);
    else placed.push(rect);
  }
  for (const rect of displaced) placed.push(firstFree(placed, rect, cols));
  return placed.sort(order);
}

export function rectangles(items, phone, catalog, includeHidden = false) {
  const rects = [];
  for (const item of items) {
    const mobile = phone && item.mobile;
    if (mobile?.hidden && !includeHidden) continue;
    const limits = bounds(catalog.get(item.type), phone);
    const { w, h, x, y } = mobile || item;
    const width = clamp(phone && !mobile ? 2 : w, limits.minW, limits.maxW);
    rects.push({ id: item.id, x: clamp(x, 0, columns(phone) - width), y,
      w: width, h: clamp(h, limits.minH, limits.maxH), auto: phone && !mobile });
  }
  return arrange(rects, columns(phone));
}

function persist(items, rects, phone) {
  for (const { id, x, y, w, h } of rects) {
    const item = items.find(i => i.id === id);
    if (phone) item.mobile = { x, y, w, h, hidden: Boolean(item.mobile?.hidden) };
    else Object.assign(item, { x, y, w, h });
  }
}

export function move(items, id, change, phone, catalog) {
  const rects = rectangles(items, phone, catalog);
  const rect = rects.find(r => r.id === id);
  if (!rect) return;
  const def = catalog.get(items.find(i => i.id === id).type);
  const limits = bounds(def, phone);
  const cols = columns(phone);
  const bottom = Math.max(0, ...rects.filter(r => r.id !== id).map(r => r.y + r.h));
  Object.assign(rect, change);
  rect.w = clamp(rect.w, limits.minW, limits.maxW);
  rect.h = clamp(rect.h, limits.minH, limits.maxH);
  rect.x = clamp(rect.x, 0, cols - rect.w);
  rect.y = clamp(rect.y, 0, Math.min(bottom, 999));
  for (const r of rects) r.auto = false;
  persist(items, arrange(rects, cols, id), phone);
  if (!phone) items.sort(order);
}

export function appendItem(items, def, catalog) {
  const item = makeItem(def);
  const placed = rectangles(items, false, catalog);
  const { x, y } = firstFree(placed, item, 4);
  items.push({ ...item, x, y });
  return item.id;
}

// Collapse unused rows after removing or hiding a tile, without changing the order of a phone override.
export function compact(items, phone, catalog) {
  const rects = rectangles(items, phone, catalog);
  const filled = new Set();
  for (const rect of rects) for (let row = rect.y; row < rect.y + rect.h; row++) filled.add(row);
  const starts = [...filled].sort((a,b) => a-b);
  for (const rect of rects) rect.y = starts.indexOf(rect.y);
  persist(items, rects.filter(r => !r.auto), phone);
}
