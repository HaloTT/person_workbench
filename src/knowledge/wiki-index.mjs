// Markdown is authoritative. Keep only normalized search text, relation data and
// file signatures here. Always read matching pages and recheck their live references.
export function createWikiIndex(db, atomic) {
  db.exec(`CREATE TABLE IF NOT EXISTS wiki_page_index(
    name TEXT PRIMARY KEY, stamp TEXT NOT NULL, aliases TEXT NOT NULL,
    body TEXT NOT NULL, related TEXT NOT NULL, sources TEXT NOT NULL
  )`);
  const index = db.prepare("SELECT name,stamp,aliases FROM wiki_page_index");
  const remove = db.prepare("DELETE FROM wiki_page_index WHERE name=?");
  const put = db.prepare("INSERT OR REPLACE INTO wiki_page_index VALUES(?,?,?,?,?,?)");
  const query = db.prepare(`SELECT name FROM wiki_page_index AS pages WHERE EXISTS (
    SELECT 1 FROM json_each(?) AS variant WHERE NOT EXISTS (
      SELECT 1 FROM json_each(variant.value) AS term WHERE instr(pages.body, term.value)=0
    )
  )`);

  return function candidates(names, stamp, read, plan) {
    const previous = new Map(index.all().map(item => [item.name, item]));
    const families = [];
    const updates = [];
    for (const name of names) {
      const old = previous.get(name);
      try {
        const version = stamp(name);
        let aliases;
        if (old?.stamp === version) aliases = JSON.parse(old.aliases);
        else {
          const page = read(name);
          aliases = page.aliases ?? [];
          const content = [name, ...aliases, ...page.points.map(p => p.text),
            ...page.questions.flatMap(q => [q.question, q.answer])].join(" ").normalize("NFKC").toLowerCase();
          const sources = [...new Set([...page.points, ...page.questions].flatMap(item => item.refs.map(ref => ref.task_id)))];
          updates.push([name, version, JSON.stringify(aliases), content, JSON.stringify(page.related), JSON.stringify(sources)]);
        }
        if (aliases.length) families.push([name, ...aliases]);
        previous.delete(name);
      } catch { /* Ignore missing and malformed files. Drop their old index records. */ }
    }
    if (updates.length || previous.size) atomic(() => {
      for (const key of previous.keys()) remove.run(key);
      for (const item of updates) put.run(...item);
    });
    const variants = plan(families);
    const matches = new Set(query.all(JSON.stringify(variants)).map(row => row.name));
    return { names: names.filter(name => matches.has(name)), variants };
  };
}
