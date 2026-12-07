export function formatRemaining(seconds) {
  const duration = Math.max(1, Math.ceil(seconds));
  if (duration < 60) return `${duration} 秒`;
  if (duration < 3600) {
    const secondsLeft = duration % 60;
    return `${Math.floor(duration / 60)} 分钟${secondsLeft ? ` ${secondsLeft} 秒` : ""}`;
  }
  const minutes = Math.ceil(duration / 60);
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}`;
}

export function trackProgressTime(total, show) {
  let completed = 0;
  let sampled = 0;
  let sampleTime = performance.now();
  let lastAdvance = sampleTime;
  let rate;

  const timer = setInterval(() => {
    const now = performance.now();
    const sampledNow = completed > sampled;
    if (sampledNow) {
      const measured = (completed - sampled) / ((now - sampleTime) / 1000);
      rate = rate === undefined ? measured : rate * 0.65 + measured * 0.35;
      sampleTime = now;
      sampled = completed;
    }
    const stalled = now - lastAdvance >= 5000;
    if (stalled) {
      rate = undefined;
      sampleTime = now;
    }
    const remaining = rate && completed < total ? (total - completed) / rate : undefined;
    show({ remaining, rate, stalled, sampledNow, complete: completed === total });
  }, 1000);

  return {
    update(value) {
      if (!Number.isFinite(value) || value <= completed) return;
      completed = Math.min(total, value);
      lastAdvance = performance.now();
    },
    stop() { clearInterval(timer); },
  };
}
