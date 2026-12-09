import { requestError } from "./navigation.js";

const endpoint = "/api/upload-sessions";
const recordPrefix = "workbench-video-upload:";
const latestCompressedKey = "latest-compressed";
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const temporaryName = /^workbench-upload-[a-f0-9-]+\.mp4$/u;
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte;
});

async function checksum(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

async function fingerprint(file) {
  const length = 64 * 1024;
  const positions = [0, Math.max(0, Math.floor((file.size - length) / 2)), Math.max(0, file.size - length)];
  return [file.size, ...await Promise.all(positions.map(start => checksum(file.slice(start, start + length))))].join(":");
}

function id() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function compressedFileCache(operation, key, value) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("workbench-upload-files", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("本机视频缓存不可用。"));
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("files", operation === "get" ? "readonly" : "readwrite");
      const store = transaction.objectStore("files");
      const request = value === undefined ? store[operation](key) : store[operation](value, key);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}

async function temporaryFile(temporary, name) {
  const directory = await navigator.storage.getDirectory();
  const handle = await directory.getFileHandle(temporary);
  return new File([await handle.getFile()], name, { type: "video/mp4" });
}

function paused() { return requestError(499, { message: "上传已暂停。" }); }

async function request(path, { data, post, blob, onProgress, signal } = {}) {
  if (signal?.aborted) throw paused();
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(data || post || blob ? "POST" : "GET", endpoint + path);
    // zrok supports this opt-out for API clients. It does not grant a workbench session.
    xhr.setRequestHeader("skip_zrok_interstitial", "1");
    xhr.responseType = "json";
    xhr.timeout = blob ? 300_000 : 120_000;
    if (data || blob) xhr.setRequestHeader("Content-Type", blob ? "application/octet-stream" : "application/json");
    if (onProgress) xhr.upload.addEventListener("progress", event => onProgress(event.loaded));
    xhr.onload = () => {
      const { status, response } = xhr;
      const ok = status >= 200 && status < 300;
      if (!xhr.getResponseHeader("X-Workbench-Upload")) {
        const html = /^text\/html(?:\s*;|$)/iu.test(xhr.getResponseHeader("Content-Type") ?? "");
        if (status === 403 && !response) {
          return reject(requestError(status, { message: "公网转发可能拦截了上传（HTTP 403）。" }));
        }
        if (ok && html) {
          const error = requestError(502, { message: "公网入口返回了网页。请在同一浏览器重新打开工作台地址，若看到 Visit Share，先确认访问。" });
          error.requiresConfirmation = true;
          return reject(error);
        }
      }
      if (ok && response) resolve(response);
      else if (ok) reject(requestError(502, { message: "没有收到工作台的上传确认。" }));
      else reject(requestError(xhr.status, xhr.response));
    };
    const abort = () => xhr.abort();
    xhr.onerror = () => reject(requestError(0, { message: "上传连接中断。" }));
    xhr.onabort = () => reject(signal?.aborted ? paused() : requestError(0, { message: "上传连接中断。" }));
    xhr.ontimeout = () => reject(requestError(408, { message: "上传连接等待超时。" }));
    xhr.onloadend = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    try { xhr.send(blob ?? (data ? JSON.stringify(data) : null)); }
    catch (error) { signal?.removeEventListener("abort", abort); reject(error); }
  });
}

