import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { finalizeVideoUpload, maxVideoUploadBytes, validateVideoHeader, videoName } from "./video-upload.mjs";

export const uploadChunkBytes = 2 * 1024 ** 2;
export const resumableUploadId = /^[a-f0-9]{32}$/u;
const retentionMs = 7 * 24 * 60 * 60 * 1000;

function error(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function createResumableVideoUploads({ directory, maxBytes = maxVideoUploadBytes, submit }) {
  const sessions = join(directory, ".resumable");
  const locked = new Set();

  function paths(id) {
    if (typeof id !== "string" || !resumableUploadId.test(id)) throw error(400, "续传编号无效。");
    const folder = join(sessions, id);
    return { folder, state: join(folder, "state.json"), video: join(folder, "video.part") };
  }

  async function exclusive(id, action) {
    const files = paths(id);
    if (locked.has(id)) throw error(409, "正在确认上一块视频数据。");
    locked.add(id);
    try { return await action(files); }
    finally { locked.delete(id); }
  }

  async function load(file) {
    try { return JSON.parse(await readFile(file, "utf8")); }
    catch (failure) {
      if (failure.code !== "ENOENT") throw failure;
      return null;
    }
  }

  async function existing(file) {
    const state = await load(file);
    if (!state || Date.now() - state.updatedAt >= retentionMs) {
      throw error(404, "找不到续传记录，可能已超过 7 天。");
    }
    return state;
  }

  async function save(file, state) {
    state.updatedAt = Date.now();
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  function view(state, withChecksums = false) {
    return { offset: state.offset, chunk_size: uploadChunkBytes, task: state.task,
      ...(withChecksums ? { checksums: state.checksums } : {}) };
  }

  return {
    async create(input) {
      const { id, name, size } = input ?? {};
      const { mediaType } = videoName(name);
      if (!Number.isSafeInteger(size) || size < 16) throw error(400, "视频文件为空或不完整。");
      if (size > maxBytes) throw error(413, "视频超过上传大小上限。");
      return exclusive(id, async files => {
        const state = await load(files.state);
        if (state) {
          if (state.name !== name || state.size !== size) throw error(409, "请选择原来上传的文件。");
          return view(await existing(files.state), true);
        }
        await mkdir(files.folder, { recursive: true });
        const handle = await open(files.video, "w", 0o600);
        await handle.close();
        const created = { name, mediaType, size, offset: 0, checksums: [] };
        await save(files.state, created);
        return view(created, true);
      });
    },

    async status(id) {
      return view(await existing(paths(id).state), true);
    },

    append(id, offset, bytes) {
      return exclusive(id, async files => {
        const state = await existing(files.state);
        if (offset !== state.offset || state.task) throw error(409, "需要重新核对上传进度。");
        if (!bytes.length || bytes.length !== Math.min(uploadChunkBytes, state.size - offset)) {
          throw error(400, "这块视频数据不完整，请重试。");
        }
        if (!offset) validateVideoHeader(bytes, state.mediaType);
        const handle = await open(files.video, "r+");
        try {
          if ((await handle.stat()).size < offset) throw new Error("已确认的视频数据不完整。");
          // Discard bytes left by a process that stopped before committing its new offset.
          await handle.truncate(offset);
          let written = 0;
          while (written < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written);
            if (!bytesWritten) throw new Error("无法保存这块视频数据。");
            written += bytesWritten;
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        state.offset += bytes.length;
        state.checksums.push(crc32(bytes));
        await save(files.state, state);
        return view(state);
      });
    },

    finish(id) {
      return exclusive(id, async files => {
        const state = await existing(files.state);
        if (!state.task) {
          if (state.offset !== state.size) throw error(409, "视频数据还未全部接收。");
          state.task = await submit(await finalizeVideoUpload(files.video, directory, state.name, state.size));
          await save(files.state, state);
        }
        await rm(files.video, { force: true });
        return view(state);
      });
    },

    async prune() {
      const entries = await readdir(sessions, { withFileTypes: true }).catch(failure => {
        if (failure.code !== "ENOENT") throw failure;
        return [];
      });
      for (const entry of entries) {
        if (!entry.isDirectory() || !resumableUploadId.test(entry.name) || locked.has(entry.name)) continue;
        await exclusive(entry.name, async files => {
          const state = await load(files.state);
          const modified = state?.updatedAt ?? (await stat(files.folder)).mtimeMs;
          if (Date.now() - modified >= retentionMs) await rm(files.folder, { recursive: true, force: true });
        });
      }
    },
  };
}
