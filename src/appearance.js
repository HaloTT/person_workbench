(() => {
  const root = document.documentElement;
  const preferenceKey = "workbench.appearance.v1";
  const modes = ["auto", "dark", "light"];
  const beijingHour = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Shanghai", hour: "2-digit", hourCycle: "h23",
  });
  const precisionPointer = matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
  let preference;
  try {
    preference = JSON.parse(localStorage.getItem(preferenceKey));
  } catch {
    preference = null;
  }
  let mode = modes.includes(preference?.mode) ? preference.mode : "auto";
  let transparency = Number.isInteger(preference?.transparency)
    ? Math.max(0, Math.min(100, preference.transparency)) : 48;

  function applyAppearance() {
    const hour = Number(beijingHour.format(new Date()));
    const theme = mode === "auto" ? (hour >= 6 && hour < 18 ? "light" : "dark") : mode;
    root.dataset.wbMode = mode;
    if (root.dataset.wbTheme !== theme) {
      root.dataset.wbTheme = theme;
      const browserColor = document.querySelector('meta[name="theme-color"]');
      if (browserColor) browserColor.content = getComputedStyle(root).getPropertyValue("--wb-bg").trim();
    }
    root.style.setProperty("--wb-opacity", `${100 - transparency}%`);
  }

  function savePreference() {
    try {
      localStorage.setItem(preferenceKey, JSON.stringify({ mode, transparency }));
    } catch {
      // The preview and signed pages still work when storage is unavailable.
    }
  }

  applyAppearance();

  function mount() {
    const workspaceSettings = document.querySelector("[data-wb-settings]");
    if (workspaceSettings) {
      workspaceSettings.innerHTML = `
        <button class="wb-settings-toggle" type="button" aria-label="设置" aria-haspopup="dialog" aria-controls="wb-settings" title="设置"><span aria-hidden="true">⚙︎</span></button>
        <dialog id="wb-settings" class="wb-settings-panel" aria-labelledby="wb-settings-title">
          <header>
            <h2 id="wb-settings-title">设置</h2>
            <form method="dialog"><button class="submission-close" type="submit" aria-label="关闭设置">×</button></form>
          </header>
          <section aria-labelledby="wb-interface-title">
            <h3 id="wb-interface-title">界面</h3>
            <div class="wb-appearance-settings"></div>
          </section>
        </dialog>`;
      const dialog = workspaceSettings.querySelector("dialog");
      const storageSettings = document.getElementById("video-storage-template");
      if (storageSettings) dialog.append(storageSettings.content.cloneNode(true));
      workspaceSettings.querySelector("button").addEventListener("click", () => dialog.showModal());
    }
    let settings = document.querySelector(".wb-appearance-settings");
    if (!settings) {
      settings = document.createElement("div");
      settings.className = "wb-appearance-settings";
      (document.querySelector("header") || document.body.firstElementChild || document.body).append(settings);
    }
    settings.innerHTML = `
      <label class="wb-glass-adjust"><span>透明度</span><input type="range" min="0" max="100" aria-label="面板透明度"><output aria-hidden="true"></output></label>
      <div class="wb-mode-switch" role="radiogroup" aria-label="主题" title="北京时间 06:00 浅色、18:00 深色">
        <span aria-hidden="true"></span>
        <label><input name="wb-theme-mode" type="radio" value="auto"><span>自动</span></label>
        <label><input name="wb-theme-mode" type="radio" value="dark"><span>深色</span></label>
        <label><input name="wb-theme-mode" type="radio" value="light"><span>浅色</span></label>
      </div>`;
    const slider = settings.querySelector("input[type=range]");
    const readout = settings.querySelector("output");
    const track = settings.querySelector(".wb-mode-switch");
    const radios = Array.from(track.querySelectorAll("input"));
    const selectMode = (value, persist = true) => {
      mode = value;
      radios.find(button => button.value === mode).checked = true;
      applyAppearance();
      if (persist) savePreference();
    };
    function renderTransparency() {
      const label = `${transparency}%`;
      slider.setAttribute("aria-valuetext", label);
      readout.value = label;
    }
    slider.value = transparency;
    renderTransparency();
    selectMode(mode, false);
    slider.addEventListener("input", () => {
      transparency = slider.valueAsNumber;
      renderTransparency();
      applyAppearance();
      savePreference();
    });
    track.addEventListener("change", event => selectMode(event.target.value));
    let drag;
    track.addEventListener("pointerdown", event => {
      if (event.isPrimary && event.button === 0) drag = { id: event.pointerId, start: event.clientX };
    });
    window.addEventListener("pointermove", event => {
      if (drag?.id !== event.pointerId) return;
      if (!drag.rect) {
        if (Math.abs(event.clientX - drag.start) < 5) return;
        drag.rect = track.getBoundingClientRect();
        track.setPointerCapture(event.pointerId);
      }
      const ratio = (event.clientX - drag.rect.left) / drag.rect.width;
      drag.index = Math.max(0, Math.min(2, Math.floor(ratio * 3)));
      track.style.setProperty("--wb-mode-index", drag.index);
    }, { passive: true });
    function finishDrag(event) {
      if (drag?.id !== event.pointerId) return;
      if (drag.index !== undefined && event.type === "pointerup") {
        selectMode(modes[drag.index]);
        if (event.pointerType === "mouse") radios[drag.index].focus({ preventScroll: true });
      }
      drag = null;
      track.style.removeProperty("--wb-mode-index");
    }
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);

    const glow = document.createElement("div");
    glow.className = "wb-pointer-light";
    glow.setAttribute("aria-hidden", "true");
    document.body.append(glow);
    let nextFrame;
    let pointer;
    function hideLight() {
      glow.classList.remove("is-visible");
      cancelAnimationFrame(nextFrame);
      nextFrame = undefined;
    }
    window.addEventListener("pointermove", event => {
      if (root.dataset.wbTheme !== "dark" || !precisionPointer.matches || event.pointerType !== "mouse") return;
      pointer = event;
      if (!nextFrame) nextFrame = requestAnimationFrame(() => {
        nextFrame = undefined;
        glow.style.transform = `translate3d(${pointer.clientX}px, ${pointer.clientY}px, 0) translate(-50%, -50%)`;
        glow.classList.add("is-visible");
      });
    }, { passive: true });
    window.addEventListener("blur", hideLight);
    window.addEventListener("pointerout", event => { if (!event.relatedTarget) hideLight(); });
    precisionPointer.addEventListener("change", hideLight);
    document.addEventListener("visibilitychange", () => {
      applyAppearance();
      if (document.hidden) hideLight();
    });
    setInterval(applyAppearance, 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  else mount();
})();
