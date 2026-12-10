import { maxNoteTitleLength } from "../submissions/workbench.mjs";

const styles = `<style>
  .reading-title-editor { margin-top:.35rem; }
  .reading-title-editor form { max-width:30rem; margin:.35rem 0 .65rem; }
  .reading-title-editor label { display:block; font-weight:650; }
  .reading-title-editor input { box-sizing:border-box; width:100%; min-height:2.75rem; padding:.4rem .65rem; border:1px solid var(--line); border-radius:.45rem; background:var(--wb-glass-overlay); color:var(--ink); font:inherit; }
  .reading-title-editor input:focus-visible { outline:2px solid var(--green); outline-offset:2px; }
  .reading-title-actions { display:flex; flex-wrap:wrap; gap:.45rem; margin-top:.55rem; }
  .reading-title-editor button { min-height:2.75rem; padding:.35rem .75rem; border:1px solid var(--line); border-radius:.45rem; background:var(--wb-glass-overlay); color:var(--green); font-weight:650; }
  .reading-title-editor [type="submit"] { background:var(--green); color:var(--wb-on-accent,#fff); }
  .reading-title-editor [data-reading-title-open] { padding-inline:.25rem; border-color:transparent; background:transparent; }
  .reading-title-editor button:disabled { opacity:.65; }
  .reading-title-editor p { margin:.35rem 0; overflow-wrap:anywhere; }
</style>`;

export function renderReadingTitleEditor(html, taskId) {
  const endpoint = `/api/notes/${encodeURIComponent(taskId)}/title`;
  const editor = `<div class="reading-title-editor" data-reading-title-endpoint="${endpoint}" hidden>
    <button type="button" data-reading-title-open aria-controls="reading-title-form" aria-expanded="false">重命名</button>
    <form id="reading-title-form" hidden>
      <label for="reading-title-input">笔记标题</label>
      <input id="reading-title-input" type="text" required maxlength="${maxNoteTitleLength}" aria-describedby="reading-title-error">
      <p id="reading-title-error" role="alert" hidden></p>
      <div class="reading-title-actions">
        <button type="submit">保存</button>
        <button type="button" data-reading-title-cancel>取消</button>
      </div>
    </form>
    <p data-reading-title-status role="status"></p>
  </div>
  <script type="module" src="/reading-title.js"></script>`;
  return html.replace("</head>", () => styles + "\n</head>")
    .replace("<!-- READING_TITLE_EDITOR -->", () => editor);
}
