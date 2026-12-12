export function renderReadingTopics(html, taskId) {
  const editor = `
  <dialog class="topic-ui wb-glass" id="reading-topics" aria-labelledby="reading-topics-title" data-task-id="${encodeURIComponent(taskId)}">
    <div class="topic-heading">
      <h2 id="reading-topics-title">整理到主题</h2>
      <button type="button" data-topic-close autofocus>关闭</button>
    </div>
    <p data-topic-clip></p>
    <form hidden>
      <label>选择主题<select name="topic"></select></label>
      <label hidden>新主题名称<input name="newTopic" maxlength="90" autocomplete="off"></label>
      <label>知识点<textarea name="wording" rows="3" required></textarea></label>
      <fieldset hidden>
        <legend>对照已有知识点</legend>
        <div data-topic-options></div>
        <div data-topic-sources></div>
      </fieldset>
      <p data-topic-hint></p>
      <button class="topic-primary" type="submit">保存知识点</button>
    </form>
    <p role="status"></p>
    <button type="button" data-topic-reload hidden>重新读取主题</button>
    <a href="/#knowledge" hidden>查看知识整理</a>
  </dialog>
  <script type="module" src="/reading-topics.js"></script>`;
  return html.replace("</head>", '<link rel="stylesheet" href="/topics.css">\n</head>')
    .replace("</body>", () => editor + "\n</body>");
}
