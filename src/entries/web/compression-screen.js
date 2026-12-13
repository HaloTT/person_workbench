export function keepCompressionVisible(show, onReturn) {
  let generation = 0;
  let lock;

  function release() {
    generation++;
    if (lock) void lock.release().catch(() => {});
    lock = undefined;
  }

  async function acquire() {
    if (document.hidden) return;
    const token = ++generation;
    show("正在申请保持亮屏…");
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (token !== generation || document.hidden) {
        await sentinel.release();
        return;
      }
      lock = sentinel;
      sentinel.addEventListener("release", () => {
        if (lock !== sentinel) return;
        lock = undefined;
        show("系统已停止保持亮屏，请延长设备休眠时间。");
      }, { once: true });
      show("已开启防息屏，请将此页留在前台。");
    } catch {
      if (token === generation) show("无法自动防息屏，请延长设备休眠时间并保持此页在前台。");
    }
  }

  function changed() {
    if (document.hidden) release();
    else {
      void acquire();
      onReturn();
    }
  }

  document.addEventListener("visibilitychange", changed);
  void acquire();
  return () => {
    document.removeEventListener("visibilitychange", changed);
    release();
  };
}
