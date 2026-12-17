import { renameSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { dayMs, isUploadId } from "./upload-media-store.mjs";

async function available(file) {
  const info = await stat(file).catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  return info?.isFile() && info.size > 0 ? info : null;
}

export function createUploadArchive({ index, dataDirectory, makeRendition, now = Date.now }) {
  const incoming = join(dataDirectory, "uploads");
  const archive = join(dataDirectory, "video-archive");
  const original = id => join(incoming, id);
  const rendition = id => join(archive, id + ".mp4");
  const cutFile = id => join(archive, id + ".cut.mp4");
  async function makeCut(source, cuts, signal) {
    if (!cuts.length || !isUploadId(source.id)) return;
    const input = await getPlayback(source);
    if (!input) return;
    const temp = join(archive, source.id + "." + crypto.randomUUID() + ".cut.tmp.mp4");
    await mkdir(archive, { recursive: true });
    try {
      const { size, duration } = await makeRendition(input.path, temp, { signal, cuts });
      signal.throwIfAborted();
      if (!(duration > 0 && size > 0)) throw new Error("精剪成片不可用。");
      renameSync(temp, cutFile(source.id));
      return { ranges: cuts, size, duration };
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function getCut(id, cut) {
    if (!isUploadId(id) || !cut?.size) return null;
    const path = cutFile(id);
    return (await available(path))?.size === cut.size ? { path, type: "video/mp4" } : null;
  }

  let current;
  let currentId;
  let controller;
  let closed = false;

  async function run(id, token, signal) {
    const output = join(archive, id + "." + token + ".tmp.mp4");
    const heartbeat = setInterval(() => {
      try {
        if (!index.renew(id, token, now())) controller?.abort(new Error("录播归档已由另一进程接管。"));
      } catch (error) { controller?.abort(error); }
    }, 20_000).unref();
    try {
      await mkdir(archive, { recursive: true });
      const info = await makeRendition(original(id), output, { signal });
      signal.throwIfAborted();
      if (!Number.isSafeInteger(info.size) || info.size <= 0 || !["full", "pip"].includes(info.mode)) {
        throw new Error("录播归档文件的校验结果无效。");
      }
      index.finish(id, token, now(), info, () => renameSync(output, rendition(id)));
    } catch (error) {
      if (!signal.aborted) {
        index.fail(id, token, String(error.message || error).replace(/https?:\/\/\S+/gu, "[地址]").slice(0, 350));
      }
    } finally {
      clearInterval(heartbeat);
      await rm(output, { force: true });
    }
  }

  function processNext() {
    if (closed || current) return current;
    const id = index.next(now());
    const token = id && index.claim(id, now());
    if (!token) return;
    controller = new AbortController();
    currentId = id;
    current = run(id, token, controller.signal).finally(() => {
      current = undefined;
      currentId = undefined;
      controller = undefined;
    });
    return current;
  }

  async function listOriginals() {
    const entries = await readdir(incoming, { withFileTypes: true }).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    return entries.filter(entry => entry.isFile() && isUploadId(entry.name)).map(entry => entry.name);
  }

  async function getPlayback(source) {
    if (!isUploadId(source.id)) return null;
    const record = index.get(source.id);
    if (record?.state === "ready") {
      const file = rendition(source.id);
      if ((await available(file))?.size === record.size_bytes) return { path: file, type: "video/mp4" };
    }
    const file = original(source.id);
    return await available(file) ? { path: file, type: source.media_type } : null;
  }

  async function prune() {
    const time = now();
    const cutoff = time - index.settings().retention_days * dayMs;
    for (const { id } of index.originalsDue(cutoff)) {
      if ((await available(rendition(id)))?.size !== index.get(id)?.size_bytes) continue;
      await rm(original(id), { force: true });
      index.originalDeleted(id, time);
    }
    const files = await readdir(archive).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const filename of files) {
      // Summary leases are separate from archival leases. Leave active edits alone.
      if (/^[a-f0-9]{64}\.[a-f0-9-]{36}\.cut\.tmp\.mp4(?:\.filters)?$/u.test(filename)) {
        const path = join(archive, filename);
        if ((await available(path))?.mtimeMs < time - dayMs) await rm(path, { force: true });
        continue;
      }
      const temporary = /^([a-f0-9]{64})\.([a-f0-9-]{36})\.tmp\.mp4$/u.exec(filename);
      if (!temporary) continue;
      const job = index.get(temporary[1]);
      if (job?.lease_token === temporary[2] && job.lease_until > time) continue;
      await rm(join(archive, filename), { force: true });
    }
  }

  return {
    processNext, getPlayback, makeCut, getCut, listOriginals, prune,
    register: index.register,
    retry: index.retry,
    cancel(id) {
      index.cancel(id);
      if (currentId === id) controller?.abort();
    },
    view(id) {
      const row = index.get(id);
      return row && {
        state: row.state, ...(row.error ? { error: row.error } : {}),
        ...(row.mode ? { mode: row.mode, size_bytes: row.size_bytes, original_deleted: row.original_deleted_at !== null } : {}),
      };
    },
    async close() {
      closed = true;
      controller?.abort();
      await current;
    },
  };
}
