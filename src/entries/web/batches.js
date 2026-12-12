import { $, api, element, localLink, message } from "./navigation.js";
import { matchesRecordingDuration } from "./video-timeline.js";

const stages = { queued: "排队中", source: "核对来源", transcript: "取得时间稿", summary: "生成笔记" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short"
});
const post = (path, body, signal) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal
});

export function discoveryProgress(task) {
  if (!task.notes?.length) return "";
  const completed = task.notes.filter(note => note.note_id).length;
  const state = task.status === "running" ? "处理中" : !completed ? "处理失败" :
    completed === task.notes.length ? "已完成" : "部分成功";
  return state + " " + completed + "/" + task.notes.length;
}

function originalLink(url, label) {
  const link = element("a", "action-link", label);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.href = url;
  return link;
}

function setupRecovery(onChange) {
  const dialog = $("batch-recovery");
  const form = $("recovery-form");
  const fileInput = $("recovery-file");
  const video = $("recovery-video");
  const duration = $("recovery-duration");
  const confirmed = $("recovery-confirmed");
  const submit = $("recovery-submit");
  const notice = $("recovery-notice");
  const detail = $("recovery-detail");
  let selected, target, objectUrl, subtitleText, controller;

  function resetPreview() {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    subtitleText = undefined;
    video.removeAttribute("src");
    video.hidden = true;
    video.load();
    message(detail, "");
    message(notice, "");
    confirmed.checked = false;
    submit.disabled = true;
  }

  function sync() {
    const seconds = Number(duration.value);
    const actual = video.duration;
    const recording = objectUrl && video.currentSrc === objectUrl && !video.error && Number.isFinite(actual) && actual > 0;
    const mismatch = recording && seconds > 0 && !matchesRecordingDuration(seconds, actual);
    if (recording) {
      message(detail, "录播时长 " + actual.toFixed(2) + " 秒" + (mismatch ? "，与原作不符，请更换文件。" : "。"), mismatch);
    }
    submit.disabled = Boolean(controller || mismatch || !confirmed.checked || !(seconds > 0) || !(recording || subtitleText));
  }

  duration.addEventListener("input", () => { confirmed.checked = false; sync(); });
  confirmed.addEventListener("change", sync);
  video.addEventListener("loadedmetadata", sync);
  video.addEventListener("durationchange", sync);
  video.addEventListener("error", () => {
    if (!objectUrl || !video.error || video.currentSrc !== objectUrl) return;
    message(notice, "浏览器无法读取这份录播，请换用可预览的视频。", true);
    sync();
  });
  fileInput.addEventListener("change", async () => {
    resetPreview();
    const file = selected = fileInput.files[0];
    if (!file) return;
    if (/\.(srt|vtt)$/iu.test(file.name)) {
      try {
        if (file.size > 1024 * 1024) throw new Error();
        const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (selected !== file) return;
        const lines = text.split(/\r?\n/u);
        const ranges = lines.flatMap((line, index) => line.includes("-->") ? [index] : []);
        if (!ranges.length) throw new Error();
        subtitleText = text;
        const examples = new Set([ranges[0], ranges[Math.floor(ranges.length / 2)], ranges.at(-1)]);
        const sample = [...examples].map(i => lines[i].slice(0, 42) + "  " + (lines[i + 1] || "").slice(0, 60));
        message(detail, "共 " + ranges.length + " 段，请对照原作核对字幕\n" + sample.join("\n"));
        sync();
      } catch {
        if (selected === file) message(notice, "请检查 UTF-8 字幕、时间码和文件大小（最多 1 MB）。", true);
      }
    } else {
      objectUrl = URL.createObjectURL(file);
      video.hidden = false;
      video.src = objectUrl;
    }
  });

  $("recovery-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    controller?.abort();
    selected = undefined;
    resetPreview();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled || !selected || !dialog.open) return;
    const timeline = { original: target.note.original, confirmed: confirmed.checked, duration_seconds: Number(duration.value) };
    const request = controller = new AbortController();
    fileInput.disabled = confirmed.disabled = duration.disabled = true;
    sync();
    message(notice, subtitleText ? "正在校验时间码…" : "正在上传并核对录播时长…");
    try {
      if (subtitleText) {
        await post(target.path + "/subtitles", { ...timeline, subtitles: subtitleText }, request.signal);
      } else {
        await api(target.path + "/recording?name=" + encodeURIComponent(selected.name), {
          method: "POST", headers: { "Content-Type": "application/octet-stream",
            "X-Workbench-Timeline": encodeURIComponent(JSON.stringify(timeline)) },
          signal: request.signal, body: selected
        });
      }
      if (!dialog.open || request.signal.aborted) return;
      dialog.close();
      onChange();
    } catch (error) {
      if (!request.signal.aborted) message(notice, error.message, true);
    } finally {
      controller = null;
      fileInput.disabled = confirmed.disabled = duration.disabled = false;
      sync();
    }
  });

  return (path, note) => {
    target = { path, note };
    form.reset();
    resetPreview();
    $("recovery-original").href = note.original;
    $("recovery-original").textContent = "打开原作核对 · " + note.title;
    duration.value = note.duration_seconds || "";
    duration.readOnly = Boolean(note.duration_seconds);
    dialog.showModal();
    fileInput.focus();
  };
}

