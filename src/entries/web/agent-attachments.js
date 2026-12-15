import { api, element } from "./workspace-ui.js";

const formats = ".txt,.md,.markdown,.html,.htm,.csv,.tsv,.json,.log,.pdf,.png,.jpg,.jpeg,.webp";
const image = name => /\.(png|jpe?g|webp)$/iu.test(name);
const maxBytes = 6 * 1024 ** 2;

export function setupAgentAttachments({ button, container, input, onChange }) {
  const picker = document.createElement("input");
  picker.type = "file";
  picker.multiple = true;
  picker.accept = formats;
  picker.hidden = true;
  button.after(picker);
  button.title = "添加文本、PDF 或图片，最多 5 份，每份 6 MiB。图片和扫描页会交给 Codex 识别。";
  container.classList.add("ag-attachments");
  container.setAttribute("aria-live", "polite");
  let items = [];
  let disabled = false;
  let notice = "";
  let queue = Promise.resolve();
  const urls = [];
  const tooLong = () => items.reduce((sum, item) => sum + (item.result?.characters || 0), 0) > 30_000;

  function action(label, description, run) {
    const control = element("button", "", label);
    control.type = "button";
    control.title = description;
    control.setAttribute("aria-label", description);
    control.disabled = disabled;
    control.onclick = run;
    return control;
  }

  function row(item) {
    const { file, result, error } = item;
    const node = element("div", "ag-file");
    const details = element("details", "ag-file-details");
    const summary = element("summary", "", file.name);
    summary.title = file.name;
    const state = result ? result.characters + " 字" : error ? "处理失败" : item.status;
    summary.append(element("small", "", state));
    details.append(summary);
    if (image(file.name) && file.size <= maxBytes && !error) {
      const img = document.createElement("img");
      img.alt = file.name;
      img.src = URL.createObjectURL(file);
      urls.push(img.src);
      details.append(img);
    }
    if (result) {
      const suffix = result.characters > result.preview.length ? "\n…（仅预览前 500 个字符）" : "";
      details.append(element("p", "", result.preview + suffix));
    } else if (!error) {
      details.append(element("p", "", "图片和无文字层的 PDF 页面由 Codex 识别。只保留提取结果。"));
    }
    details.open = item.expanded || Boolean(error);
    details.ontoggle = () => { item.expanded = details.open; };
    node.append(details);
    if (error) {
      details.append(element("p", "ag-file-error", error));
      if (item.retry) node.append(action("重试", "重试上传 " + file.name, () => enqueue(item)));
    }
    const cancel = !error && !result;
    node.append(action(cancel ? "取消" : "移除", (cancel ? "取消上传 " : "移除附件 ") + file.name, () => {
      item.controller?.abort();
      items = items.filter(other => other !== item);
      notice = "";
      render();
    }));
    return node;
  }

  function render(notify = true) {
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    const warning = tooLong() ? "附件合计超过 3 万字符，请减少附件。" : notice;
    container.replaceChildren(...items.map(row));
    if (warning) container.append(element("p", "ag-file-error", warning));
    if (notify) onChange();
  }

  async function upload(item) {
    const { file, controller } = item;
    if (controller.signal.aborted) return;
    item.status = "上传并识别中…";
    if (items.includes(item)) render();
    try {
      const result = await api("/api/agent/attachment", {
        method: "POST", body: file, signal: controller.signal,
        headers: { "Content-Type": "application/octet-stream", "X-Agent-Filename": encodeURIComponent(file.name) }
      });
      if (!result?.id || typeof result.preview !== "string") throw new Error("未收到附件处理结果，请重试。");
      item.result = result;
    } catch (error) {
      if (controller.signal.aborted) return;
      item.error = error.status ? error.message : "附件上传失败，请检查连接后重试。";
      item.retry = !error.status || error.status >= 500 || error.status === 429;
    }
    if (items.includes(item)) render();
  }

  // Keep each upload with its original draft, even if another conversation
  // becomes active before OCR finishes. Limit concurrent local OCR to one.
  function enqueue(item) {
    item.controller = new AbortController();
    item.error = "";
    item.status = "等待上传";
    queue = queue.then(() => upload(item));
    if (items.includes(item)) render();
  }

  function add(files) {
    if (disabled) return;
    notice = "";
    for (const file of files) {
      if (items.length >= 5) { notice = "一次最多 5 份，多余文件未添加。"; break; }
      const item = { file };
      if (!file.size || file.size > maxBytes) item.error = "请使用非空文件，每份最大 6 MiB。";
      else if (!formats.split(",").some(ext => file.name.toLowerCase().endsWith(ext))) {
        item.error = "请使用文本、PDF、PNG、JPEG 或 WebP 文件。";
      } else enqueue(item);
      items.push(item);
    }
    render();
  }

  button.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    add(picker.files);
    picker.value = "";
  });
  input.addEventListener("paste", event => {
    const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
    if (!images.length) return;
    event.preventDefault();
    add(images);
  });

  return {
    snapshot: () => items.slice(),
    restore(saved = []) {
      items = saved.slice();
      notice = "";
      render(false);
    },
    blocked: () => items.some(item => !item.result) || tooLong(),
    ids: () => items.flatMap(item => item.result ? [item.result.id] : []),
    clear() {
      for (const item of items) item.controller?.abort();
      items = [];
      notice = "";
      render();
    },
    setDisabled(value) {
      if (disabled === value) return;
      disabled = button.disabled = picker.disabled = value;
      for (const control of container.querySelectorAll("button")) control.disabled = value;
    }
  };
}
