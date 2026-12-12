import { addReadingAction } from "./reading-header.mjs";

const marker = "<!-- READING_FEEDBACK -->";

const styles = `  <style>
    .reading-feedback { --feedback-error:#9b3a33; --feedback-error-wash:#fae0d7; }
    [data-wb-theme="dark"] .reading-feedback { --feedback-error:#ffab9b; --feedback-error-wash:#481f23; }
    .reading-feedback-link { display:inline-block; padding:.4rem 0; white-space:nowrap; }
    .reading-feedback { max-width:48rem; margin:1.5rem auto 0; padding:clamp(.9rem,2.5vw,1.5rem); scroll-margin-top:5rem; overflow-wrap:anywhere; }
    .reading-feedback p { margin:.45rem 0; }
    .reading-feedback [data-feedback-status], .reading-feedback .feedback-meta { color:var(--muted); font-size:.91rem; }
    .reading-feedback .feedback-reading { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.4rem 1rem; margin:.5rem 0 1rem; padding-bottom:1rem; border-bottom:1px solid var(--line); }
    .reading-feedback h3 { margin:0; font-size:1.06rem; }
    .reading-feedback button { min-height:2.75rem; padding:.4rem .8rem; border-radius:.45rem; border:1px solid var(--line); background:var(--wb-glass-overlay,#fff); color:var(--green); font-weight:650; }
    .reading-feedback .feedback-primary { background:var(--green); color:var(--wb-on-accent,#fff); border-color:var(--green); }
    .reading-feedback button:disabled { opacity:.6; }
    .reading-feedback .feedback-question { min-width:0; margin:.8rem 0 0; padding:.85rem; border:1px solid var(--line); border-radius:.65rem; background:var(--wb-glass-overlay,#fff); }
    .reading-feedback .feedback-question legend { max-width:100%; padding:0 .25rem; font-weight:700; }
    .reading-feedback .feedback-options { display:grid; gap:.3rem; margin:.65rem 0; }
    .reading-feedback .feedback-options label { display:flex; align-items:baseline; gap:.5rem; min-height:2.75rem; padding:.45rem .55rem; border:1px solid var(--line); border-radius:.4rem; cursor:pointer; }
    .reading-feedback .feedback-options label:has(:checked) { background:var(--wash); border-color:var(--green); }
    .reading-feedback input { flex:none; margin:0; accent-color:var(--green); }
    .reading-feedback .feedback-result { padding:.65rem .8rem; border-inline-start:3px solid var(--green); background:var(--wash); }
    .reading-feedback .feedback-result[data-correct="false"] { border-color:var(--feedback-error); background:var(--feedback-error-wash); }
    .reading-feedback .feedback-result blockquote { margin:.2rem 0 .65rem; }
    .reading-feedback [data-feedback-error], .reading-feedback .feedback-error { color:var(--feedback-error); }
    #transcript .transcript-line:focus { outline:2px solid var(--green); outline-offset:2px; background:var(--wash); }
  </style>`;

const personalStyles = `<style>
    #reading-personal-text { display:grid; gap:.65rem; padding:.75rem 0 1rem; margin-bottom:1rem; border-bottom:1px solid var(--line); scroll-margin-top:5rem; }
    #reading-personal-text textarea { width:100%; min-width:0; min-height:6rem; box-sizing:border-box; padding:.7rem; border:1px solid var(--line); border-radius:.45rem; background:var(--note-overlay); color:var(--ink); font:inherit; resize:vertical; }
    #reading-personal-text textarea:focus-visible { outline:2px solid var(--green); outline-offset:2px; }
    #reading-personal-text pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:14rem; overflow:auto; font:inherit; }
    .personal-text-actions { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem .75rem; }
    .personal-text-actions [role="status"] { color:var(--muted); font-size:.91rem; }
    .personal-text-actions [role="status"].feedback-error { color:var(--feedback-error); }
  </style>`;

export function renderReadingFeedbackPanel(html, taskId, personalText = false) {
  const endpoint = "/api/reading-feedback/" + encodeURIComponent(taskId);
  const editor = personalText ? `
    <form id="reading-personal-text" autocomplete="off" data-endpoint="${endpoint}/personal-text">
      <h3><label for="reading-personal-input">我的笔记</label></h3>
      <textarea id="reading-personal-input" data-personal-text rows="5" maxlength="65536" disabled></textarea>
      <div data-personal-conflict hidden>
        <p>另一处已保存的内容</p>
        <pre></pre>
        <button type="button" data-personal-use-latest>采用该版本</button>
      </div>
      <div class="personal-text-actions">
        <button type="submit" class="feedback-primary" data-personal-text-save disabled>保存笔记</button>
        <button type="button" data-personal-retry hidden>重试加载</button>
        <a href="/" target="_blank" rel="noopener noreferrer" data-personal-sign-in hidden>在新标签页登录</a>
        <span data-personal-text-status role="status" aria-live="polite">正在读取个人笔记…</span>
      </div>
    </form>
    <script type="module" src="/reading-personal-text.js"></script>` : "";
  const panel = `  <section class="reading-feedback" id="reading-feedback" aria-labelledby="reading-feedback-title" data-endpoint="${endpoint}">
    <h2 id="reading-feedback-title">阅读反馈</h2>
    ${editor}
    <noscript><p>在支持脚本的浏览器中打开这篇笔记，即可提交阅读反馈。</p></noscript>
    <p data-feedback-status role="status" hidden></p>
    <p data-feedback-error role="alert" hidden></p>
    <button type="button" data-feedback-reload hidden>重试加载</button>
    <p data-feedback-sign-in hidden><a href="/">打开工作台登录</a>，登录后返回这篇笔记即可反馈。</p>
    <div data-feedback-content hidden>
      <div class="feedback-reading">
        <p data-feedback-read-state></p>
        <button type="button" data-feedback-read></button>
      </div>
      <h3>自测</h3>
      <p data-feedback-quiz-state role="status" tabindex="-1"></p>
      <button type="button" class="feedback-primary" data-feedback-prepare>生成自测题</button>
      <div data-feedback-questions></div>
    </div>
  </section>
  <script type="module" src="/reading-feedback.js"></script>`;
  const document = addReadingAction(html.replace("</head>", () => styles + (personalText ? personalStyles : "") + "\n</head>"),
    '<a class="reading-feedback-link" href="#reading-feedback">阅读反馈</a>' +
    (personalText ? '<a class="reading-feedback-link" href="#reading-personal-text">我的笔记</a>' : ""));
  return document.includes(marker)
    ? document.replace(marker, () => panel)
    : document.replace("</main>", () => panel + "\n</main>");
}
