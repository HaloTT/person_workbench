function escape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function renderReadingLibrary(notes, readingLinks, { page, pageSize, remoteWorkspace }) {
  const entries = notes.slice(0, pageSize).map(({ task_id, title }) =>
    `<li><a href="${escape(readingLinks.urlFor(task_id))}">${escape(title || "未命名视频笔记")}</a></li>`).join("");
  const previous = page > 1 ? `<a rel="prev" href="${escape(readingLinks.libraryUrl(page - 1))}">上一页</a>` : "";
  const next = notes.length > pageSize ? `<a rel="next" href="${escape(readingLinks.libraryUrl(page + 1))}">下一页</a>` : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>工作台视频笔记</title>
  <style>
    :root { color-scheme: light; font: 1rem/1.55 system-ui, sans-serif; color: #162722; background: #f5f7f5; }
    main { max-width: 39rem; margin: 0 auto; padding: 1.25rem; }
    h1 { margin: .75rem 0 1rem; font-size: 1.65rem; }
    ul { list-style: none; margin: 0; padding: 0; border-top: 1px solid #cdd9d3; }
    li { border-bottom: 1px solid #cdd9d3; }
    a { color: #075640; text-underline-offset: .2em; }
    li a { display: block; padding: .9rem 0; overflow-wrap: anywhere; }
    nav { display: flex; gap: 1.5rem; margin-top: 1rem; }
  </style>
</head>
<body><main>
  <h1>工作台视频笔记</h1>
  ${remoteWorkspace ? '<p><a href="/">打开完整工作台</a></p>' : ""}
  ${entries ? `<ul>${entries}</ul>` : "<p>这一页没有已完成的视频笔记。</p>"}
  ${previous || next ? `<nav aria-label="分页">${previous}${next}</nav>` : ""}
</main></body>
</html>`;
}
