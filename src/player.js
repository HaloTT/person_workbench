(() => {
  "use strict";

  function init() {
    const video = document.getElementById("video");
    const player = document.getElementById("player");
    const options = document.getElementById("playerOptions");
    const optionToggle = document.getElementById("playerOptionsToggle");
    const controls = document.getElementById("interactiveControls");
    const playToggle = document.getElementById("playToggle");
    const highlightsMode = document.getElementById("highlightsMode");
    const fullMode = document.getElementById("fullMode");
    const progress = document.getElementById("modeProgress");
    const progressBar = document.getElementById("modeProgressBar");
    const status = document.getElementById("status");
    const retry = document.getElementById("retry");
    const transcript = document.getElementById("transcript");
    const follow = document.getElementById("followTranscript");
    const lines = Array.from(transcript?.querySelectorAll(".transcript-line") ?? [], (element) => ({
      element, start: Number(element.dataset.start), end: Number(element.dataset.end)
    }));
    let total = 0;
    const segments = Array.from(document.querySelectorAll("button.segment"), (button) => {
      const start = Number(button.dataset.start);
      const end = Number(button.dataset.end);
      const segment = { button, start, end, offset: total, title: button.dataset.title };
      total += end - start;
      return segment;
    });
    if (!video) return;
    if (!video.getAttribute("src")?.trim()) {
      status.textContent = "阅读模式 · 尚未提供可播放的视频。";
      video.controls = false;
      if (!video.getAttribute("poster")) video.closest(".screen").hidden = true;
      for (const control of [playToggle, highlightsMode, fullMode, retry]) control.disabled = true;
      for (const { button } of segments) {
        button.disabled = true;
        button.removeAttribute("aria-current");
      }
      progress.textContent = "";
      return;
    }
    const defaultPlaybackRate = video.getAttribute("data-default-playback-rate");
    if (defaultPlaybackRate) {
      video.defaultPlaybackRate = Number(defaultPlaybackRate);
      video.playbackRate = video.defaultPlaybackRate;
    }
    if (!segments.length) return;

    let highlights = true;
    let selected = 0;
    let finished = false;
    let queuedTime = segments[0].start;
    let playRequested = false;
    let playAttempt = 0;
    let frame = 0;
    let notice = "";
    let lastPosition = segments[0].start;
    let watchdog = 0;
    let recovery = "";
    let activeLine;
    let followedLine;
    const header = document.querySelector("header");
    const hasOriginal = Boolean(header.querySelector("a[data-original]"));

    function clock(seconds) {
      const value = Math.max(0, Math.floor(seconds));
      return Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");
    }

    function scrollToActiveLine() {
      if (!activeLine || !transcript.open || followedLine === activeLine) return;
      const row = activeLine.element.getBoundingClientRect();
      const box = player.getBoundingClientRect();
      const belowPlayer = box.right > row.left && box.left < row.right;
      const top = belowPlayer ? box.height + (parseFloat(getComputedStyle(player).top) || 0)
        : header.getBoundingClientRect().bottom;
      window.scrollBy(0, row.top - top - 12);
      followedLine = activeLine;
    }

    function syncTranscript(time) {
      // Overlapping source rows are allowed. Prefer the most recent one still in range.
      const current = lines.findLast(({ start, end }) => start <= time && time < end);
      if (current !== activeLine) {
        activeLine?.element.removeAttribute("aria-current");
        current?.element.setAttribute("aria-current", "true");
        activeLine = current;
        followedLine = undefined;
      }
      if (follow.checked && !video.paused) scrollToActiveLine();
    }

    function compactOptions() {
      if (controls.contains(document.activeElement)) optionToggle.focus({ preventScroll: true });
      options.open = false;
    }

    function render() {
      const segment = segments[selected];
      const time = queuedTime ?? video.currentTime;
      const length = highlights ? total : video.duration;
      const elapsed = highlights
        ? segment.offset + Math.min(segment.end - segment.start, Math.max(0, time - segment.start))
        : time;
      const playing = playRequested || !video.paused;
      playToggle.textContent = playing ? "暂停" : (finished ? "重新播放" : "播放") + (highlights ? "精华" : "原片");
      highlightsMode.setAttribute("aria-pressed", String(highlights));
      fullMode.setAttribute("aria-pressed", String(!highlights));
      for (const [index, item] of segments.entries()) {
        const active = highlights && index === selected;
        item.button.classList.toggle("is-active", active);
        item.button.setAttribute("aria-current", String(active));
      }
      const message = notice || (highlights
        ? (finished ? "精华播放完毕" : "精华 " + (selected + 1) + " / " + segments.length + " · " + segment.title)
        : (finished ? "原片播放完毕" : "正在浏览原片"));
      if (status.textContent !== message) status.textContent = message;
      if (Number.isFinite(length) && length > 0) {
        progressBar.max = length;
        progressBar.value = Math.min(length, elapsed);
        progress.textContent = clock(elapsed) + " / " + clock(Math.round(length));
      } else {
        progressBar.removeAttribute("value");
        progress.textContent = clock(elapsed) + " / --:--";
      }
      if (lines.length) syncTranscript(time);
    }

    function seek(time) {
      lastPosition = time;
      queuedTime = time;
      if (video.readyState < HTMLMediaElement.HAVE_METADATA) return;
      video.currentTime = time;
      queuedTime = null;
    }

    function pick(index) {
      selected = index;
      finished = false;
      seek(segments[index].start);
    }

    function pause() {
      ++playAttempt;
      playRequested = false;
      stopWatch();
      video.pause();
      render();
    }

    function play() {
      if (!recovery) notice = "";
      if (finished) {
        if (highlights) pick(0);
        else seek(0);
        finished = false;
      }
      const attempt = ++playAttempt;
      playRequested = true;
      // Keep play() in the click handler even if metadata is still loading.
      video.play().catch((error) => {
        if (attempt !== playAttempt || video.error) return;
        playRequested = false;
        if (error.name !== "AbortError") {
          notice = "播放未能开始，请再次点击播放。";
          options.open = true;
        }
        render();
      });
      watchForProgress();
      render();
    }

    function stopWatch() {
      clearTimeout(watchdog);
      watchdog = 0;
    }

    function showRecovery(message) {
      stopWatch();
      recovery = "failed";
      notice = message + (hasOriginal
        ? " 可重新加载、点页首查看原作，或在微信发“查结果”重新领取笔记。"
        : " 可重新加载。若视频仍不能打开，可在微信发“查结果”重新领取笔记。");
      retry.hidden = false;
      options.open = true;
      render();
    }

    function watchForProgress() {
      if (watchdog || recovery === "failed" || finished || video.ended || video.error ||
          (video.paused && !playRequested && !video.seeking)) return;
      const position = video.currentTime;
      watchdog = setTimeout(() => {
        watchdog = 0;
        if (finished || video.ended || (video.paused && !playRequested && !video.seeking)) return;
        if (!video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            Math.abs(video.currentTime - position) > 0.04) watchForProgress();
        else showRecovery("视频暂时没有继续播放，可能正在等待视频数据。");
      }, 7000);
    }

    function reloadAt(time) {
      stopWatch();
      ++playAttempt;
      queuedTime = lastPosition = time;
      finished = false;
      recovery = "reloading";
      notice = "正在重新加载视频…";
      retry.hidden = true;
      video.load();
      play();
    }

    function syncPosition(event) {
      if (queuedTime === null && !video.error && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        const advanced = video.currentTime > lastPosition;
        lastPosition = video.currentTime;
        if (advanced && !video.paused) {
          if (recovery && event?.type === "timeupdate") {
            recovery = "";
            notice = "";
            retry.hidden = true;
            compactOptions();
          }
          watchForProgress();
        }
      }
      if (highlights && !video.seeking && queuedTime === null && !video.error) {
        const time = video.currentTime;
        const index = segments.findIndex((segment) => time < segment.end);
        if (index < 0) {
          const last = segments.length - 1;
          if (!finished || time > segments[last].end + 0.02) {
            selected = last;
            finished = true;
            pause();
            if (time !== segments[last].end) seek(segments[last].end);
          }
        } else {
          selected = index;
          finished = false;
          if (time < segments[index].start) seek(segments[index].start);
        }
      } else if (!highlights && !video.ended && !video.seeking) {
        finished = false;
      }
      render();
    }

    function updateFrame() {
      frame = 0;
      if (video.paused || video.ended) return;
      if (highlights && !video.seeking && video.currentTime >= segments[selected].end) syncPosition();
      if (!video.paused) frame = requestAnimationFrame(updateFrame);
    }

    playToggle.addEventListener("click", () => {
      if (playRequested || !video.paused) pause();
      else play();
    });
    for (const [index, segment] of segments.entries()) {
      segment.button.addEventListener("click", () => {
        highlights = true;
        selected = index;
        if (video.error || recovery === "failed") reloadAt(segment.start);
        else {
          pick(index);
          play();
        }
      });
    }
    const personalPoints = document.getElementById("personalPoints");
    for (const action of personalPoints?.querySelectorAll("[data-personal-start]") ?? []) {
      action.hidden = false;
      action.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const time = Number(action.dataset.personalStart);
        highlights = false;
        finished = false;
        if (video.error || recovery === "failed") reloadAt(time);
        else {
          seek(time);
          play();
        }
      });
    }
    fullMode.addEventListener("click", () => {
      if (!highlights) return;
      highlights = false;
      finished = video.ended;
      if (!recovery) notice = "";
      render();
    });
    highlightsMode.addEventListener("click", () => {
      if (highlights) return;
      highlights = true;
      if (!recovery) notice = "";
      finished = false;
      const time = queuedTime ?? video.currentTime;
      const next = segments.findIndex((segment) => time < segment.end);
      if (next < 0) pick(0);
      else if (time < segments[next].start) pick(next);
      else selected = next;
      render();
    });
    if (lines.length) {
      document.getElementById("followControl").hidden = false;
      follow.addEventListener("change", () => {
        if (!follow.checked) return;
        transcript.open = true;
        followedLine = undefined;
        scrollToActiveLine();
      });
    }

    function metadataReady() {
      if (queuedTime !== null) seek(queuedTime);
      render();
    }
    video.addEventListener("loadedmetadata", metadataReady);
    video.addEventListener("durationchange", render);
    video.addEventListener("seeked", syncPosition);
    video.addEventListener("timeupdate", syncPosition);
    video.addEventListener("seeking", () => {
      if (queuedTime === null && !video.error) lastPosition = video.currentTime;
      watchForProgress();
    });
    video.addEventListener("waiting", watchForProgress);
    video.addEventListener("stalled", watchForProgress);
    video.addEventListener("play", () => {
      if (video.paused) return;
      if (finished && highlights) pick(0);
      finished = false;
      if (!recovery) {
        notice = "";
        compactOptions();
      }
      if (lines.length && follow.checked) {
        transcript.open = true;
        followedLine = undefined;
      }
      playRequested = false;
      watchForProgress();
      render();
      if (!frame) frame = requestAnimationFrame(updateFrame);
    });
    video.addEventListener("pause", () => {
      if (!video.paused) return;
      playRequested = false;
      stopWatch();
      cancelAnimationFrame(frame);
      frame = 0;
      render();
    });
    video.addEventListener("ended", () => {
      finished = true;
      playRequested = false;
      stopWatch();
      render();
    });
    function mediaError() {
      if (video.getAttribute("data-upload-playback") === "") {
        stopWatch();
        cancelAnimationFrame(frame);
        player.hidden = true;
        document.documentElement.classList.add("reading-only");
        document.getElementById("interactiveSegments").hidden = true;
        document.getElementById("nativeSegments").hidden = false;
        for (const link of document.querySelectorAll("a[data-personal-start]")) {
          const time = document.createElement("span");
          time.className = "time";
          time.textContent = link.textContent.replace(/^▶ /, "");
          link.replaceWith(time);
        }
        return;
      }
      ++playAttempt;
      playRequested = false;
      showRecovery("原片读取失败，播放地址可能已失效。");
    }
    video.addEventListener("error", mediaError);
    retry.addEventListener("click", () => reloadAt(queuedTime ?? lastPosition));
    if (!video.error) metadataReady();
    // Some attachment previews render HTML while blocking inline scripts.
    // Only replace the working native controls after our handlers are installed.
    options.hidden = false;
    controls.hidden = false;
    document.getElementById("interactiveSegments").hidden = false;
    document.getElementById("nativeHint").hidden = true;
    document.getElementById("nativeSegments").hidden = true;
    if (video.error) mediaError();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
