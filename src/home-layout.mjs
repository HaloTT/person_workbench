const localId = /^[a-zA-Z0-9_-]{1,64}$/u;
const componentType = /^(?:[a-zA-Z0-9_-]{1,100}\/)?[a-zA-Z0-9_-]{1,64}$/u;
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const text = (s, max) => typeof s === "string" && s.isWellFormed() && s.length <= max;
const entry = id => text(id, 256) && id.trim() && !/[\u0000-\u001f\u007f]/u.test(id);

function fields(value, allowed) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

function uniqueIds(rows, max) {
  return Array.isArray(rows) && rows.length <= max &&
    rows.every(row => typeof row?.id === "string" && localId.test(row.id)) &&
    new Set(rows.map(row => row.id)).size === rows.length;
}

function position({ x, y, w, h }, columns) {
  return integer(w, 1, columns) && integer(x, 0, columns - w) && integer(y, 0, 999) && integer(h, 1, 6);
}

function validItem(item) {
  if (!fields(item, ["id", "type", "title", "filter", "limit", "x", "y", "w", "h", "mobile"])) return false;
  const { type, title, filter, limit, mobile } = item;
  // The declaration may be temporarily missing. An unavailable widget keeps its saved position.
  return typeof type === "string" && componentType.test(type) && text(title, 60) && text(filter, 160) &&
    integer(limit, 1, 20) && position(item, 4) &&
    (mobile === undefined || (fields(mobile, ["x", "y", "w", "h", "hidden"]) &&
      position(mobile, 2) && typeof mobile.hidden === "boolean"));
}

function validLayout(layout) {
  if (!fields(layout, ["version", "defaultId", "pages", "pinned", "mobileEntry"]) || layout.version !== 1) return false;
  const { defaultId, pages, pinned, mobileEntry } = layout;
  return uniqueIds(pages, 20) && pages.some(page => page.id === defaultId) &&
    pages.every(page => fields(page, ["id", "name", "items"]) && text(page.name, 40) && page.name.trim() &&
      uniqueIds(page.items, 48) && page.items.every(validItem)) &&
    (pinned === undefined || (Array.isArray(pinned) && pinned.length <= 256 && pinned.every(entry) &&
      new Set(pinned).size === pinned.length)) && (mobileEntry === undefined || entry(mobileEntry));
}

export function createHomeLayoutStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS home_layout (
    id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL, layout TEXT NOT NULL
  )`);
  const select = db.prepare("SELECT revision, layout FROM home_layout WHERE id = 1");
  const insert = db.prepare("INSERT OR IGNORE INTO home_layout(id, revision, layout) VALUES(1, 1, ?)");
  const update = db.prepare("UPDATE home_layout SET revision = revision + 1, layout = ? WHERE id = 1 AND revision = ?");
  return {
    read() {
      const row = select.get();
      return row ? { revision: row.revision, layout: JSON.parse(row.layout) } : { revision: 0, layout: null };
    },
    save(input) {
      if (!fields(input, ["layout", "revision"]) || !Number.isSafeInteger(input.revision) ||
          input.revision < 0 || !validLayout(input.layout)) {
        throw Object.assign(new Error("首页配置无效，请检查布局名称、组件和尺寸。"), { statusCode: 400 });
      }
      const { revision, layout } = input;
      // Compare and write in one statement, including a race between two first-time editors.
      const payload = JSON.stringify(layout);
      const result = revision === 0 ? insert.run(payload) : update.run(payload, revision);
      if (!result.changes) throw Object.assign(new Error("另一处已更改首页，请刷新后再编辑。"), { statusCode: 409 });
      return { revision: revision + 1 };
    }
  };
}
