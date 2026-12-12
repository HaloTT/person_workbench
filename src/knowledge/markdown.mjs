function escapeText(value) {
  return value.replace(/[&<>\\`*_\[\]#~|]/gu, (character) => `&#${character.codePointAt(0)};`).replace(/\n/g, "<br>");
}

function unescapeText(value) {
  return value.replace(/<br>/g, "\n").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

export function renderPage(page, sourceTitle) {
  const metadata = Object.fromEntries(["aliases", "goals", "summary", "type", "relations", "starred"]
    .filter(key => page[key] !== undefined).map(key => [key, page[key]]));
  const header = Object.keys(metadata).length
    ? `<!-- workbench-wiki:2 ${page.kind} ${escapeText(JSON.stringify(metadata)).replaceAll("-", "&#45;")} -->`
    : `<!-- workbench-wiki:1 ${page.kind} -->`;
  const lines = [`# ${escapeText(page.name)}`, header, "", "## 知识点"];
  function references(refs) {
    for (const { task_id, start, end, digest } of refs) {
      const title = escapeText(sourceTitle(task_id));
      const external = task_id.startsWith("ext-");
      const link = external ? `../wiki-sources/${task_id}.json` : `../notes/${task_id}/index.html`;
      lines.push(`  - [${title} · ${start}–${end} ${external ? "字符" : "秒"}](${link})` +
        (digest ? ` <!-- sha256:${digest} -->` : ""));
    }
  }
  for (const point of page.points) {
    lines.push(`- ${escapeText(point.text)}`);
    references(point.refs);
  }
  lines.push("", "## 问答");
  for (const item of page.questions) {
    lines.push(`- 问：${escapeText(item.question)}`, `  答：${escapeText(item.answer)}`);
    if (!item.refs.length) lines.push("  （待核实，暂无视频依据）");
    references(item.refs);
  }
  lines.push("", "## 相关页面");
  for (const name of page.related) {
    const filename = encodeURIComponent(name).replace(/[()]/g, (c) => c === "(" ? "%28" : "%29");
    lines.push(`- [${escapeText(name)}](./${filename}.md)`);
  }
  return lines.join("\n") + "\n";
}

// The Markdown body is the only persisted representation. Source IDs live in relative links.
export function parsePage(markdown) {
  const [title, header, ...lines] = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const meta = /^<!-- workbench-wiki:2 (topic|qa) (.+) -->$/.exec(header);
  const kind = meta?.[1] ?? /^<!-- workbench-wiki:1 (topic|qa) -->$/.exec(header)?.[1];
  if (!title.startsWith("# ") || !kind) throw new Error("缺少 Wiki 页标题或格式标识。");
  const page = { name: unescapeText(title.slice(2)), kind, points: [], questions: [], related: [] };
  if (meta) {
    const fields = JSON.parse(unescapeText(meta[2]));
    for (const key of ["aliases", "goals", "relations"]) {
      if (fields[key] === undefined) continue;
      if (!Array.isArray(fields[key]) || fields[key].some(item => key === "relations"
        ? typeof item?.name !== "string" || typeof item?.kind !== "string" : typeof item !== "string")) {
        throw new Error("无效的 Wiki 页面属性。");
      }
      page[key] = fields[key];
    }
    for (const key of ["summary", "type"]) if (typeof fields[key] === "string") page[key] = fields[key];
    if (fields.starred === true) page.starred = true;
  }
  let section;
  let item;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (["## 知识点", "## 问答", "## 相关页面"].includes(line)) {
      section = line;
      item = undefined;
      continue;
    }
    if (section === "## 知识点" && line.startsWith("- ")) {
      item = { text: unescapeText(line.slice(2)), refs: [] };
      page.points.push(item);
    } else if (section === "## 问答" && line.startsWith("- 问：")) {
      item = { question: unescapeText(line.slice(4)), answer: "", refs: [] };
      page.questions.push(item);
    } else if (section === "## 问答" && item && line.startsWith("  答：")) {
      item.answer = unescapeText(line.slice(4));
    } else if (section === "## 问答" && item && line === "  （待核实，暂无视频依据）") {
      continue;
    } else if (item && line.startsWith("  - [")) {
      const ref = /^  - \[.* · ([\d.eE+-]+)–([\d.eE+-]+) (?:秒\]\(\.\.\/notes\/([a-f\d-]+)\/index\.html|字符\]\(\.\.\/wiki-sources\/(ext-[a-z\d-]+)\.json)\)(?: <!-- sha256:([a-f\d]{64}) -->)?$/i.exec(line);
      if (!ref) throw new Error("来源链接或秒数格式无效。");
      item.refs.push({ task_id: ref[3] ?? ref[4], start: Number(ref[1]), end: Number(ref[2]), ...(ref[5] && { digest: ref[5] }) });
    } else if (section === "## 相关页面") {
      const link = /^- \[(.*)\]\(\.\/(.*)\.md\)$/.exec(line);
      if (!link || unescapeText(link[1]) !== decodeURIComponent(link[2])) throw new Error("相关页面链接无效。");
      page.related.push(unescapeText(link[1]));
    } else throw new Error(`无法识别的 Wiki 行：${line.slice(0, 80)}`);
  }
  return page;
}
