const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value) => String(value).replace(/[&<>"']/g, (character) => entities[character]);

function clock(seconds) {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .slice(whole < 3600 ? 1 : 0).map((part) => String(part).padStart(2, "0")).join(":");
}

export function renderTimedTranscript({ source, transcript }) {
  const title = escape(source.title || "视频时间稿");
  const upload = source.platform === "upload";
  const media = upload ? `<video controls playsinline preload="metadata" src="/uploads/${escape(source.id)}" aria-label="上传的录播"></video>`
    : `<a href="${escape(source.url)}" rel="noreferrer">查看原作</a>`;
  const rows = transcript.map(({ start, end, text }) => {
    const time = `${clock(start)}–${clock(end)}`;
    return `<li>${upload ? `<button type="button" data-time="${start}">${time}</button>` : `<time>${time}</time>`}<p>${escape(text)}</p></li>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · 时间稿</title><style>
  :root{color-scheme:light dark;font-family:system-ui,sans-serif;background:Canvas;color:CanvasText}body{margin:0}main{max-width:54rem;margin:auto;padding:clamp(1rem,4vw,3rem)}a{color:#32877b}h1{font-size:clamp(1.6rem,5vw,2.5rem);margin:.9rem 0}.video{position:sticky;top:0;background:Canvas;padding:.3rem 0 .8rem}video{display:block;width:100%;max-height:42vh;background:#12171d;border-radius:12px}ol{list-style:none;padding:0}li{display:flex;align-items:baseline;gap:1rem;border-block-start:1px solid #78898144;padding:.65rem 0}p{margin:.35rem 0;line-height:1.7}button,time{white-space:nowrap;font:inherit;font-variant-numeric:tabular-nums;color:#32877b}button{cursor:pointer;border:1px solid #32877b88;border-radius:8px;background:transparent;padding:.55rem}.back{font-weight:650}@media(max-width:480px){li{display:block}}
  </style></head><body><main><a class="back" href="/">个人工作台</a><h1>${title}</h1><div class="video">${media}</div><h2>原片时间稿</h2><ol>${rows}</ol></main><script>
  document.querySelector('ol').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-time]');
    const video = document.querySelector('video');
    if (button && video) { video.currentTime = Number(button.dataset.time); video.play().catch(() => {}); }
  });
  </script></body></html>`;
}
