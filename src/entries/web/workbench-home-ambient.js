const randomBetween = (min, max) => min + Math.random() * (max - min);

function nextPoint(previous) {
  const x = randomBetween(.16, .97);
  const y = randomBetween(.07, .72);
  const tooClose = Math.hypot(x - previous.x, y - previous.y) < .22;
  return {
    x: tooClose ? (previous.x > .55 ? randomBetween(.15, .33) : randomBetween(.72, .97)) : x,
    y,
    scale: randomBetween(.85, 1.18),
    angle: randomBetween(-14, 14),
    opacity: randomBetween(.73, 1),
  };
}

function driftFrame(point, width, height) {
  return {
    transform: `translate3d(${width * point.x}px, ${height * point.y}px, 0) translate(-50%, -50%) rotate(${point.angle}deg) scale(${point.scale})`,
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
  let targetX = 0;
  let targetY = 0;

  function wander(blob, from) {
    const passage = [from];
    for (let count = 0; count < 3; count++) passage.push(nextPoint(passage.at(-1)));
    const animation = blob.element.animate(passage.map(point => driftFrame(point, sceneWidth, sceneHeight)), {
      duration: scene === "dark" ? randomBetween(42000, 57000) : randomBetween(40000, 56000),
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
    const starts = scene === "dark" ? [
      { x: .81, y: .19, scale: 1, angle: 0, opacity: .93 },
      { x: .33, y: .47, scale: .92, angle: -6, opacity: .80 },
    ] : [
      { x: .82, y: .28, scale: 1.05, angle: -10, opacity: .94 },
      { x: .24, y: .28, scale: 1.04, angle: 12, opacity: .90 },
      { x: .54, y: .62, scale: .98, angle: -14, opacity: .89 },
    ];
    starts.forEach((point, index) => wander(blobs[index], point));
  }

  function placeCursor() {
    followFrame = 0;
    cursor.style.transform = `translate3d(${targetX}px, ${targetY}px, 0) translate(-50%, -50%)`;
    cursor.classList.add("is-visible");
  }

  window.addEventListener("pointermove", event => {
    if (scene !== "dark" || !mouse.matches || event.pointerType !== "mouse") return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!followFrame) followFrame = requestAnimationFrame(placeCursor);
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
