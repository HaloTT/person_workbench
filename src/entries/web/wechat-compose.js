const attachmentLimit = 100 * 1024 ** 2;
const emoji = ["😀", "😂", "😊", "🥹", "😅", "❤️", "👍", "👏", "🙏", "🎉", "👀", "✅"];
const icon = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const mic = icon("M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0Z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4 M9 22h6");
const sound = icon("M4 10h3l4-4v12l-4-4H4z M15 9a4 4 0 0 1 0 6 M18 6a8 8 0 0 1 0 12");
const smile = icon("M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M8 10h.1m7.8 0h.1 M8 14q4 5 8 0");
const plus = icon("M12 4v16 M4 12h16");
const photo = icon("M4 4h16v16H4z M4 16l5-5 4 4 2-2 5 5 M15 8h.1");
const camera = icon("M3 7h4l2-3h6l2 3h4v13H3z M12 10a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z");
const folder = icon("M3 6h7l2 3h9v11H3z");

export const wechatComposerMarkup = `
  <form id="wechat-compose" class="wechat-compose">
    <div class="wechat-attachment" data-attachment hidden>
      <div data-preview></div><span data-filename></span>
      <button type="button" class="wechat-icon-button" data-remove aria-label="移除附件">×</button>
    </div>
    <div class="wechat-capture" data-capture hidden>
      <video autoplay muted playsinline hidden></video>
      <button type="button" class="btn secondary" data-capture-done></button>
      <button type="button" class="text-btn" data-capture-cancel>取消</button>
    </div>
    <div class="wechat-compose-row">
      <button type="button" class="wechat-icon-button" data-voice aria-label="录制语音" title="录制语音">${sound}</button>
      <div class="wechat-draft-wrap">
        <textarea id="wechat-draft" rows="1" maxlength="2000" placeholder="发消息…"
          enterkeyhint="enter" aria-label="发送到微信的消息"></textarea>
        <button type="button" class="wechat-icon-button wechat-dictation" data-dictate aria-label="语音转文字"
          aria-pressed="false" title="语音转文字">${mic}</button>
      </div>
      <button type="button" class="wechat-icon-button" data-toggle="emoji" aria-controls="wechat-emoji"
        aria-expanded="false" aria-label="表情" title="表情">${smile}</button>
      <button type="button" class="wechat-icon-button" data-toggle="attachments" aria-controls="wechat-attachment-menu"
        aria-expanded="false" aria-label="添加附件" title="添加附件">${plus}</button>
      <button id="wechat-send" class="btn primary" type="submit" hidden disabled>发送</button>
    </div>
    <div id="wechat-emoji" class="wechat-emoji" role="group" aria-label="插入表情" hidden>
      ${emoji.map(symbol => `<button type="button" class="wechat-icon-button">${symbol}</button>`).join("")}
    </div>
    <div id="wechat-attachment-menu" class="wechat-attachment-menu" role="group" aria-label="附件来源" hidden>
      <button type="button" data-pick="album"><span>${photo}</span>照片</button>
      <button type="button" data-pick="camera"><span>${camera}</span>拍摄</button>
      <button type="button" data-pick="file"><span>${folder}</span>文件</button>
    </div>
    <input type="file" accept="image/*,video/*" data-picker="album" hidden>
    <input type="file" accept="image/*" capture="environment" data-picker="camera" hidden>
    <input type="file" accept="audio/*" capture data-picker="voice" hidden>
    <input type="file" data-picker="file" hidden>
    <p id="wechat-send-status" class="form-message" role="status" hidden></p>
  </form>`;

