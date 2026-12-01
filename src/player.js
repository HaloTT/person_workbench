(() => {
  "use strict";

  function init() {
    const video = document.getElementById("video");
    const playToggle = document.getElementById("playToggle");
    const highlightsMode = document.getElementById("highlightsMode");
    const fullMode = document.getElementById("fullMode");
    const progress = document.getElementById("modeProgress");
    const progressBar = document.getElementById("modeProgressBar");
    const status = document.getElementById("status");
    const retry = document.getElementById("retry");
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
    if (!segments.length) return;

    let highlights = true;
    let selected = 0;
    let finished = false;
    let queuedTime = segments[0].start;
    let playRequested = false;
    let playAttempt = 0;
    let frame = 0;
    let notice = "";

    function clock(seconds) {
      const value = Math.max(0, Math.floor(seconds));
      return Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");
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
    }

    function seek(time) {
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
      video.pause();
      render();
    }

    function play() {
      notice = "";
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
        if (error.name !== "AbortError") notice = "播放未能开始，请再次点击播放。";
        render();
      });
      render();
    }

    function syncPosition() {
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
        pick(index);
        play();
      });
    }
    fullMode.addEventListener("click", () => {
      if (!highlights) return;
      highlights = false;
      finished = video.ended;
      notice = "";
      render();
    });
    highlightsMode.addEventListener("click", () => {
      if (highlights) return;
      highlights = true;
      notice = "";
      finished = false;
      const time = queuedTime ?? video.currentTime;
      const next = segments.findIndex((segment) => time < segment.end);
      if (next < 0) pick(0);
      else if (time < segments[next].start) pick(next);
      else selected = next;
      render();
    });

    function metadataReady() {
      if (queuedTime !== null) seek(queuedTime);
      render();
    }
    video.addEventListener("loadedmetadata", metadataReady);
    video.addEventListener("durationchange", render);
    video.addEventListener("seeked", syncPosition);
    video.addEventListener("timeupdate", syncPosition);
    video.addEventListener("play", () => {
      if (video.paused) return;
      if (finished && highlights) pick(0);
      finished = false;
      notice = "";
      playRequested = false;
      render();
      if (!frame) frame = requestAnimationFrame(updateFrame);
    });
    video.addEventListener("pause", () => {
      if (!video.paused) return;
      playRequested = false;
      cancelAnimationFrame(frame);
      frame = 0;
      render();
    });
    video.addEventListener("ended", () => {
      finished = true;
      playRequested = false;
      render();
    });
    function mediaError() {
      ++playAttempt;
      playRequested = false;
      notice = "原片读取失败。请检查视频链接或本地文件是否仍然可用，然后重试。";
      retry.hidden = false;
      render();
    }
    video.addEventListener("error", mediaError);
    retry.addEventListener("click", () => {
      queuedTime = highlights ? segments[selected].start : 0;
      finished = false;
      notice = "";
      retry.hidden = true;
      video.load();
      play();
    });
    if (video.error) mediaError();
    else metadataReady();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