export function setupBatches(refreshTasks) {
  let access, observer, session, timer, next, sequence = 0, signature;
  const section = $("batches");
  const status = $("batch-record-notice");
  const cursors = [null];
  const options = $("batch-options");
  const records = $("batch-records");
  const notice = $("batch-notice");
  const older = $("batch-older");
  const newer = $("batch-newer");
  const choice = $("batch-choice");
  const preview = $("batch-preview");
  const submit = $("batch-submit");
  const all = $("batch-all");
  const more = $("batch-more");
  const confirm = $("batch-confirm");
  const selected = () => [...options.querySelectorAll("input:checked")].map(box => box.value);
  const changed = () => { void refreshTasks(); void refresh(); };
  const supply = setupRecovery(changed);

  function renderItems(parent, task) {
    if (!task.notes?.length) return;
    const list = element("ol", "batch-items");
    for (const [index, note] of task.notes.entries()) {
      const row = element("li");
      const group = element("div", "batch-controls");
      if (note.original) group.append(originalLink(note.original, "原作 · " + note.title));
      else group.append(element("strong", "", note.title));
      if (note.note_id) {
        group.append(localLink("/notes/" + note.note_id + "/", note.reused ? "已复用 · 阅读笔记" : "阅读笔记"));
      }
      if (note.supplied) group.append(element("span", "task-meta", note.supplied === "recording" ? "已补录播" : "已补字幕"));
      if (note.attempts > 1) group.append(element("span", "task-meta", "已尝试 " + note.attempts + " 次"));
      row.append(group);
      if (note.error) {
        const failure = element("p", "task-error", (stages[note.failure_stage] || "处理") + "失败 · " + note.error);
        row.append(failure);
        if (access && task.status !== "running" && note.original) {
          const { signal } = access;
          const path = "/api/video-discoveries/" + task.id + "/items/" + (index + 1);
          const actions = element("div", "batch-controls");
          const retry = element("button", "text-btn", "重试此项");
          const add = element("button", "text-btn", "补交字幕或录播");
          retry.type = add.type = "button";
          retry.dataset.batchKey = path + "/retry";
          add.dataset.batchKey = path + "/supply";
          retry.addEventListener("click", async () => {
            retry.disabled = add.disabled = true;
            try {
              await post(path + "/retry", {}, signal);
              if (!signal.aborted) changed();
            } catch (error) {
              if (!signal.aborted) failure.textContent = error.message;
            } finally { retry.disabled = add.disabled = false; }
          }, { signal });
          add.addEventListener("click", () => supply(path, note), { signal });
          actions.append(retry, add);
          row.append(actions);
        }
      } else if (!note.note_id) row.append(element("p", "task-meta", stages[note.stage] || "处理中"));
      list.append(row);
    }
    parent.append(list);
  }

  function syncChoice() {
    const count = selected().length;
    const total = options.childElementCount;
    submit.hidden = all.hidden = !total;
    all.textContent = count === total || count === 100 ? "清空选择" : total > 100 ? "选择前 100 条" : "全选";
    submit.textContent = "投递所选（" + count + "）";
    submit.disabled = !count || count > 100;
    for (const box of options.querySelectorAll("input")) box.disabled = !box.checked && count >= 100;
  }

  function showPreview(page) {
    session = page.preview;
    choice.hidden = false;
    preview.hidden = true;
    $("batch-name").textContent = page.title;
    more.hidden = !page.more;
    confirm.hidden = !page.waiting;
    for (const item of page.items) {
      const row = element("li", "batch-controls");
      const label = element("label", "batch-check");
      const box = element("input");
      box.type = "checkbox";
      box.value = item.id;
      label.append(box, element("span", "", item.title));
      row.append(label, originalLink(item.url, "原作"));
      options.append(row);
    }
    syncChoice();
    message(notice, page.waiting ? "请在工作台电脑弹出的抖音窗口登录本人账号，打开指定收藏夹，滚动到末尾，再回来确认。" :
      ["已预览 " + options.childElementCount + " 条作品。", page.skipped ? "本页跳过 " + page.skipped + " 条不可用作品。" : "",
        page.warning, options.childElementCount ? "每批最多 100 条，预览保留 15 分钟。" : ""].filter(Boolean).join(" "));
  }

  function reset() {
    session = undefined;
    options.replaceChildren();
    choice.hidden = true;
    preview.hidden = false;
    message(notice, "");
  }

  function setBusy(busy) {
    for (const control of section.querySelectorAll("#batch-preview button, #batch-choice button, #batch-choice input")) {
      control.disabled = busy;
    }
    if (!busy) syncChoice();
  }

  async function perform(action, label, data, accept = showPreview) {
    if (!access) return;
    const { signal } = access;
    setBusy(true);
    message(notice, label);
    try {
      const result = await post("/api/favorite-batches/" + action, { preview: session, ...data }, signal);
      if (!signal.aborted) accept(result);
    } catch (error) {
      if (signal.aborted) return;
      if (action === "confirm" || action === "cancel") reset();
      message(notice, error.message, true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  options.addEventListener("change", syncChoice);
  all.addEventListener("click", () => {
    const count = selected().length;
    const clear = count === options.childElementCount || count >= 100;
    options.querySelectorAll("input").forEach((box, index) => { box.checked = !clear && index < 100; });
    syncChoice();
  });
  preview.addEventListener("submit", event => {
    event.preventDefault();
    void perform("preview", "正在准备预览…", { folder: $("batch-folder").value.trim() });
  });
  confirm.addEventListener("click", () => perform("confirm", "正在核对收藏夹和分页…"));
  more.addEventListener("click", () => perform("more", "正在读取下一页…"));
  $("batch-cancel").addEventListener("click", () => perform("cancel", "关闭预览…", {}, reset));
  submit.addEventListener("click", () => perform("submit", "正在投递所选作品…", { ids: selected() }, task => {
    reset();
    cursors.splice(1);
    message(notice, "批次 #搜" + task.id + " 已受理，共 " + task.notes.length + " 条。");
    changed();
  }));

  async function refresh() {
    if (!access) return;
    clearTimeout(timer);
    const current = ++sequence;
    const before = cursors.at(-1);
    older.disabled = newer.disabled = true;
    if (!signature) message(status, "正在读取批次…");
    try {
      const data = await api("/api/favorite-batches" + (before ? "?before=" + before : ""), { signal: access.signal });
      if (sequence !== current) return;
      next = data.next;
      older.hidden = !next;
      newer.hidden = cursors.length === 1;
      message(status, data.batches.length ? "" : "还没有批次，预览和勾选后可在这里查看进度。");
      const latest = JSON.stringify(data.batches);
      if (latest !== signature) {
        const focused = records.contains(document.activeElement) ? document.activeElement.dataset.batchKey : null;
        const opened = new Set([...records.querySelectorAll("details[open]")].map(node => node.dataset.batch));
        records.replaceChildren(...data.batches.map(task => {
          const entry = element("details");
          const id = String(task.id);
          entry.dataset.batch = id;
          entry.open = opened.has(id) || (!signature && task.status === "running");
          const summary = element("summary", "", task.title + " · " + discoveryProgress(task));
          summary.dataset.batchKey = id;
          summary.append(element("span", "task-meta", "#搜" + id + " · " + dateFormat.format(task.created_at)));
          entry.append(summary);
          renderItems(entry, task);
          return entry;
        }));
        if (focused) records.querySelector('[data-batch-key="' + focused + '"]')?.focus({ preventScroll: true });
        signature = latest;
      }
      if (data.batches.some(task => task.status === "running") && !document.hidden) timer = setTimeout(refresh, 2500);
    } catch (error) {
      if (sequence === current) message(status, error.message + " 请点击「刷新记录」重试。", true);
    } finally {
      if (sequence === current) older.disabled = newer.disabled = false;
    }
  }

  function setEnabled(available) {
    const enabled = available === true;
    if (enabled === Boolean(access)) return;
    section.hidden = $("batch-link").hidden = !enabled;
    if (!enabled) {
      observer.disconnect();
      clearTimeout(timer);
      ++sequence;
      access.abort();
      access = undefined;
      $("batch-recovery").close();
      reset();
      preview.reset();
      setBusy(false);
      cursors.splice(1);
      next = signature = undefined;
      records.replaceChildren();
      older.hidden = newer.hidden = true;
      message(status, "");
      return;
    }

    access = new AbortController();
    const { signal } = access;
    $("batch-refresh").addEventListener("click", refresh, { signal });
    older.addEventListener("click", () => { cursors.push(next); void refresh(); }, { signal });
    newer.addEventListener("click", () => { cursors.pop(); void refresh(); }, { signal });
    document.addEventListener("visibilitychange", () => { if (!document.hidden && signature) void refresh(); }, { signal });
    observer = new IntersectionObserver(([entry]) => {
      if (!signal.aborted && entry.isIntersecting) {
        observer.disconnect();
        void refresh();
      }
    });
    observer.observe(section);
    // Resolve a direct link after the task list above this hidden section has rendered.
    queueMicrotask(() => {
      if (signal.aborted || location.pathname !== "/" || location.hash !== "#batches") return;
      section.scrollIntoView();
      if (document.activeElement === document.body) section.focus({ preventScroll: true });
    });
  }

  return { renderItems, setEnabled };
}