function messageId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function setupWechatComposer(form, { send, onSent, message }) {
  const within = selector => form.querySelector(selector);
  const draft = within("#wechat-draft");
  const submit = within("#wechat-send");
  const status = within("#wechat-send-status");
  const attachmentRow = within("[data-attachment]");
  const preview = within("[data-preview]");
  const tray = within("[data-capture]");
  const cameraPreview = tray.querySelector("video");
  const finish = within("[data-capture-done]");
  const voice = within("[data-voice]");
  const dictation = within("[data-dictate]");
  const tools = [...form.querySelectorAll("[data-toggle]")];
  const coarsePointer = matchMedia("(pointer: coarse)");
  let openTool;
  let attachment;
  let previewUrl;
  let request;
  let sending = false;
  let capture;
  let recognition;

  const feedback = (value = "", error = false) => message(status, value, error);

  function showTool(name, returnFocus = false) {
    const previous = openTool;
    openTool = name;
    for (const button of tools) {
      const open = button.dataset.toggle === name;
      button.setAttribute("aria-expanded", String(open));
      form.querySelector("#" + button.getAttribute("aria-controls")).hidden = !open;
      if (returnFocus && button.dataset.toggle === previous) button.focus();
    }
  }

  function update() {
    draft.style.height = "auto";
    draft.style.height = draft.scrollHeight + 2 + "px";
    submit.hidden = !attachment && !draft.value.trim();
    submit.disabled = submit.hidden || sending || Boolean(capture || recognition);
    voice.disabled = sending || Boolean(capture || recognition);
    dictation.disabled = sending || Boolean(capture);
    for (const control of [...tools, within("[data-remove]")]) control.disabled = sending || Boolean(capture || recognition);
    draft.readOnly = sending;
  }

  function insertText(text) {
    const { selectionStart, selectionEnd, value, maxLength } = draft;
    if (value.length - (selectionEnd - selectionStart) + text.length > maxLength) {
      feedback("消息最多可输入 2000 个字符。", true);
      return;
    }
    draft.setRangeText(text, selectionStart, selectionEnd, "end");
    feedback();
    update();
  }

  function selectAttachment(file, source) {
    if (file && (!file.size || file.size > attachmentLimit)) {
      feedback("请选择 1 字节至 100 MiB 的附件。", true);
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
    preview.replaceChildren();
    attachment = file && { file, source, id: messageId() };
    attachmentRow.hidden = !file;
    if (file) {
      within("[data-filename]").textContent = file.name;
      const tag = source === "voice" ? "audio" : source === "album" && /^image\//.test(file.type) ? "img" : null;
      if (tag) {
        const media = document.createElement(tag);
        if (tag === "audio") media.controls = true;
        else media.alt = "";
        previewUrl = URL.createObjectURL(file);
        media.src = previewUrl;
        media.addEventListener("error", () => media.remove(), { once: true });
        preview.append(media);
      }
    }
    feedback();
    update();
  }

  function releaseCapture(session) {
    if (capture !== session) return;
    capture = undefined;
    clearTimeout(session.timer);
    session.stream?.getTracks().forEach(track => track.stop());
    cameraPreview.srcObject = null;
    cameraPreview.hidden = true;
    tray.hidden = true;
    update();
  }

  function cancelCapture() {
    if (!capture) return false;
    const session = capture;
    if (session.recorder?.state === "recording") session.recorder.stop();
    releaseCapture(session);
    feedback();
    return true;
  }

  async function startCapture(kind) {
    const audio = kind === "audio";
    if (!navigator.mediaDevices?.getUserMedia || (audio && !window.MediaRecorder)) {
      showTool();
      within(`[data-picker="${audio ? "voice" : "camera"}"]`).click();
      return;
    }
    showTool();
    const session = { kind };
    capture = session;
    finish.disabled = true;
    finish.textContent = audio ? "结束录音" : "拍照";
    tray.hidden = false;
    feedback("正在请求设备权限…");
    update();
    try {
      const stream = await navigator.mediaDevices.getUserMedia(audio ? { audio: true } : { video: { width: { ideal: 1280 } } });
      if (capture !== session) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      session.stream = stream;
      if (audio) {
        const recorder = session.recorder = new MediaRecorder(stream);
        const chunks = [];
        recorder.addEventListener("dataavailable", event => chunks.push(event.data));
        recorder.addEventListener("error", () => {
          if (capture !== session) return;
          releaseCapture(session);
          feedback("录音中断，请重试。", true);
        }, { once: true });
        recorder.addEventListener("stop", () => {
          if (capture !== session) return;
          releaseCapture(session);
          const type = recorder.mimeType || chunks[0]?.type;
          const extension = type?.includes("mp4") ? "m4a" : type?.includes("ogg") ? "ogg" : "webm";
          selectAttachment(new File(chunks, `语音-${Date.now()}.${extension}`, { type }), "voice");
        }, { once: true });
        recorder.start();
        session.timer = setTimeout(() => finish.click(), 60_000);
        finish.disabled = false;
        feedback("正在录音，最长 60 秒。");
      } else {
        cameraPreview.hidden = false;
        cameraPreview.srcObject = stream;
        if (!cameraPreview.videoWidth) cameraPreview.addEventListener("loadedmetadata", () => {
          if (capture === session) finish.disabled = false;
        }, { once: true });
        else finish.disabled = false;
        feedback();
      }
    } catch {
      if (capture !== session) return;
      releaseCapture(session);
      feedback(audio ? "无法启用麦克风，请检查权限或选择已有录音。" : "无法启用相机，请检查权限或从「照片」选择图片。", true);
    }
  }

  function stopDictation() {
    if (!recognition) return false;
    const active = recognition;
    recognition = undefined;
    active.abort();
    dictation.setAttribute("aria-pressed", "false");
    feedback();
    update();
    return true;
  }

  dictation.addEventListener("click", () => {
    if (stopDictation()) return;
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!window.isSecureContext || !SpeechRecognition) {
      feedback("当前页面的浏览器听写不可用。可使用设备键盘的听写功能。", true);
      return;
    }
    showTool();
    const active = recognition = new SpeechRecognition();
    active.lang = "zh-CN";
    active.onresult = event => {
      if (recognition === active) insertText(event.results[0][0].transcript);
    };
    active.onerror = () => {
      if (recognition === active) feedback("听写未完成，请检查麦克风权限或重试。", true);
    };
    active.onend = () => {
      if (recognition !== active) return;
      recognition = undefined;
      dictation.setAttribute("aria-pressed", "false");
      if (status.textContent === "正在听写…") feedback();
      update();
    };
    try {
      active.start();
      dictation.setAttribute("aria-pressed", "true");
      feedback("正在听写…");
      update();
    } catch {
      recognition = undefined;
      feedback("无法启动听写。", true);
    }
  });

  for (const button of tools) button.addEventListener("click", () => {
    showTool(openTool === button.dataset.toggle ? undefined : button.dataset.toggle);
  });
  within("#wechat-emoji").addEventListener("click", event => {
    const button = event.target.closest("button");
    if (button) insertText(button.textContent);
  });
  within("#wechat-attachment-menu").addEventListener("click", event => {
    const button = event.target.closest("[data-pick]");
    if (!button) return;
    const source = button.dataset.pick;
    showTool(undefined, true);
    if (source === "camera" && !coarsePointer.matches && navigator.mediaDevices?.getUserMedia) startCapture("photo");
    else within(`[data-picker="${source}"]`).click();
  });
  for (const picker of form.querySelectorAll("[data-picker]")) picker.addEventListener("change", () => {
    const source = picker.dataset.picker;
    if (picker.files[0]) selectAttachment(picker.files[0], source === "camera" ? "album" : source);
    picker.value = "";
  });
  within("[data-remove]").addEventListener("click", () => {
    selectAttachment();
    tools[1].focus();
  });
  voice.addEventListener("click", () => startCapture("audio"));
  within("[data-capture-cancel]").addEventListener("click", () => {
    cancelCapture();
    feedback();
    voice.focus();
  });
  finish.addEventListener("click", () => {
    if (!capture) return;
    const session = capture;
    finish.disabled = true;
    if (session.kind === "audio") {
      if (session.recorder.state === "recording") session.recorder.stop();
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = cameraPreview.videoWidth;
    canvas.height = cameraPreview.videoHeight;
    canvas.getContext("2d").drawImage(cameraPreview, 0, 0);
    canvas.toBlob(blob => {
      if (capture !== session) return;
      releaseCapture(session);
      if (blob) selectAttachment(new File([blob], `照片-${Date.now()}.jpg`, { type: blob.type }), "album");
      else feedback("无法保存这张照片，请重试。", true);
    }, "image/jpeg", .9);
  });
  draft.addEventListener("focus", () => { showTool(); update(); });
  draft.addEventListener("input", () => { if (!sending) feedback(); update(); });
  draft.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 || coarsePointer.matches) return;
    event.preventDefault();
    if (!submit.disabled) form.requestSubmit();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const file = attachment;
    const text = draft.value.trim();
    if (!file && request?.text !== text) request = { id: messageId(), text };
    sending = true;
    showTool();
    update();
    feedback(file ? "正在上传附件…" : "正在提交…");
    try {
      const result = await send(file ?? request);
      if (result.status !== "queued") throw new Error("未收到发送队列的确认。");
      if (file) selectAttachment();
      else { draft.value = ""; request = undefined; }
      feedback();
      onSent();
    } catch (error) {
      feedback("提交失败。 " + error.message, true);
    } finally {
      sending = false;
      update();
    }
  });
  function dismissTools() {
    if (cancelCapture() || stopDictation()) return true;
    if (!openTool) return false;
    showTool(undefined, true);
    return true;
  }
  function suspend() {
    cancelCapture();
    stopDictation();
    showTool();
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) suspend(); });
  return { update, dismissTools, suspend };
}
