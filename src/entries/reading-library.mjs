import { addAppearance } from "../appearance.mjs";

function escape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function renderReadingLibrary(notes, readingLinks, { page, pageSize, remoteWorkspace }) {
  const entries = notes.slice(0, pageSize).filter(({ task_id }) => readingLinks.listed?.(task_id) !== false)
    .map(({ task_id, title }) =>
    `<li><a href="${escape(readingLinks.urlFor(task_id))}">${escape(title || "未命名视频笔记")}</a></li>`).join("");
  const previous = page > 1 ? `<a rel="prev" href="${escape(readingLinks.libraryUrl(page - 1))}">上一页</a>` : "";
  const next = notes.length > pageSize ? `<a rel="next" href="${escape(readingLinks.libraryUrl(page + 1))}">下一页</a>` : "";
  const document = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>工作台视频笔记</title>
  <style>
    :root { font: 1rem/1.55 system-ui, "Microsoft YaHei UI", sans-serif; }
    body { margin: 0; color: var(--wb-text); }
    main { box-sizing: border-box; max-width: 43rem; margin: 0 auto; padding: clamp(1rem, 4vw, 3rem); }
    h1 { margin: .2rem 0 .75rem; font-size: clamp(1.6rem, 6vw, 2.4rem); line-height: 1.2; }
    header, ul, .empty {
      border: 1px solid var(--wb-glass-rim);
      background: var(--wb-glass);
      border-radius: .95rem;
      backdrop-filter: var(--wb-glass-filter);
    }
    header, .empty { margin: 0 0 .85rem; padding: .95rem 1rem; }
    header p { margin: .25rem 0 0; }
    ul { list-style: none; margin: 0; padding: .25rem 1rem; }
    li + li { border-top: 1px solid var(--wb-border); }
    a { color: var(--wb-accent); text-underline-offset: .22em; }
    a:focus-visible { outline: 2px solid var(--wb-accent); outline-offset: 2px; border-radius: .25rem; }
    li a { display: block; padding: .85rem 0; overflow-wrap: anywhere; color: var(--wb-text); }
    li a:hover { color: var(--wb-accent); }
    nav { display: flex; gap: 1.5rem; margin-top: 1rem; }
  </style>
</head>
<body><main>
  <header>
    <h1>工作台视频笔记</h1>
    ${remoteWorkspace ? '<p><a href="/">打开完整工作台</a></p>' : ""}
  </header>
  ${entries ? `<ul>${entries}</ul>` : '<p class="empty">这一页没有已完成的视频笔记。</p>'}
  ${previous || next ? `<nav aria-label="分页">${previous}${next}</nav>` : ""}
</main></body>
</html>`;
  return addAppearance(document, { interactive: false });
}
