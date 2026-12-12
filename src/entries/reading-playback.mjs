const styles = `<style>
  #reading-playback { font-size:.94rem; margin-top:.65rem; }
  #reading-playback summary { color:var(--green); }
  #reading-playback p { color:var(--muted); margin:.35rem 0; }
  #reading-playback button, .player .quick-annotation {
    min-height:2.75rem; padding:.35rem .75rem; font:inherit; font-weight:650;
    color:var(--green); border:1px solid var(--line); border-radius:.5rem; background:var(--note-overlay);
  }
  #reading-playback [data-resume], #reading-playback [type=submit] {
    color:var(--note-accent-text); background:var(--green); border-color:var(--green);
  }
  #reading-playback [data-resume] { margin-bottom:.6rem; }
  #reading-playback button:disabled { opacity:.6; }
  #reading-playback [role=alert] { color:var(--green); }
  #reading-playback form { display:grid; gap:.5rem; margin-top:.5rem; }
  #reading-playback input, #reading-playback textarea {
    min-height:2.75rem; padding:.55rem; border:1px solid var(--line); border-radius:.5rem;
    background:var(--note-overlay); color:var(--ink); font:inherit;
  }
  #reading-playback input { width:9rem; max-width:100%; }
  #reading-playback textarea { width:100%; resize:vertical; }
  #reading-playback :is(input, textarea):focus-visible { outline:2px solid var(--green); outline-offset:2px; }
  #reading-playback ul { list-style:none; padding:0; margin:0; max-height:18rem; overflow:auto; }
  #reading-playback li { padding:.65rem 0; border-bottom:1px solid var(--line); }
  #reading-playback li button:last-of-type { float:right; font-weight:400; border-color:transparent; background:transparent; }
  #reading-playback li p { clear:both; color:var(--ink); white-space:pre-wrap; }
  .player .quick-annotation { display:block; width:100%; font-size:.9rem; border:none; border-radius:0; border-top:1px solid var(--line); }
</style>`;

export function renderReadingPlayback(page, id) {
  const html = `<section id="reading-playback" data-endpoint="/api/notes/${encodeURIComponent(id)}/playback" aria-label="本人播放进度和摘记" hidden>
    <button type="button" data-resume hidden></button>
    <p role="status" data-progress-status>正在读取播放进度…</p>
    <button type="button" data-retry hidden>重新读取进度</button>
    <details hidden>
      <summary>时间码摘记 <span data-count></span></summary>
      <button type="button" data-add>写摘记</button>
      <form autocomplete="off" hidden>
        <label>原片时间 <input type="text" name="time" required maxlength="20" placeholder="23:00" aria-describedby="time-help"></label>
        <p id="time-help">可填写分和秒，例如 23:00，也可直接填写秒数。</p>
        <label>我的想法<textarea name="text" rows="3" maxlength="4096" required></textarea></label>
        <div>
          <button type="submit">保存摘记</button>
          <button type="button" data-cancel>取消</button>
        </div>
      </form>
      <p data-note-status role="status" hidden></p>
      <p data-note-error role="alert" hidden></p>
      <ul aria-label="按时间排序的摘记"></ul>
    </details>
  </section>
  <script type="module" src="/reading-playback.js"></script>`;
  return page.replace("</head>", () => styles + "\n</head>").replace("<!-- READING_PLAYBACK -->", () => html);
}
