import { $, message } from "./navigation.js";
import { formatRemaining, trackProgressTime } from "./progress-time.js";
import { latestCompression, clearCompression } from "./compression-cache.js";
import { batchWatch } from "./compression-pipeline.js";
import { keepCompressionVisible } from "./compression-screen.js";

const rateSteps = [1, 2, 3, 4, 5, 6, 7, 8, 12, 15, 20, 24, 25, 30, 48, 50, 60];
const get = key => $("upload-" + key);
const minimumVideoRate = 40_000;
const bytesPerMegabyte = 1024 ** 2;
const codecOptions = [
  { value: "avc", label: "H.264（默认）" },
  { value: "hevc", label: "H.265 / HEVC", sample: "hvc1.1.6.L93.B0" },
  { value: "av1", label: "AV1", sample: "av01.0.08M.08" },
];

export function setupUploadPreparation({ upload, size, latestUploadRate, canUpload, rememberCompressed, loadCompressed }) {
  const status = $("upload-message");
  const panel = get("preparation");
  const optionsPanel = get("compression-options");
  const direct = get("direct");
  const showOptions = get("compression-open");
  const fpsSelect = get("frame-rate");
  const speedSelect = get("speed");
  const monoCheck = get("mono");
  const advanced = get("advanced");
  const resolutionSelect = get("resolution");
  const codecSelect = get("codec");
  const qualitySelect = get("quality");
  const audioRateSelect = get("audio-bitrate");
  const sizeField = get("size-field");
  const targetSize = get("target-size");
  const estimate = get("compression-estimate");
  const point = get("preview-point");
  const previewButton = get("preview-create");
  const compressButton = get("compress-submit");
  const compressOnly = get("compress-only");
  const resultPanel = get("compressed-result");
  const download = get("compressed-download");
  const uploadResult = get("compressed-submit");
  const cancel = get("compression-cancel");
  const progress = get("compression-progress");
  const compressionTime = get("compression-time");
  const screen = get("compression-screen");
  const saved = get("compression-saved");
  const resume = get("compression-resume");
  const previewPanel = get("preview");
  const originalVideo = get("preview-original");
  const previewVideo = get("preview-compressed");
  const urls = [];
  let selected, metadata, worker, prepared, latest, busy, transfer, sequence = 0, incoming;
  const notify = (content, error) => message(status, content, error);
  let canceled, restored, waitForReturn;

  async function refreshResume() {
    restored = await latestCompression().catch(() => undefined);
    message(resume, restored && !busy && !selected
      ? `${restored.name} 已保存 ${restored.done}/${restored.count} 段。` +
        (restored.batches ? `已合成 ${restored.batches} 批。` : "") + "请重新选择原片，点「上传前压缩」继续。" : "");
  }
  void refreshResume();

  function clearPreview() {
    previewPanel.hidden = true;
    for (const video of [originalVideo, previewVideo]) {
      video.removeAttribute("src");
      video.load();
    }
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }

  function showResult(output) {
    if (latest) URL.revokeObjectURL(download.href);
    latest = output;
    download.href = URL.createObjectURL(output.file);
    download.download = output.file.name;
    get("compressed-details").textContent = output.file.name + " · " + size(output.file.size);
    resultPanel.hidden = false;
    sync();
  }

  function resolution() {
    return metadata.sizes[Number(resolutionSelect.value)];
  }

  function syncCodecOptions() {
    const { codecs } = resolution();
    const previous = codecSelect.value;
    codecSelect.replaceChildren(...codecOptions.filter(({ value }) => value === "avc" || codecs.includes(value))
      .map(({ value, label }) => {
        const supported = codecs.includes(value);
        const option = new Option(supported ? label : label + " · 不可用", value);
        option.disabled = !supported;
        return option;
      }));
    codecSelect.value = codecs.includes(previous) ? previous : "avc";
  }

  function settings() {
    const fps = Number(fpsSelect.value);
    const speed = Number(speedSelect.value);
    const mono = monoCheck.checked;
    const quality = qualitySelect.value;
    const codec = codecSelect.value;
    const requestedAudioRate = Number(audioRateSelect.value);
    const { width, height, limit, codecs } = resolution();
    const audioConfig = mono || (metadata.channels && (requestedAudioRate || speed !== 1))
      ? { mono, bitrate: requestedAudioRate || (mono ? 64_000 : metadata.audioEncodeRate) } : undefined;
    const audioRate = audioConfig?.bitrate ?? metadata.audioRate;
    const duration = metadata.duration / speed;
    let videoConfig, issue;
    if (fps || speed !== 1 || limit || codec !== "avc" || quality !== "auto") {
      const outputFps = fps || metadata.frameRate || 30;
      const auto = Math.min(metadata.videoRate * 0.8, width * height * outputFps * 0.08);
      let rate = auto;
      if (quality === "high") rate = Math.min(metadata.videoRate, auto * 1.5);
      if (quality === "small") rate = auto * 0.6;
      if (quality === "target") {
        const target = targetSize.valueAsNumber;
        const needed = (minimumVideoRate + audioRate) * duration / (8 * bytesPerMegabyte * 0.98);
        rate = Math.min(metadata.videoRate, target * bytesPerMegabyte * 8 * 0.98 / duration - audioRate);
        if (!Number.isFinite(target) || !targetSize.validity.valid) issue = "请输入 0.1 到 4096 MB 的目标大小。";
        else if (target < needed) issue = "按当前时长和音频设置，目标大小至少约 "
          + (Math.ceil(needed * 10) / 10) + " MB。";
      }
      videoConfig = { codec, width, height, bitrate: Math.max(minimumVideoRate, Math.round(rate / 1000) * 1000) };
      if (!codecs.includes(codec)) issue = "当前分辨率和视频编码不可用，请调整设置。";
    }
    if (audioConfig && !(mono ? metadata.monoOK : metadata.audioOK)) issue = "当前音频设置不可用，请调整设置。";
    return {
      options: { fps, speed, videoConfig, audioConfig },
      duration, issue,
      enabled: Boolean(videoConfig || audioConfig) && !issue,
      bytes: ((videoConfig?.bitrate ?? metadata.videoRate) + audioRate) * duration / 8,
    };
  }

  const durationText = seconds => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(seconds) + " 秒";

  function updateEstimate() {
    if (!metadata) return;
    const current = settings();
    if (current.issue) {
      estimate.textContent = current.issue;
    } else if (!current.enabled) {
      estimate.textContent = "调整压缩设置后查看估算。";
    } else {
      estimate.textContent = "成片约 " + durationText(current.duration) + "，按码率估算约 " + size(current.bytes)
        + "，原文件 " + size(selected.size) + "。";
    }
    sync();
  }

  function sync() {
    const readyToUpload = canUpload() && !busy && !transfer;
    direct.disabled = !selected || !readyToUpload;
    showOptions.disabled = !selected || Boolean(transfer || busy);
    const editing = Boolean(metadata && !busy && !transfer);
    const videoOK = editing && resolution().codecs.includes(codecSelect.value);
    const audioOK = editing && (monoCheck.checked ? metadata.monoOK : metadata.audioOK);
    fpsSelect.disabled = !videoOK;
    speedSelect.disabled = !videoOK || (metadata.channels > 0 && !audioOK);
    monoCheck.disabled = !editing || !metadata?.monoOK;
    resolutionSelect.disabled = !editing || resolutionSelect.options.length === 1;
    codecSelect.disabled = !editing || codecSelect.options.length === 1;
    qualitySelect.disabled = !videoOK;
    audioRateSelect.disabled = !audioOK;
    sizeField.hidden = qualitySelect.value !== "target";
    targetSize.disabled = !videoOK || sizeField.hidden;
    point.disabled = !editing;
    const enabled = editing && settings().enabled;
    previewButton.disabled = !enabled;
    compressOnly.disabled = !enabled || Boolean(prepared);
    compressButton.disabled = !readyToUpload || (!enabled && !prepared);
    compressButton.textContent = prepared ? "上传已压缩的视频" : "压缩后上传";
    uploadResult.disabled = !latest || !readyToUpload;
    cancel.hidden = busy !== "convert";
  }

  function stopWorker(error = new Error("本机压缩中断，请重新点击压缩。")) {
    worker?.terminate();
    worker = undefined;
    incoming?.reject(error);
    incoming = undefined;
  }

  function request(operation, payload = {}, onProgress, onSaved) {
    if (!worker) {
      worker = new Worker("/upload-compression-worker.js", { type: "module" });
      worker.onmessage = ({ data }) => {
        if (!incoming || data.id !== incoming.id) return;
        if (data.saved !== undefined) {
          incoming.onSaved(data.saved, data.count, data.offset);
          return;
        }
        if (data.progress !== undefined) {
          progress.value = data.progress;
          incoming.onProgress?.(data.progress, data.merge);
          return;
        }
        const pending = incoming;
        incoming = undefined;
        if (data.error) pending.reject(Object.assign(new Error(data.error), { name: data.name || "Error" }));
        else pending.resolve(data.result);
      };
      worker.onerror = worker.onmessageerror = event => {
        if (event.currentTarget === worker) stopWorker();
      };
    }
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      incoming = { id, resolve, reject, onProgress, onSaved };
      worker.postMessage({ operation, id, ...payload });
    });
  }

  async function select(file) {
    if (busy || transfer) {
      notify("请先完成或取消当前的视频处理。", true);
      return;
    }
    prepared = undefined;
    resume.hidden = true;
    saved.hidden = true;
    clearPreview();
    selected = file;
    metadata = undefined;
    panel.hidden = false;
    optionsPanel.hidden = true;
    showOptions.setAttribute("aria-expanded", "false");
    get("source-details").textContent = file.name + " · " + size(file.size);
    notify("");
    sync();
  }

  function probe() {
    const playableCodecs = codecOptions.filter(({ sample }) =>
      !sample || previewVideo.canPlayType('video/mp4; codecs="' + sample + '"')).map(({ value }) => value);
    return request("probe", { file: selected, playableCodecs });
  }

  function preferences() {
    return { fps: fpsSelect.value, speed: speedSelect.value, mono: monoCheck.checked,
      limit: resolution().limit, codec: codecSelect.value, quality: qualitySelect.value,
      audio: audioRateSelect.value, target: targetSize.value };
  }

  function restorePreferences() {
    if (restored?.name !== selected.name || restored.size !== selected.size || !restored.preferences) return;
    const prefs = restored.preferences;
    const index = metadata.sizes.findIndex(size => size.limit === prefs.limit && size.codecs.includes(prefs.codec));
    if (index < 0) return;
    resolutionSelect.value = String(index);
    syncCodecOptions();
    for (const [select, value] of [[fpsSelect, prefs.fps], [speedSelect, prefs.speed], [codecSelect, prefs.codec],
      [qualitySelect, prefs.quality], [audioRateSelect, prefs.audio]]) {
      if ([...select.options].some(option => option.value === value)) select.value = value;
    }
    monoCheck.checked = prefs.mono;
    targetSize.value = prefs.target;
    notify("已恢复上次的设置。点击压缩后会核对原片，匹配时自动续压。");
  }

  showOptions.addEventListener("click", async () => {
    optionsPanel.hidden = false;
    showOptions.setAttribute("aria-expanded", "true");
    if (metadata || !selected) return;
    if (!isSecureContext || typeof Worker === "undefined") {
      notify("本机压缩需要在 HTTPS 工作台或本机地址打开。此处可直接上传。", true);
      sync();
      return;
    }
    busy = "probe";
    notify("正在加载压缩模块并读取视频参数…");
    sync();
    try {
      metadata = await probe();
      const roundedFps = Math.round(metadata.frameRate * 100) / 100;
      fpsSelect.replaceChildren(new Option("保留原帧率", "0"),
        ...rateSteps.filter(fps => fps < roundedFps).map(fps => new Option(fps + " fps", fps)));
      speedSelect.value = "1";
      monoCheck.checked = false;
      advanced.open = false;
      resolutionSelect.replaceChildren(...metadata.sizes.map(({ width, height, limit, codecs }, index) => {
        const option = new Option(limit ? limit + "p（" + width + "×" + height + "）" : "保留原分辨率", index);
        option.disabled = Boolean(index && !codecs.length);
        return option;
      }));
      resolutionSelect.value = "0";
      codecSelect.value = "avc";
      syncCodecOptions();
      qualitySelect.value = "auto";
      audioRateSelect.value = "0";
      targetSize.value = "";
      point.max = Math.max(0, Math.floor(metadata.duration - 1));
      point.value = 0;
      get("source-details").textContent += " · " + metadata.width + "×" + metadata.height
        + " · " + roundedFps + " fps · " + Math.round(metadata.duration) + " 秒";
      notify(!metadata.sizes.some(({ codecs }) => codecs.length) && !metadata.monoOK && !metadata.audioOK
        ? "这个浏览器可直接上传该视频。" : "");
      restorePreferences();
      updateEstimate();
    } catch (error) { notify(error.message, true); }
    finally { busy = undefined; sync(); }
  });

  for (const control of [fpsSelect, speedSelect, monoCheck, resolutionSelect, codecSelect, qualitySelect, audioRateSelect, targetSize]) {
    control.addEventListener(control === targetSize ? "input" : "change", () => {
      if (control === resolutionSelect) syncCodecOptions();
      prepared = undefined;
      saved.hidden = true;
      clearPreview();
      updateEstimate();
    });
  }

  async function send(output) {
    if (!canUpload() || busy || transfer) return;
    const file = output?.file ?? selected;
    if (!file) return;
    transfer = true;
    sync();
    try {
      const uploaded = await upload(file, output && { compressed: true, temporary: output.temporary });
      if (uploaded && (!output || output === prepared)) {
        prepared = undefined;
        clearPreview();
        selected = undefined;
        metadata = undefined;
        panel.hidden = true;
      }
    } finally { transfer = false; sync(); }
  }

  direct.addEventListener("click", () => void send());
  uploadResult.addEventListener("click", () => void send(latest));
  cancel.addEventListener("click", () => {
    canceled = true;
    if (waitForReturn) waitForReturn();
    else if (!incoming?.onProgress) stopWorker();
    else {
      const pending = incoming;
      worker.postMessage({ operation: "cancel" });
      setTimeout(() => { if (incoming === pending) stopWorker(); }, 1500);
    }
  });
  async function compress({ preview = false, autoUpload = false } = {}) {
    if (busy || transfer || !metadata) return;
    if (!preview && prepared) {
      if (autoUpload) await send(prepared);
      return;
    }
    const current = settings();
    if (!current.enabled) return;
    const start = Math.min(Number(point.max), Math.max(0, Number(point.value) || 0));
    busy = "convert";
    canceled = false;
    saved.hidden = true;
    progress.value = 0;
    progress.hidden = false;
    compressionTime.hidden = false;
    compressionTime.textContent = "正在估算剩余时间…";
    notify(preview ? "正在生成试压样片…" : current.duration > 30 ? "正在核对原片和已保存的进度…" : "正在本机压缩…");
    let returned = false, lastProgress, merging = false, retriedMerge = false, pipeline = false;
    const watch = batchWatch();
    let repairs, lastBatchMessage;
    const describe = item => `第 ${item.batch + 1} 批` + (item.stage === "audio" ? "音频"
      : item.piece === undefined ? "保存" : `第 ${item.piece + 1} 段`);
    function showBatch(stalled) {
      const pending = stalled.length ? ` · ${stalled.map(describe).join("、")}暂无进度，其他批次完成后单独重试。` : "";
      message(saved, lastBatchMessage + pending);
    }
    const timeoutText = "视频处理长时间没有进度，已暂停。请检查设备剩余空间后重试。";
    const mergeTimeout = new Error(timeoutText);
    // A suspended or overloaded codec can go silent without an error.
    const watchdog = setInterval(() => {
      if (document.hidden || busy !== "convert" || canceled || waitForReturn || !incoming) return;
      const now = performance.now();
      const elapsed = now - lastProgress;
      const { stalled, restart } = watch.inspect(now);
      if (stalled.length) {
        if (restart) {
          repairs = stalled;
          mergeTimeout.message = stalled.map(describe).join("、") + "长时间无进度，已暂停。请保留缓存并检查设备剩余空间。";
          stopWorker(mergeTimeout);
          return;
        }
        showBatch(stalled);
      }
      if ((pipeline || merging) && elapsed >= 60_000) stopWorker(mergeTimeout);
      else if (!pipeline && !merging && returned && elapsed >= 20_000) stopWorker();
    }, 2000);
    const release = keepCompressionVisible(text => message(screen, text), () => {
      if (busy !== "convert" || preview || canceled) return;
      if (waitForReturn) return waitForReturn();
      returned = true;
      lastProgress = performance.now();
      watch.resume(lastProgress);
    });
    sync();
    const track = offset => trackProgressTime(1 - offset, ({ remaining, stalled, complete }) => {
      if (remaining) {
        const rate = autoUpload && current.bytes < selected.size && latestUploadRate();
        compressionTime.textContent = (merging ? "合成" : "压缩") + `预计还需 ${formatRemaining(remaining)}` + (rate
          ? ` · 压缩和上传合计约 ${formatRemaining(remaining + current.bytes / rate)}`
          : autoUpload ? " · 开始上传后估算上传时间" : "");
      } else {
        compressionTime.textContent = stalled && (merging || pipeline) ? (retriedMerge
          ? "重试暂未收到进度，超时后将保留片段并暂停。" : "暂未收到进度，超时后会改用单路重试。") :
          complete ? "正在生成压缩文件…" :
          stalled ? "正在等待压缩进度…" : "正在估算剩余时间…";
      }
    });
    let nextUpload, tracker;
    try {
      const options = { ...current.options, start, preview, preferences: preferences() };
      let result;
      for (;;) {
        try {
          lastProgress = performance.now();
          watch.observe([], lastProgress);
          if (!worker) await probe();
          let offset = 0;
          tracker?.stop();
          tracker = track(offset);
          result = await request("convert", { options }, (value, merge) => {
            lastProgress = performance.now();
            watch.observe(merge?.details ?? [], lastProgress);
            if (merge?.writing) {
              message(saved, `${merge.total} 批已合成 · 正在封装 MP4 ${Math.floor(merge.fraction * 100)}%`);
            } else if (merge?.finalizing) {
              message(saved, "正在写入 MP4 文件…");
            } else if (merge?.total) {
              pipeline = true;
              const { saved: done, count, batches, total, lanes, batchPercent, details } = merge;
              const mode = done < count ? (lanes === 2 ? "双路压缩 · " : "单路压缩 · ") : "";
              const steps = details.map(item => item.stage === "encoding" ? `第 ${item.batch + 1} 批压缩`
                : describe(item) + (item.stage === "audio" ? ` ${Math.floor(item.value * 200)}%` : ""));
              lastBatchMessage = `${mode}已保存 ${done}/${count} 段 · 已合成 ${batches}/${total} 批`
                + (steps.length ? ` · ${options.repairs ? "单路恢复" : "正在处理"}${steps.join("、")}（合成进度 ${batchPercent}%）` : "");
              showBatch(watch.inspect(lastProgress).stalled);
            }
            tracker.update(value - offset);
          }, (done, count, initial) => {
            lastProgress = performance.now();
            merging = count > 0 && done === count;
            if (initial || merging) {
              offset = initial ?? progress.value;
              progress.value = offset;
              tracker.stop();
              tracker = track(offset);
              compressionTime.textContent = "正在估算剩余时间…";
            }
            notify(merging ? "所有片段已保存。" : initial ? "正在从上次保存的位置继续压缩…" : "正在本机压缩…");
            message(saved, !count ? "本次压缩需保持页面打开，中断后需重新开始。"
              : merging ? "正在准备合成视频…"
              : !done ? "正在压缩第 1 段，完成后自动保存进度。"
              : `本机已保存 ${done}/${count} 段。中断后可重新选择原片续压。`);
          });
          break;
        } catch (error) {
          if (canceled || preview) throw error;
          if ((merging || pipeline) && retriedMerge) throw error;
          const codecFailure = pipeline && ["EncodingError", "OperationError", "NotSupportedError"].includes(error.name);
          if (error.name === "QuotaExceededError" || (!codecFailure && error !== mergeTimeout && !document.hidden && !returned)) throw error;
          if (merging || codecFailure || error === mergeTimeout) {
            retriedMerge = true;
            options.serial = true;
            options.repairs = repairs;
            mergeTimeout.message = timeoutText;
          }
          returned = false;
          stopWorker();
          if (document.hidden) {
            await new Promise(resolve => { waitForReturn = resolve; });
            waitForReturn = undefined;
            if (canceled) throw error;
          }
          if (!merging) progress.value = 0;
          saved.hidden = true;
          notify(merging ? "正在核对原片，准备使用已保存的片段重新合成…" : "压缩中断，正在尝试恢复…");
        }
      }
      if (preview) {
        clearPreview();
        const originalUrl = URL.createObjectURL(selected);
        const previewUrl = URL.createObjectURL(result.file);
        urls.push(originalUrl, previewUrl);
        originalVideo.src = originalUrl + "#t=" + start + "," + (start + result.sourceDuration);
        previewVideo.src = previewUrl;
        previewPanel.hidden = false;
        const fromSample = result.file.size / result.duration * current.duration;
        estimate.textContent = "成片约 " + durationText(current.duration) + "，按样片折算约 " + size(fromSample)
          + "。整片大小会随内容变化，原文件 " + size(selected.size) + "。";
        notify("");
      } else {
        busy = "saving";
        sync();
        notify("正在保存压缩成片…");
        prepared = result;
        showResult(result);
        estimate.textContent = "成片约 " + durationText(result.duration) + "，处理后 " + size(result.file.size)
          + "，原文件 " + size(selected.size) + "。";
        try {
          await rememberCompressed(result);
          if (result.cacheKey) await clearCompression(result.cacheKey, result.keepPieces).catch(() => {});
          saved.hidden = true;
          if (autoUpload && result.file.size < selected.size) nextUpload = result;
          else if (autoUpload) notify("压缩成片没有变小。可以下载或上传成片，也可以直接上传原文件。");
          else notify("压缩完成，可以下载压缩视频。");
        } catch {
          notify("压缩完成，浏览器暂时无法保存成片。请在刷新前下载压缩视频。", true);
        }
      }
    } catch (error) {
      saved.hidden = true;
      notify(canceled ? "本机压缩已取消。" : error.name === "QuotaExceededError"
        ? "暂存空间不足，请释放设备空间后重试。" : error.message, !canceled);
    }
    finally {
      clearInterval(watchdog);
      release();
      screen.hidden = true;
      tracker?.stop();
      compressionTime.hidden = true;
      busy = undefined;
      progress.hidden = true;
      sync();
      if (!preview) void refreshResume().then(() => {
        if (!busy && !prepared && restored && selected?.name === restored.name && selected.size === restored.size) {
          message(saved, `已保留 ${restored.done}/${restored.count} 段` +
            (restored.batches ? `和 ${restored.batches} 个已合成批次` : "") + "。用原设置再次点击压缩即可续压。");
        }
      });
    }
    if (nextUpload) await send(nextUpload);
  }
  previewButton.addEventListener("click", () => void compress({ preview: true }));
  compressOnly.addEventListener("click", () => void compress());
  compressButton.addEventListener("click", () => void compress({ autoUpload: true }));
  void loadCompressed().then(output => { if (output && !latest) showResult(output); });
  return { select, sync, isBusy: () => Boolean(busy || transfer) };
}
