const demoUrl = "https://example.com/videos/editing-notes";
const commands = [
  { id: "link", icon: "link", title: "投递视频链接", description: "粘贴抖音等平台的分享链接或文案", keywords: "链接 网址 抖音 文案 link url" },
  { id: "video", icon: "video", title: "选择本地视频", description: "从设备选择录屏或视频文件", keywords: "本地 上传 视频 录屏 文件 upload video" },
];

function readVideoUrl(value) {
  const candidate = value.match(/https?:\/\/[^\s<>“”"。，；、）]+/iu)?.[0];
  if (!candidate) return null;

  try {
    const url = new URL(candidate);
    return url.hostname.includes(".") && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function mountPalette({ onSubmit }) {
  const dialog = document.createElement("dialog");
  dialog.className = "home-palette";
  dialog.setAttribute("aria-labelledby", "home-palette-title");
  dialog.innerHTML = `
    <form class="home-palette-form">
      <header class="home-palette-header">
        <span class="home-palette-emblem" aria-hidden="true">↗</span>
        <h2 id="home-palette-title">新建投递</h2>
        <button type="button" class="home-palette-close" data-palette-action="close" aria-label="关闭投递面板"><kbd>Esc</kbd></button>
      </header>
      <div class="home-palette-stage"></div>
      <footer class="home-palette-footer"></footer>
    </form>`;
  document.body.append(dialog);

  const stage = dialog.querySelector(".home-palette-stage");
  const footer = dialog.querySelector(".home-palette-footer");
  let mode = "menu";
  let selected = 0;
  let visibleCommands = [];
  let initialQuery = "";

  function updateOptions({ reset = false } = {}) {
    const search = stage.querySelector("#home-palette-search");
    const list = stage.querySelector("#home-palette-options");
    const raw = search.value.trim();
    const query = raw.toLocaleLowerCase();
    const url = readVideoUrl(raw);
    visibleCommands = url
      ? [{ id: "link", icon: "link", title: "使用此视频链接", description: url.hostname }]
      : commands.filter(command => `${command.title} ${command.keywords}`.includes(query));

    selected = reset || selected >= visibleCommands.length ? 0 : selected;
    list.innerHTML = visibleCommands.map((command, index) => `
      <li id="home-palette-option-${command.id}" class="home-palette-option" role="option"
        aria-selected="${selected === index}" data-palette-option="${index}">
        <span class="home-palette-option-icon home-palette-option-icon--${command.icon}" aria-hidden="true"></span>
        <span class="home-palette-option-text"><strong>${command.title}</strong><span>${command.description}</span></span>
        <span class="home-palette-option-enter" aria-hidden="true">↵</span>
      </li>`).join("");
    search.setAttribute("aria-expanded", String(visibleCommands.length > 0));
    stage.querySelector(".home-palette-empty").hidden = visibleCommands.length > 0;
    if (visibleCommands.length) {
      search.setAttribute("aria-activedescendant", `home-palette-option-${visibleCommands[selected].id}`);
    } else {
      search.removeAttribute("aria-activedescendant");
    }
  }

  function showMenu(query = "") {
    mode = "menu";
    stage.innerHTML = `
      <div class="home-palette-search-wrap">
        <span class="home-palette-search-icon" aria-hidden="true"></span>
        <input id="home-palette-search" class="home-palette-search" role="combobox"
          aria-label="粘贴链接或搜索投递方式" aria-autocomplete="list" aria-controls="home-palette-options"
          placeholder="粘贴视频链接，或搜索投递方式…" autocomplete="off" autofocus>
      </div>
      <div class="home-palette-results">
        <p id="home-palette-options-label">投递方式</p>
        <ul id="home-palette-options" role="listbox" aria-labelledby="home-palette-options-label"></ul>
        <p class="home-palette-empty" role="status" hidden>没有匹配项。试试搜索「链接」或「本地视频」。</p>
      </div>`;
    footer.innerHTML = `
      <span class="home-palette-keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>↵</kbd> 打开</span>
      <span class="home-palette-demo">模拟投递</span>`;
    const search = stage.querySelector("#home-palette-search");
    search.value = query;
    updateOptions({ reset: true });
    if (dialog.open) search.focus();
  }

  function showMode(command, query) {
    mode = command;
    initialQuery = query;
    stage.innerHTML = command === "link" ? `
      <div class="home-palette-field">
        <label for="home-palette-url">视频分享链接或文案</label>
        <textarea id="home-palette-url" rows="3" required placeholder="粘贴视频平台的链接或整段分享文案"></textarea>
        <p class="home-palette-error" id="home-palette-error" role="alert" hidden>请填入一条完整的视频链接。</p>
      </div>` : `
      <div class="home-palette-field">
        <label for="home-palette-file">本地视频</label>
        <input id="home-palette-file" class="home-palette-file" type="file" accept="video/*" required>
      </div>`;
    footer.innerHTML = `
      <button type="button" class="home-palette-back" data-palette-action="back">← 返回</button>
      ${command === "link" ? '<button type="button" class="home-palette-back home-palette-example" data-palette-action="example">填入样例</button>' : ""}
      <button type="submit" class="home-palette-confirm">模拟投递</button>`;
    const field = stage.querySelector(command === "link" ? "#home-palette-url" : "#home-palette-file");
    if (command === "link" && readVideoUrl(query)) field.value = query;
    field.focus();
  }

  function activateCommand(index, submitLink = false) {
    const command = visibleCommands[index];
    if (!command) return;
    const query = stage.querySelector("#home-palette-search").value;
    const url = readVideoUrl(query);
    if (submitLink && url) {
      finishLink(url);
      return;
    }
    showMode(command.id, query);
  }

  function finishLink(url) {
    dialog.close();
    onSubmit({
      title: url.href === demoUrl ? "剪辑节奏练习" : `${url.hostname} 的视频`,
      source: "视频链接",
      url: url.href,
    });
  }

  dialog.addEventListener("input", event => {
    if (event.target.id === "home-palette-search") updateOptions({ reset: true });
    if (event.target.id === "home-palette-url") {
      stage.querySelector("#home-palette-error").hidden = true;
      event.target.removeAttribute("aria-invalid");
      event.target.removeAttribute("aria-describedby");
    }
  });

  dialog.addEventListener("keydown", event => {
    if (event.target.id !== "home-palette-search" || event.isComposing) return;
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step || !visibleCommands.length) return;
    event.preventDefault();
    selected = (selected + step + visibleCommands.length) % visibleCommands.length;
    updateOptions();
  });

  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
    const option = event.target.closest("[data-palette-option]");
    if (option) activateCommand(Number(option.dataset.paletteOption));

    switch (event.target.closest("[data-palette-action]")?.dataset.paletteAction) {
      case "close":
        dialog.close();
        break;
      case "back":
        showMenu(initialQuery);
        break;
      case "example": {
        const field = stage.querySelector("#home-palette-url");
        field.value = demoUrl;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.focus();
        break;
      }
    }
  });

  dialog.querySelector("form").addEventListener("submit", event => {
    event.preventDefault();
    if (mode === "menu") {
      activateCommand(selected, true);
      return;
    }
    if (mode === "link") {
      const field = stage.querySelector("#home-palette-url");
      const url = readVideoUrl(field.value);
      if (url) {
        finishLink(url);
      } else {
        stage.querySelector("#home-palette-error").hidden = false;
        field.setAttribute("aria-invalid", "true");
        field.setAttribute("aria-describedby", "home-palette-error");
        field.focus();
      }
      return;
    }

    const file = stage.querySelector("#home-palette-file").files[0];
    if (!file) return;
    dialog.close();
    onSubmit({ title: file.name, source: "本地视频", filename: file.name });
  });

  return {
    open() {
      if (dialog.open) return;
      showMenu();
      dialog.showModal();
      stage.querySelector("#home-palette-search").focus();
    },
  };
}
