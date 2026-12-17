// Included only on online recording pages. Never persist signed playback URLs.
function bindPlaybackCache(panel, variants, activate) {
  const download = document.getElementById("cacheDownload");
  const clear = document.getElementById("cacheClear");
  const status = document.getElementById("cacheStatus");
  const chunk = 1024 * 1024;
  let current, db;
  const ready = new Promise((resolve, reject) => {
    const request = indexedDB.open("workbench-playback", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("parts");
    request.onsuccess = () => {
      db = request.result;
      db.onversionchange = () => db.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });

  function transaction(action, mode = "readonly") {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("parts", mode);
      const result = action(tx.objectStore("parts"));
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
    });
  }

  function show() {
    const { local, size, bytes, error, controller, label, busy } = current;
    download.hidden = Boolean(local);
    download.disabled = busy;
    download.textContent = controller ? "暂停下载" : bytes ? "继续下载" : "下载缓存";
    clear.hidden = !bytes || Boolean(controller) || busy;
    const progress = Math.floor(100 * bytes / size) + "%";
    status.textContent = error || label + " · " + (local ? "本机缓存播放" :
      bytes || controller ? progress : (size / chunk).toFixed(1) + " MB");
    panel.hidden = false;
  }

  async function load(item) {
    const parts = await transaction(store => store.getAll(item.range));
    const bytes = parts.reduce((sum, part) => sum + part.size, 0);
    if (bytes !== item.size || parts.length !== Math.ceil(item.size / chunk)) {
      throw new Error("缓存不完整，请清除后重试");
    }
    item.local = URL.createObjectURL(new Blob(parts, { type: parts[0].type }));
    if (current === item) activate(item.local);
  }

  async function read(item, start, signal) {
    const end = Math.min(start + chunk, item.size) - 1;
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener("abort", abort);
    const timer = setTimeout(abort, 60000);
    try {
      signal.throwIfAborted();
      const response = await fetch(item.remote, {
        mode: "same-origin", headers: { [panel.dataset.header]: "1", Range: "bytes=" + start + "-" + end }, cache: "no-store", signal: stop.signal
      });
      if (response.status === 403 || response.status === 401) throw new Error("链接失效，请重新打开笔记");
      if (response.status !== 206 || response.headers.get("content-range") !==
          "bytes " + start + "-" + end + "/" + item.size ||
          !response.headers.get("content-type")?.startsWith("video/")) {
        await response.body?.cancel();
        throw new Error("视频响应异常，请刷新重试");
      }
      const part = await response.blob();
      if (part.size !== end - start + 1) throw new Error("视频分段不完整");
      return part;
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }

  async function save(item) {
    const controller = item.controller = new AbortController();
    item.error = "";
    show();
    try {
      while (item.bytes < item.size) {
        const start = item.bytes;
        const part = await read(item, start, controller.signal);
        controller.signal.throwIfAborted();
        const next = start + part.size;
        await transaction(store => {
          store.put(part, [item.key, start]);
          return store.put(next, item.key);
        }, "readwrite");
        item.bytes = next;
        show();
      }
      await load(item);
    } catch (error) {
      if (!controller.signal.aborted) item.error = error.name === "QuotaExceededError" ? "空间不足，请清理存储" :
        error.name === "Error" ? error.message : "网络中断，可继续下载";
    } finally {
      item.controller = null;
      show();
    }
  }

  download.onclick = () => {
    if (current.controller) current.controller.abort();
    else void save(current);
  };
  clear.onclick = async () => {
    const item = current;
    item.busy = true;
    show();
    try {
      await transaction(store => {
        store.delete(item.range);
        return store.delete(item.key);
      }, "readwrite");
      const old = item.local;
      item.bytes = 0;
      item.error = item.local = "";
      if (old) {
        if (item === current) activate(item.remote);
        URL.revokeObjectURL(old);
      }
    } catch { item.error = "清除失败，请重试"; }
    finally { item.busy = false; show(); }
  };
  for (const item of variants) {
    item.key = [panel.dataset.id, item.label, item.size].join("/");
    item.bytes = 0;
    item.busy = true;
    ready.then(async () => {
      item.range = IDBKeyRange.bound([item.key, 0], [item.key, item.size]);
      item.bytes = await transaction(store => store.get(item.key)) || 0;
      if (item.bytes === item.size) await load(item);
      item.busy = false;
    }).catch(() => {
      item.busy = !item.bytes;
      item.error = item.bytes ? "缓存异常，请清除重试" : "浏览器暂不支持缓存";
    }).finally(() => {
      if (current === item && !item.local) activate(item.remote);
      show();
    });
  }
  return item => {
    if (current && current !== item) current.controller?.abort();
    current = item;
    show();
  };
}
