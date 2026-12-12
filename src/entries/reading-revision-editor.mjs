export function renderReadingRevisionEditor(html, taskId) {
  const marker = "<!-- READING_TITLE_EDITOR -->";
  const titleScript = '<script type="module" src="/reading-title.js"></script>';
  const anchor = html.includes(marker) ? marker : titleScript;
  if (!html.includes(anchor)) return html;
  const endpoint = "/api/notes/" + encodeURIComponent(taskId) + "/revisions";
  const controls = `
    <button type="button" id="revision-open" aria-haspopup="dialog" aria-controls="note-revision" hidden>修订笔记</button>
    <span id="revision-result" role="status"></span>`;
  // Newer templates already group the controls. Preserve the title editor's direct parent.
  const actions = html.includes('class="note-tools"') || anchor === titleScript ? anchor + controls
    : `<div class="revision-actions">${marker}${controls}</div>`;
  const editor = `<dialog class="wb-glass" id="note-revision" aria-labelledby="revision-heading" data-endpoint="${endpoint}">
    <form autocomplete="off">
      <div class="revision-bar">
        <h2 id="revision-heading">修订笔记</h2>
        <button type="button" data-close>关闭</button>
      </div>
      <div class="revision-body">
        <div data-content hidden>
          <label for="revision-version">版本记录</label>
          <select id="revision-version"></select>
          <p data-history></p>
          <p data-wiki-source hidden></p>
          <details data-previous hidden>
            <summary>查看这次修订涉及的引用</summary>
            <ul></ul>
          </details>
          <label for="revision-tags">标签</label>
          <input id="revision-tags" type="text" aria-describedby="revision-tags-help">
          <p id="revision-tags-help">用逗号分隔，最多 20 个。留空可清除标签。</p>
          <label for="revision-summary">摘要</label>
          <textarea id="revision-summary" rows="4" maxlength="4000" required></textarea>
          <div data-transcript hidden>
            <h3>逐字稿与精炼文字稿</h3>
            <label for="revision-search">查找段落</label>
            <input id="revision-search" type="search" placeholder="输入关键词或时间码">
            <div class="revision-pages">
              <button type="button" data-prev>上一页</button>
              <select aria-label="段落页码" data-page></select>
              <button type="button" data-next>下一页</button>
            </div>
            <div data-rows></div>
          </div>
        </div>
        <div data-review hidden>
          <h3 tabindex="-1">请复核相关引用</h3>
          <p>修订不会重写已有引用或自测依据。请核对下列记录的表述，原文不符时请在知识库检查来源。</p>
          <ul></ul>
          <button type="button" data-back>返回检查</button>
        </div>
      </div>
      <div class="revision-bar">
        <span data-message role="status" aria-live="polite"></span>
        <button type="button" data-retry hidden>重新读取</button>
        <button type="submit" hidden>保存修订</button>
      </div>
    </form>
  </dialog>
  <script type="module" src="/reading-revision.js"></script>`;
  return html.replace("</head>", '<link rel="stylesheet" href="/reading-revision.css">\n</head>')
    .replace(anchor, () => actions)
    .replace("</main>", () => editor + "\n</main>");
}
