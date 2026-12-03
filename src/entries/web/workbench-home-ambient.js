const randomBetween = (min, max) => min + Math.random() * (max - min);

function nextPoint(previous) {
  const x = randomBetween(.16, .97);
  const y = randomBetween(.07, .72);
  const tooClose = Math.hypot(x - previous.x, y - previous.y) < .22;
  return {
    x: tooClose ? (previous.x > .55 ? randomBetween(.15, .33) : randomBetween(.72, .97)) : x,
    y,
    scale: randomBetween(.85, 1.18),
    opacity: randomBetween(.66, 1),
  };
}

function driftFrame(point, width, height) {
  return {
    transform: `translate3d(${width * point.x}px, ${height * point.y}px, 0) translate(-50%, -50%) scale(${point.scale})`,
    opacity: point.opacity,
    easing: "cubic-bezier(.46, .08, .42, .96)",
  };
}

export function mountAmbient() {
  const root = document.documentElement;
  const field = document.querySelector(".ambient-field");
  const cursor = document.querySelector(".ambient-cursor");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const mouse = matchMedia("(hover: hover) and (pointer: fine)");
  const blobs = Array.from(field.children, element => ({ element, animation: null }));
  let scene = "";
  let sceneWidth = 0;
  let sceneHeight = 0;
  let followFrame = 0;
  let lastFrameAt = 0;
  let x = 0;
  let y = 0;
  let targetX = 0;
  let targetY = 0;

  function wander(blob, from) {
    const passage = [from];
    for (let count = 0; count < 3; count++) passage.push(nextPoint(passage.at(-1)));
    const animation = blob.element.animate(passage.map(point => driftFrame(point, sceneWidth, sceneHeight)), {
      duration: scene === "dark" ? randomBetween(42000, 57000) : randomBetween(61000, 79000),
      fill: "both",
    });
    blob.animation = animation;
    if (document.hidden) animation.pause();
    animation.onfinish = () => {
      if (blob.animation !== animation) return;
      animation.cancel();
      wander(blob, passage.at(-1));
    };
  }

  function hideCursor() {
    cursor.classList.remove("is-visible");
    cancelAnimationFrame(followFrame);
    followFrame = 0;
    lastFrameAt = 0;
  }

  function syncScene() {
    const theme = root.dataset.variant === "glow" && !motion.matches ? root.dataset.theme : "";
    const width = field.clientWidth;
    const height = field.clientHeight;
    if (theme === scene && width === sceneWidth && height === sceneHeight) return;
    scene = theme;
    sceneWidth = width;
    sceneHeight = height;
    hideCursor();
    for (const blob of blobs) {
      blob.animation?.cancel();
      blob.animation = null;
    }
    if (!scene || !width || !height) return;
    const starts = [
      { x: .82, y: .15, scale: 1, opacity: .93 },
      { x: .36, y: .38, scale: 1, opacity: .77 },
    ];
    blobs.forEach((blob, index) => wander(blob, starts[index]));
  }

  function placeCursor() {
    cursor.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
  }

  function followPointer(frameAt) {
    const elapsed = frameAt - (lastFrameAt || frameAt - 16);
    const easing = 1 - Math.exp(-elapsed / 85);
    lastFrameAt = frameAt;
    x += (targetX - x) * easing;
    y += (targetY - y) * easing;
    if (Math.hypot(targetX - x, targetY - y) < .6) {
      x = targetX;
      y = targetY;
      followFrame = 0;
      lastFrameAt = 0;
    } else {
      followFrame = requestAnimationFrame(followPointer);
    }
    placeCursor();
  }

  window.addEventListener("pointermove", event => {
    if (scene !== "dark" || !mouse.matches || event.pointerType !== "mouse") return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!cursor.classList.contains("is-visible")) {
      x = targetX;
      y = targetY;
      placeCursor();
      cursor.classList.add("is-visible");
    } else if (!followFrame) {
      followFrame = requestAnimationFrame(followPointer);
    }
  }, { passive: true });
  window.addEventListener("pointerout", event => {
    if (!event.relatedTarget) hideCursor();
  });
  window.addEventListener("blur", hideCursor);
  mouse.addEventListener("change", hideCursor);
  motion.addEventListener("change", syncScene);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hideCursor();
    for (const { animation } of blobs) {
      if (document.hidden) animation?.pause();
      else animation?.play();
    }
  });
  new ResizeObserver(syncScene).observe(field);
  new MutationObserver(syncScene).observe(root, { attributeFilter: ["data-variant", "data-theme"] });
  syncScene();
}
