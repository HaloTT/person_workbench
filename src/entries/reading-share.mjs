const styles = `<style>
  .reading-share { margin-top:.5rem; font-size:.94rem; }
  .reading-share summary { color:var(--green); }
  .reading-share p { margin:.4rem 0; color:var(--muted); }
  .reading-share .share-actions { display:flex; flex-wrap:wrap; gap:.45rem; margin:.55rem 0; }
  .reading-share button, .reading-share input { min-height:2.75rem; padding:.4rem .65rem; font:inherit; color:var(--green); border:1px solid var(--line); background:var(--note-overlay); border-radius:.5rem; }
  .reading-share input { width:100%; min-width:0; color:var(--ink); }
  .reading-share [role=alert] { color:var(--green); }
</style>`;

export function renderReadingShare(page, id, enabled) {
  const path = "/notes/" + encodeURIComponent(id);
  const controls = enabled ? `<div data-reading-share="/api${path}/share" data-note-path="${path}/" hidden>
      <div class="share-actions">
        <button type="button" data-get-link>获取分享链接</button>
        <button type="button" data-revoke>撤销本篇分享</button>
      </div>
      <input type="text" aria-label="分享链接" readonly hidden>
      <p>撤销后，本篇将从分享目录移除，旧阅读链接和录播链接都会失效。已下载的文件无法收回。</p>
      <p role="status"></p>
      <p role="alert" hidden></p>
    </div>
    <script type="module" src="/reading-share.js"></script>` : "<p>尚未配置对外分享链接。</p>";
  const panel = `<details class="reading-share">
    <summary>分享与下载</summary>
    <a href="${path}/?preview=share" target="_blank" rel="noopener noreferrer">预览别人看到的内容</a>
    <p>分享页和下载的 HTML 只含原作信息与普通笔记。在线分享可回看仍可用的录播。</p>
    ${controls}
  </details>`;
  return page.replace("</head>", () => styles + "\n</head>").replace("<!-- READING_SHARE -->", () => panel);
}