export function createResumableUploader() {
  const records = new Map();
  const liveFiles = new Map();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(recordPrefix)) continue;
      try {
        const entry = JSON.parse(localStorage.getItem(key));
        if (entry?.id && key === recordPrefix + entry.id) records.set(entry.id, entry);
      } catch { /* Ignore an invalid local entry. */ }
    }
  } catch { /* The current page can still resume with in-memory state. */ }

  function remember(entry) {
    records.set(entry.id, entry);
    try { localStorage.setItem(recordPrefix + entry.id, JSON.stringify(entry)); }
    catch { /* Keep the entry in memory when browser storage is unavailable. */ }
  }

  async function forget(entry) {
    records.delete(entry.id);
    liveFiles.delete(entry.id);
    try { localStorage.removeItem(recordPrefix + entry.id); } catch {}
    if (entry.cached) await compressedFileCache("delete", entry.id).catch(() => {});
    if (entry.temporary && temporaryName.test(entry.temporary)) {
      try {
        const latest = await compressedFileCache("get", latestCompressedKey);
        if (latest?.temporary !== entry.temporary) {
          await (await navigator.storage.getDirectory()).removeEntry(entry.temporary);
        }
      } catch { /* Leave cleanup to the compression worker when storage cannot be checked. */ }
    }
  }

  function recent() {
    return [...records.values()].sort((left, right) => right.updatedAt - left.updatedAt)[0];
  }

  function canRead(entry) {
    return liveFiles.has(entry.id) || entry.cached || entry.temporary;
  }

  async function fileFor(entry) {
    if (liveFiles.has(entry.id)) return liveFiles.get(entry.id);
    try {
      if (entry.temporary && temporaryName.test(entry.temporary)) {
        return await temporaryFile(entry.temporary, entry.name);
      }
      if (entry.cached) {
        const cached = await compressedFileCache("get", entry.id);
        if (cached) return new File([cached], entry.name, { type: cached.type });
      }
    } catch { /* A cleared browser cache can be recovered by selecting the same file. */ }
  }

  async function rememberCompressed({ file, temporary }, { replace = true } = {}) {
    const stored = temporary && temporaryName.test(temporary)
      ? { temporary } : { blob: file.slice(0, file.size, file.type) };
    await compressedFileCache(replace ? "put" : "add", latestCompressedKey, {
      ...stored, name: file.name, size: file.size, savedAt: Date.now(),
    });
  }

  async function loadCompressed() {
    try {
      const saved = await compressedFileCache("get", latestCompressedKey);
      if (saved && saved.savedAt + retentionMs > Date.now()) {
        const file = saved.temporary && temporaryName.test(saved.temporary)
          ? await temporaryFile(saved.temporary, saved.name)
          : saved.blob && new File([saved.blob], saved.name, { type: saved.blob.type });
        if (file?.size === saved.size) return { file, temporary: saved.temporary };
      }
    } catch { /* Existing resumable uploads may still have a readable local file. */ }
    const entry = recent();
    const file = entry?.compressed && await fileFor(entry);
    if (file) {
      const result = { file, temporary: entry.temporary };
      // A resumed upload can complete before a new compression creates a result.
      await rememberCompressed(result, { replace: false }).catch(() => {});
      return result;
    }
  }

  async function verifyPrefix(file, state, trusted, onStatus, signal) {
    if (state.offset <= trusted) return;
    onStatus("正在核对已上传的视频…");
    for (let offset = trusted; offset < state.offset; offset += state.chunk_size) {
      if (signal?.aborted) throw paused();
      const expected = state.checksums[offset / state.chunk_size];
      if (await checksum(file.slice(offset, Math.min(offset + state.chunk_size, file.size))) !== expected) {
        throw requestError(422, { message: "这份文件与已上传的数据不同，请选择原来的文件。" });
      }
    }
  }

  async function upload(file, { entry, compressed, temporary, onOffset, onProgress, onStatus, signal }) {
    const key = await fingerprint(file);
    if (entry && entry.fingerprint !== key) {
      throw requestError(422, { message: "请选择原来上传的同一份视频。" });
    }
    entry ??= [...records.values()].find(item => item.fingerprint === key);
    if (!entry) {
      entry = { id: id(), name: file.name, size: file.size, fingerprint: key, offset: 0, updatedAt: Date.now(), compressed };
      if (temporary && temporaryName.test(temporary)) entry.temporary = temporary;
      else if (compressed) {
        onStatus("正在保留压缩文件…");
        try {
          await compressedFileCache("put", entry.id, file.slice(0, file.size, file.type));
          entry.cached = true;
        } catch { /* Same-page retry can still use the encoded File. */ }
      }
      remember(entry);
      liveFiles.set(entry.id, file);
    }
    let trusted = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const state = await request("", { data: { id: entry.id, name: entry.name, size: entry.size }, signal });
        if (!state.task) {
          await verifyPrefix(file, state, trusted, onStatus, signal);
          liveFiles.set(entry.id, file);
          trusted = state.offset;
          onOffset(trusted);
          while (trusted < file.size) {
            const offset = trusted;
            const blob = file.slice(offset, offset + state.chunk_size);
            const next = await request("/" + entry.id + "?offset=" + offset, { blob, signal,
              onProgress: loaded => onProgress(offset + loaded) });
            trusted = next.offset;
            if (trusted !== offset + blob.size) throw requestError(502, { message: "无法核对上传位置。" });
            entry.offset = trusted;
            entry.updatedAt = Date.now();
            remember(entry);
          }
          onStatus("等待电脑确认…");
          const done = await request("/" + entry.id + "/complete", { post: true, signal });
          if (!done.task?.task_id) throw requestError(502, { message: "没有收到工作台的任务确认。" });
        }
        await forget(entry);
        return;
      } catch (error) {
        if ([400, 413, 415].includes(error.status)) await forget(entry);
        if (error.status === 404 && entry.updatedAt + retentionMs <= Date.now()) {
          await forget(entry);
          throw requestError(410, { message: "续传记录已过期，请重新上传。" });
        }
        const retry = [0, 408, 409, 429].includes(error.status) || error.status >= 500;
        if (!retry || error.requiresConfirmation || attempt >= 2 || (navigator.onLine === false && error.status === 0)) throw error;
        onStatus("连接中断，正在重新核对上传进度…");
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
      }
    }
  }

  async function recover(entry) {
    try {
      const state = await request("/" + entry.id);
      if (state.task?.task_id) {
        await forget(entry);
        return true;
      }
      if (state.offset === entry.size) {
        const result = await request("/" + entry.id + "/complete", { post: true });
        if (result.task?.task_id) {
          await forget(entry);
          return true;
        }
      }
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    return false;
  }

  for (const entry of records.values()) {
    if (entry.updatedAt + retentionMs <= Date.now()) void forget(entry);
  }
  return { upload, recent, canRead, fileFor, rememberCompressed, loadCompressed, recover };
}
