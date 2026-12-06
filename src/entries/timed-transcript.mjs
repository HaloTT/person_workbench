import { addAppearance } from "../appearance.mjs";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => entities[character]);

function clock(seconds) {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .slice(whole < 3600 ? 1 : 0).map((part) => String(part).padStart(2, "0")).join(":");
}

export function renderTimedTranscript({ source, transcript }, { hasUpload = false } = {}) {
  const title = escape(source.title || "视频时间稿");
  const upload = source.platform === "upload";
  const media = hasUpload ? `<video controls playsinline preload="metadata" src="/uploads/${escape(source.id)}" aria-label="上传的录播"></video>`
    : upload ? "" : `<a href="${escape(source.url)}" rel="noreferrer">查看原作</a>`;
  const rows = transcript.map(({ start, end, text }) => {
    const time = `${clock(start)}–${clock(end)}`;
    return `<li>${hasUpload ? `<button type="button" data-time="${start}">${time}</button>` : `<time>${time}</time>`}<p>${escape(text)}</p></li>`;
  }).join("");
  const document = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · 时间稿</title><style>
  :root { font-family: system-ui, "Microsoft YaHei UI", sans-serif; }
  body { margin: 0; color: var(--wb-text); }
  main { box-sizing: border-box; max-width: 58rem; margin: auto; padding: clamp(1rem, 4vw, 3rem); }
  a, button, time { color: var(--wb-accent); }
  a:focus-visible, button:focus-visible { outline: 2px solid var(--wb-accent); outline-offset: 2px; }
  header { display: flex; justify-content: space-between; align-items: center; gap: .75rem; padding: .6rem .85rem; }
  h1 { font-size: clamp(1.6rem, 5vw, 2.5rem); line-height: 1.2; margin: 1.25rem 0 1rem; overflow-wrap: anywhere; }
  h2 { margin-top: 1.35rem; }
  header, .video, ol {
    border: 1px solid var(--wb-glass-rim);
    border-radius: .85rem;
    background: var(--wb-glass);
    backdrop-filter: var(--wb-glass-filter);
  }
  .video { position: sticky; z-index: 1; top: .35rem; padding: .5rem; }
  .video > a { display: inline-block; padding: .3rem; }
  video { display: block; width: 100%; max-height: 42vh; background: #100d13; border-radius: .55rem; }
  ol { list-style: none; padding: .2rem clamp(.75rem, 2vw, 1.25rem); }
  li { display: flex; align-items: baseline; gap: 1rem; padding: .65rem 0; }
  li + li { border-block-start: 1px solid var(--wb-border); }
  p { margin: .35rem 0; line-height: 1.7; overflow-wrap: anywhere; }
  button, time { white-space: nowrap; font: inherit; font-variant-numeric: tabular-nums; }
  button { cursor: pointer; border: 1px solid var(--wb-border); border-radius: .5rem; background: var(--wb-glass-overlay); padding: .55rem; }
  .back { font-weight: 650; }
  @media (max-width: 480px) { li { display: block; } }
  </style></head><body><main><header><a class="back" href="/">个人工作台</a></header><h1>${title}</h1>${media ? `<div class="video">${media}</div>` : ""}<h2>原片时间稿</h2><ol>${rows}</ol></main><script>
  const original = document.querySelector('video');
  function hideOriginal() {
    original.parentElement.hidden = true;
    for (const button of document.querySelectorAll('button[data-time]')) {
      const time = document.createElement('time');
      time.textContent = button.textContent;
      button.replaceWith(time);
    }
  }
  original?.addEventListener('error', hideOriginal);
  if (original?.error) hideOriginal();
  document.querySelector('ol').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-time]');
    const video = document.querySelector('video');
    if (button && video) { video.currentTime = Number(button.dataset.time); video.play().catch(() => {}); }
  });
  </script></body></html>`;
  return addAppearance(document);
}
