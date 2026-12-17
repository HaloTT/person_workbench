(() => {
  "use strict";

  function bindReferences(transcript, rows, clips, cue) {
    let marked = [];
    function locate(hash, autoplay = false) {
      for (const element of marked) element.removeAttribute("data-referenced");
      marked = [];
      const match = /^#t=(\d+(?:\.\d+)?)(?:,(\d+(?:\.\d+)?))?$/.exec(hash);
      if (!match) return;
      const start = Number(match[1]), end = match[2] === undefined ? null : Number(match[2]);
      if (!Number.isFinite(start) || start >= 864000 || (end !== null && (!Number.isFinite(end) || end <= start))) return;
      // Wiki links can point into a row or into a gap outside every highlight. Use
      // the same overlap rule as playback, preferring an exact range when supplied.
      const covers = (from, to) => end === null ? from <= start && start < to : from === start && to === end;
      const exact = rows.findLast(row => covers(row.start, row.end));
      const matches = exact ? [exact] : end === null ? [] : rows.filter(row => row.start < end && row.end > start);
      if (matches.length) {
        transcript.open = true;
        marked = matches.map(row => row.element);
      } else {
        const clip = clips.find(item => covers(item.start, item.end));
        if (clip) marked = [clip.button];
        else {
          const native = Array.from(document.querySelectorAll(".native-segment[data-start]"))
            .find(item => covers(Number(item.dataset.start), Number(item.dataset.end)));
          if (native) marked = [native];
        }
      }
      cue?.(start, autoplay);
      if (!marked.length) return;
      for (const element of marked) element.setAttribute("data-referenced", "");
      const first = marked[0];
      if (first.tagName !== "BUTTON") first.tabIndex = -1;
      first.focus({ preventScroll: true });
      first.scrollIntoView({ block: "center" });
    }
    window.addEventListener("hashchange", () => locate(window.location.hash));
    locate(window.location.hash);
    return locate;
  }

  function bindPlayerLayout(player, header, video, options, retry) {
    const frame = document.getElementById("playerFrame");
    if (!frame) return;
    const spread = player.parentElement;
    const desktop = window.matchMedia("(min-width: 47.01rem)");
    let drag;
    let offsetY = 0;
    let size = .5;

    function fit() {
      if (!desktop.matches || !player.offsetWidth) return;
      const top = header.offsetHeight + parseFloat(getComputedStyle(spread).marginTop);
      spread.style.setProperty("--player-top", top + "px");
      const room = window.innerHeight - top - player.offsetHeight - 8;
      offsetY = Math.max(0, Math.min(room, offsetY));
      player.style.setProperty("--move-y", offsetY + "px");
    }

    function resize(value, resetSize = false) {
      const next = Math.min(1, Math.max(0, value));
      // Portrait footage can already fill the space above the expanded controls.
      if (!resetSize && next > size && options.open && retry.hidden &&
          player.offsetHeight >= parseFloat(getComputedStyle(player).maxHeight) - 1) {
        options.open = false;
      }
      size = next;
      spread.style.setProperty("--size", size);
    }

    function dock(right) {
      drag = undefined;
      player.style.removeProperty("--move-x");
      spread.classList.toggle("player-right", right);
    }

    function reset() {
      spread.style.removeProperty("--player-top");
      offsetY = 0;
      dock(false);
      resize(.5, true);
      fit();
    }

    for (const surface of [video.parentElement, player]) surface.append(frame.content.cloneNode(true));

    player.addEventListener("pointerdown", event => {
      const handle = event.target.closest(".player-frame > span");
      if (!handle || !event.isPrimary || event.button !== 0 || drag) return;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, offsetY, handle };
      if (handle.dataset.corner) {
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
        const gap = parseFloat(getComputedStyle(spread).columnGap);
        // Match the grid's available travel between the minimum and maximum player widths.
        const range = spread.clientWidth - gap - 18 * rem - Math.min(24 * rem, spread.clientWidth * .42);
        drag.scale = { start: size, range: Math.max(1, range), open: options.open };
      }
    });
    player.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      if (drag.scale) {
        const corner = drag.handle.dataset.corner;
        const horizontal = corner.endsWith("e") ? dx : -dx;
        const vertical = corner.startsWith("s") ? dy : -dy;
        const delta = Math.max(0, horizontal, vertical) + Math.min(0, horizontal, vertical);
        resize(drag.scale.start + delta / drag.scale.range);
        return;
      }
      const travel = spread.clientWidth - player.offsetWidth;
      const start = spread.classList.contains("player-right") ? travel : 0;
      const x = Math.max(0, Math.min(travel, start + dx));
      drag.right = x > travel / 2;
      player.style.setProperty("--move-x", x - start + "px");
      offsetY = drag.offsetY + dy;
      fit();
    });
    // A drag previews the position, then docks on the nearer side to keep the text clear.
    player.addEventListener("pointerup", event => {
      if (drag?.id !== event.pointerId) return;
      if (drag.moved && !drag.scale) dock(drag.right);
      else drag = undefined;
    });
    player.addEventListener("lostpointercapture", event => {
      if (drag?.id !== event.pointerId) return;
      if (drag.scale) {
        resize(drag.scale.start, true);
        if (drag.scale.open) options.open = true;
      }
      offsetY = drag.offsetY;
      dock(spread.classList.contains("player-right"));
      fit();
    });
    player.addEventListener("dblclick", event => {
      if (event.target.closest(".player-frame > span")) reset();
    });
    player.addEventListener("keydown", event => {
      if (event.target !== player || !desktop.matches || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") dock(event.key === "ArrowRight");
      else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        offsetY += event.key === "ArrowUp" ? -24 : 24;
        fit();
      } else if (event.key === "+" || event.key === "=") resize(size + .1);
      else if (event.key === "-") resize(size - .1);
      else if (event.key === "Home") reset();
      else return;
      event.preventDefault();
    });
    function aspectRatio() {
      if (video.videoWidth && video.videoHeight) {
        player.style.setProperty("--video-ratio", video.videoWidth + " / " + video.videoHeight);
      }
    }
    video.addEventListener("loadedmetadata", aspectRatio);
    video.addEventListener("resize", aspectRatio);
    aspectRatio();
    function updateKeyboardAccess() {
      if (desktop.matches) {
        player.tabIndex = 0;
        player.setAttribute("aria-description", "方向键移动，加减键缩放，Home 键还原");
      } else {
        player.removeAttribute("tabindex");
        player.removeAttribute("aria-description");
      }
    }
    updateKeyboardAccess();
    desktop.addEventListener("change", () => {
      updateKeyboardAccess();
      reset();
    });
    window.addEventListener("resize", fit);
    const observer = new ResizeObserver(fit);
    observer.observe(header);
    observer.observe(player);
    fit();
  }

  function bindReadingMode() {
    const brand = document.getElementById("readingBrand");
    if (!brand) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "readingMode";
    button.textContent = "沉浸阅读";
    brand.after(button);

    function setMode(active) {
      const notes = document.querySelector(".notes");
      const { left, width, top } = notes.getBoundingClientRect();
      const anchor = top < 0 && document.elementFromPoint(left + width / 2, window.innerHeight / 2)
        ?.closest(".segment, .native-segment, .personal li, .notes p");
      const before = anchor && anchor.getBoundingClientRect().top;
      if (active) {
        document.getElementById("video")?.pause();
        for (const section of notes.querySelectorAll(":scope > details")) section.open = true;
      }
      document.body.classList.toggle("immersive", active);
      button.textContent = active ? "退出沉浸" : "沉浸阅读";
      if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - before);
    }

    const reading = () => document.body.classList.contains("immersive");
    button.addEventListener("click", () => setMode(!reading()));
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && reading()) setMode(false);
    });
    return () => { if (reading()) setMode(false); };
  }

  function init() {
    const leaveReadingMode = bindReadingMode();
    let video = document.getElementById("video");
    const gestures = document.getElementById("videoGestures");
    const gestureProgress = document.getElementById("gestureProgress");
    const gestureBar = document.getElementById("gestureProgressBar");
    const gestureTime = document.getElementById("gestureProgressTime");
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
    const originalSegments = Array.from(document.querySelectorAll("button.segment"), (button) => {
      const start = Number(button.dataset.start);
      const end = Number(button.dataset.end);
      const segment = { button, start, end, offset: total, title: button.dataset.title };
      total += end - start;
      return segment;
    });
    let segments = originalSegments;
    if (!video) return bindReferences(transcript, lines, []);
    let source = video.getAttribute("src") || video.getAttribute("data-src");
    if (!source?.trim()) {
      status.textContent = "阅读模式 · 尚未提供可播放的视频。";
      video.controls = false;
      if (!video.getAttribute("poster")) video.closest(".screen").hidden = true;
      for (const control of [playToggle, highlightsMode, fullMode, retry]) control.disabled = true;
      for (const { button } of segments) {
        button.disabled = true;
        button.removeAttribute("aria-current");
      }
      progress.textContent = "";
      return bindReferences(transcript, lines, []);
    }
    const screen = video.parentElement;
    const uploadPlayback = video.getAttribute("data-upload-playback") === "";
    const defaultPlaybackRate = video.getAttribute("data-default-playback-rate");
    if (defaultPlaybackRate) {
      video.defaultPlaybackRate = Number(defaultPlaybackRate);
      video.playbackRate = video.defaultPlaybackRate;
    }
    if (!segments.length) return;

    const cutMode = document.getElementById("cutMode");
    const cachePanel = document.getElementById("cacheActions");
    if (cachePanel) video.hidden = false;
    const full = { remote: source, label: "原片", size: Number(cachePanel?.dataset.size) };
    const cut = cutMode && JSON.parse(cutMode.dataset.cut);
    if (cut) {
      cut.remote = source + (source.includes("?") ? "&" : "?") + "cut=1";
      cut.label = "精剪";
    }
    let variant = cut || full;
    let highlights = !cut;
    let selected = 0;
    let failedJump, jumpAttempts = 0;
    let finished = false;
    let queuedTime = cut ? 0 : segments[0].start;
    let playRequested = false;
    let playAttempt = 0;
    let frame = 0;
    let notice = "";
    let lastPosition = queuedTime;
    let watchdog = 0;
    let recovery = "";
    let scrubTime = null;
    let standby;
    let preloading = -1;
    let canHandoff = !source.startsWith("data:");
    let restorePrevious;
    let activeLine;
    let followedLine;
    let transcriptScrollSpace = 0;
    const header = document.querySelector("header");
    const hasOriginal = Boolean(header.querySelector("a[data-original]"));

    // Saved progress, annotations, transcript lines and incoming links use source seconds.
    function originalTime(time) {
      if (variant === full) return time;
      for (const range of cut.ranges) {
        if (time < range.start) break;
        time += range.end - range.start;
      }
      return time;
    }

    function cutTime(time) {
      let removed = 0;
      for (const { start, end } of cut.ranges) {
        if (time < start) break;
        removed += Math.min(time, end) - start;
      }
      return time - removed;
    }

    player.originalTime = () => originalTime(queuedTime ?? video.currentTime);

    // Project highlights onto the cached edit as well. Never go back to the network
    // just because a highlight is selected, unless the entire passage was removed.
    let cutLength = 0;
    const editedSegments = cut && originalSegments.map(segment => {
      const start = cutTime(segment.start), end = cutTime(segment.end);
      const projected = { ...segment, start, end, offset: cutLength };
      cutLength += end - start;
      return projected;
    });
    function setHighlights(enabled) {
      highlights = enabled;
      segments = enabled && variant === cut ? editedSegments : originalSegments;
      total = segments.at(-1).offset + segments.at(-1).end - segments.at(-1).start;
      jumpAttempts = 0;
    }

    function changeSource(url, time = queuedTime ?? (video.error ? lastPosition : video.currentTime), resume = playRequested || !video.paused) {
      if (video.getAttribute("src") === url) return;
      stopWatch();
      ++playAttempt;
      restorePrevious = undefined;
      releaseStandby();
      notice = recovery = "";
      retry.hidden = true;
      queuedTime = lastPosition = time;
      playRequested = false;
      jumpAttempts = 0;
      source = url;
      // Setting src already starts resource selection. Calling load() explicitly
      // overrides preload=none on some browsers before IndexedDB can answer.
      video.preload = source.startsWith("blob:") ? "metadata" : "none";
      video.src = source;
      if (resume) play();
      else render();
    }

    function chooseVariant(item, time, resume) {
      if (variant === item) return;
      variant = item;
      setHighlights(highlights);
      selectCache?.(item);
      changeSource(item.local || item.remote, time, resume);
    }

    function clock(seconds) {
      const value = Math.max(0, Math.floor(seconds));
      return Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");
    }

    function positionLabel(position, length) {
      const roundedLength = Math.round(length);
      return clock(position >= length ? roundedLength : position) + " / " + clock(roundedLength);
    }

    function scrollToActiveLine() {
      if (!activeLine || !transcript.open || followedLine === activeLine) return;
      const row = activeLine.element.getBoundingClientRect();
      const box = player.getBoundingClientRect();
      const belowPlayer = box.right > row.left && box.left < row.right;
      const top = belowPlayer ? box.height + (parseFloat(getComputedStyle(player).top) || 0)
        : header.getBoundingClientRect().bottom;
      const viewportHeight = window.innerHeight;
      const offset = row.top + row.height / 2 - (top + viewportHeight) / 2;
      const scroller = document.scrollingElement;
      if (scroller && offset > 0) {
        const available = Math.max(0, scroller.scrollHeight - scroller.scrollTop - viewportHeight);
        if (offset > available) {
          transcriptScrollSpace += Math.ceil(offset - available);
          transcript.style.setProperty("--transcript-follow-space", `${transcriptScrollSpace}px`);
        }
      }
      window.scrollBy(0, offset);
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

    function modePosition() {
      const segment = segments[selected];
      const time = queuedTime ?? video.currentTime;
      const length = highlights ? total : variant.duration ?? video.duration;
      const elapsed = highlights
        ? segment.offset + Math.min(segment.end - segment.start, Math.max(0, time - segment.start))
        : time;
      return { time, length, elapsed };
    }

    function render() {
      const segment = segments[selected];
      const { time, length, elapsed } = modePosition();
      const playing = playRequested || !video.paused;
      playToggle.textContent = playing ? "暂停" : (finished ? "重新播放" : "播放") + (highlights ? "精华" : variant.label);
      if (cut) {
        highlightsMode.textContent = "精华连播 · " + clock(Math.round(variant === cut ? cutLength : total));
        video.setAttribute("aria-label", variant === cut ? "自动精剪" : "完整原片");
      }
      highlightsMode.setAttribute("aria-pressed", String(highlights));
      fullMode.setAttribute("aria-pressed", String(!highlights && variant === full));
      cutMode?.setAttribute("aria-pressed", String(!highlights && variant === cut));
      for (const [index, item] of segments.entries()) {
        const active = highlights && index === selected;
        item.button.classList.toggle("is-active", active);
        item.button.setAttribute("aria-current", String(active));
      }
      const message = notice || (highlights
        ? (finished ? "精华播放完毕" : "精华 " + (selected + 1) + " / " + segments.length + " · " + segment.title)
        : (finished ? variant.label + "播放完毕" : "正在浏览" + variant.label));
      if (status.textContent !== message) status.textContent = message;
      if (Number.isFinite(length) && length > 0) {
        const position = Math.min(length, scrubTime ?? elapsed);
        const readout = positionLabel(position, length);
        progressBar.disabled = false;
        progressBar.max = length;
        progressBar.value = position;
        progressBar.setAttribute("aria-valuetext", readout);
        progress.textContent = readout;
      } else {
        progressBar.disabled = true;
        progressBar.value = 0;
        progressBar.removeAttribute("aria-valuetext");
        progress.textContent = clock(elapsed) + " / --:--";
      }
      if (lines.length) syncTranscript(originalTime(time));
    }

    function seek(time) {
      lastPosition = time;
      queuedTime = time;
      if (video.readyState < HTMLMediaElement.HAVE_METADATA) return;
      video.currentTime = time;
      queuedTime = null;
    }

    function seekInMode(position) {
      const { length } = modePosition();
      if (!Number.isFinite(position) || !Number.isFinite(length) || length <= 0) return;
      const elapsed = Math.min(length, Math.max(0, position));
      finished = false;
      if (highlights) {
        selected = segments.findLastIndex(({ offset }) => offset <= elapsed);
        const { start, end, offset } = segments[selected];
        seek(Math.min(end, start + (elapsed - offset)));
      } else {
        seek(elapsed);
      }
      render();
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

    function play(onRejected) {
      if (!video.getAttribute("src")) changeSource(variant.local || variant.remote, queuedTime ?? 0, false);
      leaveReadingMode?.();
      if (!recovery) notice = "";
      if (finished) {
        if (highlights) pick(0);
        else seek(0);
        finished = false;
      }
      const attempt = ++playAttempt;
      playRequested = true;
      // Keep play() in the click handler even if metadata is still loading.
      const playback = video.play().catch((error) => {
        if (attempt !== playAttempt || video.error) return;
        playRequested = false;
        if (onRejected?.(error)) return;
        if (error.name !== "AbortError") {
          notice = "播放未能开始，请再次点击播放。";
          options.open = true;
        }
        render();
      });
      watchForProgress();
      render();
      return playback;
    }

    function bufferedUntil(media, time) {
      for (let i = 0; i < media.buffered.length; i++) {
        if (media.buffered.start(i) <= time && media.buffered.end(i) > time) return media.buffered.end(i);
      }
      return time;
    }

    function releaseStandby() {
      if (restorePrevious || !standby?.getAttribute("src")) return;
      preloading = -1;
      standby.removeAttribute("src");
      standby.load();
    }

    function preloadNext() {
      if (restorePrevious) return;
      const index = selected + 1;
      const next = segments[index];
      if (!canHandoff || !highlights || finished || recovery || !next ||
          bufferedUntil(video, next.start) >= Math.min(next.end, next.start + 0.5)) {
        releaseStandby();
        return;
      }
      if (index === preloading || video.paused || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
      // Give the active fragment the connection until it has enough data to keep playing.
      const time = video.currentTime;
      if (bufferedUntil(video, time) < Math.min(segments[selected].end, time + 2)) return;
      if (!standby) {
        standby = document.createElement("video");
        standby.hidden = true;
        standby.playsInline = true;
        standby.setAttribute("webkit-playsinline", "");
        standby.setAttribute("aria-label", video.getAttribute("aria-label"));
        bindVideo(standby);
        screen.append(standby);
      }
      preloading = index;
      standby.preload = "auto";
      if (standby.getAttribute("src") !== source || standby.error) standby.src = source;
      standby.currentTime = next.start;
    }

    function activateStandby() {
      const previous = video;
      const focused = document.activeElement === previous;
      video = standby;
      standby = previous;
      standby.removeAttribute("id");
      standby.hidden = true;
      video.id = "video";
      video.controls = standby.controls;
      video.hidden = false;
      if (focused) video.focus({ preventScroll: true });
      preloading = -1;
      stopWatch();
      cancelAnimationFrame(frame);
      frame = 0;
    }

    function usePreloaded(index) {
      const next = segments[index];
      if (restorePrevious || preloading !== index || video.paused || standby.error || standby.seeking ||
          standby.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || Math.abs(standby.currentTime - next.start) > 0.05 ||
          bufferedUntil(video, next.start) >= Math.min(next.end, next.start + 0.5) ||
          document.fullscreenElement || document.pictureInPictureElement === video ||
          video.webkitDisplayingFullscreen || (video.webkitPresentationMode && video.webkitPresentationMode !== "inline") ||
          video.remote?.state === "connected") return false;
      const previous = video;
      standby.defaultPlaybackRate = previous.defaultPlaybackRate;
      standby.playbackRate = previous.playbackRate;
      standby.volume = previous.volume;
      standby.muted = previous.muted;
      activateStandby();
      previous.pause();
      lastPosition = next.start;
      const restore = (error) => {
        if (restorePrevious !== restore || error?.name === "AbortError") return false;
        if (error?.name === "NotAllowedError") canHandoff = false;
        const time = queuedTime ?? lastPosition;
        const failed = video;
        restorePrevious = undefined;
        activateStandby();
        failed.pause();
        releaseStandby();
        seek(time);
        play();
        return true;
      };
      restorePrevious = restore;
      play(restore).finally(() => {
        if (restorePrevious !== restore) return;
        restorePrevious = undefined;
        preloadNext();
      });
      return true;
    }

    function stopWatch() {
      clearTimeout(watchdog);
      watchdog = 0;
    }

    function showRecovery(message) {
      stopWatch();
      cancelGesture();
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
        else if (!restorePrevious?.()) showRecovery("视频暂时没有继续播放，可能正在等待视频数据。");
      }, 7000);
    }

    function reloadAt(time) {
      stopWatch();
      ++playAttempt;
      restorePrevious = undefined;
      releaseStandby();
      queuedTime = lastPosition = time;
      finished = false;
      jumpAttempts = 0;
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
      if (highlights && !video.seeking && queuedTime === null && !video.error &&
          video.readyState >= HTMLMediaElement.HAVE_METADATA) {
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
          const advancing = index === selected + 1;
          selected = index;
          finished = false;
          const target = segments[index].start;
          if (time + 0.02 < target && !(advancing && usePreloaded(index))) {
            // A failed Range seek can report zero repeatedly on mobile. Stop the seek
            // loop and let the user resume from the same point once cached.
            jumpAttempts = target === failedJump ? jumpAttempts + 1 : 1;
            failedJump = target;
            if (uploadPlayback && jumpAttempts > 2) {
              pause();
              queuedTime = lastPosition = target;
              showRecovery("无法跳到目标片段，请先下载缓存再播放。");
              return;
            }
            seek(target);
          } else jumpAttempts = 0;
        }
      } else if (!highlights && !video.ended && !video.seeking) {
        finished = false;
      }
      render();
      preloadNext();
    }

    function updateFrame() {
      frame = 0;
      if (video.paused || video.ended) return;
      if (highlights && !video.seeking && video.currentTime >= segments[selected].end) syncPosition();
      if (!frame && !video.paused) frame = requestAnimationFrame(updateFrame);
    }

    function togglePlayback() {
      if (playRequested || !video.paused) pause();
      else if (video.error || recovery === "failed") reloadAt(queuedTime ?? lastPosition);
      else play();
    }

    playToggle.addEventListener("click", togglePlayback);
    progressBar.addEventListener("input", () => {
      scrubTime = Number(progressBar.value);
      render();
    });
    progressBar.addEventListener("change", () => {
      const position = Number(progressBar.value);
      scrubTime = null;
      seekInMode(position);
    });

    const holdDelay = 350;
    let pointer;
    let lastTap;

    function showGestureProgress(delta) {
      if (!pointer.preview) {
        const { elapsed, length } = modePosition();
        const width = gestures.clientWidth;
        if (!Number.isFinite(length) || length <= 0 || !width) return;
        pointer.preview = { elapsed, length, width };
        gestureBar.max = length;
      }
      const preview = pointer.preview;
      const { elapsed, length, width } = preview;
      // Keep the preview on the same timeline even while the video continues to play.
      preview.position = Math.min(length, Math.max(0, elapsed + delta / width * length));
      gestureBar.value = preview.position;
      gestureTime.textContent = positionLabel(preview.position, length);
      gestureProgress.hidden = false;
    }

    function endGesture() {
      if (!pointer) return;
      clearTimeout(pointer.timer);
      pointer = undefined;
      gestureProgress.hidden = true;
    }

    function cancelGesture() {
      endGesture();
      lastTap = undefined;
    }

    function moveGesture(event) {
      if (pointer?.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x;
      const vertical = Math.abs(event.clientY - pointer.y);
      const horizontal = Math.abs(dx);
      if (!pointer.dragging && vertical >= 12 && vertical >= horizontal) {
        cancelGesture();
        return;
      }
      if (pointer.dragging || (horizontal > vertical && horizontal >= (pointer.preview ? 8 : 24))) {
        pointer.dragging = true;
        clearTimeout(pointer.timer);
        showGestureProgress(dx);
      }
    }

    gestures.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary) {
        cancelGesture();
        return;
      }
      if (event.button !== 0) return;
      event.preventDefault();
      endGesture();
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
      pointer.timer = setTimeout(() => showGestureProgress(0), holdDelay);
      gestures.setPointerCapture(event.pointerId);
    });
    gestures.addEventListener("pointermove", moveGesture);
    for (const eventName of ["pointercancel", "lostpointercapture"]) {
      gestures.addEventListener(eventName, (event) => {
        if (pointer?.id === event.pointerId) cancelGesture();
      });
    }
    gestures.addEventListener("pointerup", (event) => {
      if (pointer?.id !== event.pointerId) return;
      moveGesture(event);
      if (!pointer) return;
      const { dragging, preview, x, y, time } = pointer;
      endGesture();
      if (dragging && preview) {
        seekInMode(preview.position);
      } else if (!dragging && !preview && Math.hypot(event.clientX - x, event.clientY - y) < 12 && event.timeStamp - time < holdDelay) {
        if (lastTap && event.pointerType === lastTap.type && event.timeStamp - lastTap.time <= 350 &&
            Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 24) {
          lastTap = undefined;
          togglePlayback();
          return;
        }
        lastTap = { x: event.clientX, y: event.clientY, time: event.timeStamp, type: event.pointerType };
        return;
      }
      lastTap = undefined;
    });
    for (const [index, segment] of segments.entries()) {
      segment.button.addEventListener("click", () => {
        cancelGesture();
        setHighlights(true);
        selected = index;
        if (segments[index].end <= segments[index].start) chooseVariant(full, segment.start, false);
        if (video.error || recovery === "failed") reloadAt(segments[index].start);
        else {
          pick(index);
          play();
        }
      });
    }
    function cueOriginal(time, autoplay = true) {
      if (!Number.isFinite(time) || time < 0) return;
      cancelGesture();
      if (!autoplay && (!video.paused || playRequested)) pause();
      setHighlights(false);
      finished = false;
      releaseStandby();
      if (variant === cut) {
        if (cut.ranges.some(range => time >= range.start && time < range.end)) chooseVariant(full, time, false);
        else time = cutTime(time);
      }
      if (video.error || recovery === "failed") {
        if (autoplay) reloadAt(time);
        else queuedTime = lastPosition = time;
        return;
      }
      seek(time);
      if (autoplay) play();
      else {
        compactOptions();
        render();
      }
    }
    for (const { element, start } of lines) {
      element.querySelector("[data-transcript-play]")?.addEventListener("click", () => cueOriginal(start));
    }
    player.addEventListener("play-original", event => cueOriginal(event.detail));
    const personalPoints = document.getElementById("personalPoints");
    for (const action of personalPoints?.querySelectorAll("[data-personal-start]") ?? []) {
      action.hidden = false;
      action.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (action.getAttribute("href")?.startsWith("#t=")) locateReference(action.hash, true);
        else cueOriginal(Number(action.dataset.personalStart));
      });
    }
    cutMode?.addEventListener("click", () => {
      if (!highlights && variant === cut) return;
      cancelGesture();
      setHighlights(false);
      const position = finished ? 0 : cutTime(player.originalTime());
      if (variant === cut && finished) seek(0);
      finished = false;
      chooseVariant(cut, position);
      releaseStandby();
      render();
    });
    fullMode.addEventListener("click", () => {
      if (!highlights && variant === full) return;
      chooseVariant(full, player.originalTime());
      cancelGesture();
      setHighlights(false);
      releaseStandby();
      finished = video.ended;
      if (!recovery) notice = "";
      render();
    });
    highlightsMode.addEventListener("click", () => {
      if (highlights) return;
      cancelGesture();
      const time = queuedTime ?? video.currentTime;
      setHighlights(true);
      if (!recovery) notice = "";
      finished = false;
      const next = segments.findIndex((segment) => time < segment.end);
      if (next < 0) pick(0);
      else if (time < segments[next].start) pick(next);
      else selected = next;
      render();
    });
    if (lines.length) {
      document.getElementById("followControl").hidden = false;
      follow.addEventListener("change", () => {
        if (!follow.checked) {
          if (transcriptScrollSpace) {
            transcriptScrollSpace = 0;
            transcript.style.removeProperty("--transcript-follow-space");
          }
          return;
        }
        transcript.open = true;
        followedLine = undefined;
        scrollToActiveLine();
      });
    }

    function metadataReady() {
      if (queuedTime !== null) seek(queuedTime);
      render();
    }
    function bindVideo(media) {
      function on(name, handler) {
        media.addEventListener(name, (event) => {
          if (media === video) handler(event);
        });
      }
      on("loadedmetadata", metadataReady);
      on("durationchange", render);
      on("seeked", syncPosition);
      on("timeupdate", syncPosition);
      on("seeking", seeking);
      on("waiting", watchForProgress);
      on("stalled", watchForProgress);
      on("play", started);
      on("playing", preloadNext);
      on("pause", paused);
      on("ended", ended);
      on("error", mediaError);
    }
    function seeking() {
      if (queuedTime === null && !video.error) lastPosition = video.currentTime;
      watchForProgress();
    }
    function started() {
      if (video.paused) return;
      if (finished && highlights) pick(0);
      finished = false;
      if (!recovery) {
        notice = "";
        if (!restorePrevious) compactOptions();
      }
      if (!restorePrevious && lines.length && follow.checked) {
        transcript.open = true;
        followedLine = undefined;
      }
      playRequested = false;
      watchForProgress();
      render();
      if (!frame) frame = requestAnimationFrame(updateFrame);
    }
    function paused() {
      if (!video.paused) return;
      playRequested = false;
      stopWatch();
      cancelAnimationFrame(frame);
      frame = 0;
      render();
    }
    function ended() {
      finished = true;
      playRequested = false;
      stopWatch();
      render();
      releaseStandby();
    }
    function mediaError() {
      if (restorePrevious?.()) return;
      releaseStandby();
      ++playAttempt;
      playRequested = false;
      cancelAnimationFrame(frame);
      frame = 0;
      showRecovery(uploadPlayback ? "录播暂时无法继续播放。" : "原片读取失败，播放地址可能已失效。");
    }
    bindVideo(video);
    const selectCache = cachePanel && bindPlaybackCache(cachePanel, cut ? [cut, full] : [full], changeSource);
    selectCache?.(variant);
    if (cut && !cachePanel) changeSource(cut.remote, 0, false);
    retry.addEventListener("click", () => reloadAt(queuedTime ?? lastPosition));
    if (!video.error) metadataReady();
    // Some attachment previews render HTML while blocking inline scripts.
    // Only replace the working native controls after our handlers are installed.
    options.hidden = false;
    controls.hidden = false;
    gestures.hidden = false;
    document.getElementById("interactiveSegments").hidden = false;
    document.getElementById("nativeHint").hidden = true;
    document.getElementById("nativeSegments").hidden = true;
    if (video.error) mediaError();
    bindPlayerLayout(player, header, video, options, retry);
    const locateReference = bindReferences(transcript, lines, originalSegments, cueOriginal);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
