import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { extname, join, resolve, win32 } from "node:path";

const types = new Map([
  [".mov", "video/quicktime"], [".mp4", "video/mp4"], [".m4v", "video/mp4"],
  [".3gp", "video/3gpp"], [".webm", "video/webm"], [".mkv", "video/x-matroska"],
  [".avi", "video/x-msvideo"], [".mpg", "video/mpeg"], [".mpeg", "video/mpeg"],
  [".wmv", "video/x-ms-wmv"],
]);

function inputError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export const maxVideoUploadBytes = 4 * 1024 ** 3;

export function videoName(name) {
  if (typeof name !== "string" || !name.trim() || name.length > 4096) {
    throw inputError(400, "请提供视频文件名。");
  }
  const filename = win32.basename(name.normalize("NFC"))
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, "").trim();
  const extension = extname(filename);
  const mediaType = types.get(extension.toLowerCase());
  if (!mediaType) throw inputError(415, "请选择 MOV、MP4、WebM 等支持的视频文件。");
  const stem = filename.slice(0, -extension.length).trim();
  return { title: Array.from(stem).slice(0, 160).join("") || "上传的视频", mediaType };
}

export function validateVideoHeader(header, mediaType) {
  if (header.length < 16) throw inputError(400, "视频文件为空或不完整。");
  if (!matchesContainer(header, mediaType)) throw inputError(415, "文件内容与视频格式不符。");
}

function matchesContainer(header, mediaType) {
  switch (mediaType) {
    case "video/webm":
    case "video/x-matroska":
      return header.subarray(0, 4).toString("hex") === "1a45dfa3";
    case "video/x-msvideo":
      return header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "AVI ";
    case "video/mpeg":
      return ["000001ba", "000001b3"].includes(header.subarray(0, 4).toString("hex"));
    case "video/x-ms-wmv":
      return header.toString("hex") === "3026b2758e66cf11a6d900aa0062ce6c";
    default:
      // A QuickTime recording can begin with a media/free atom, without ftyp.
      return ["ftyp", "moov", "mdat", "wide", "free", "skip", "uuid"].includes(header.toString("latin1", 4, 8));
  }
}

async function publishVideo(partial, root, info, size, id) {
  const localPath = join(root, id);
  try {
    // A hard link publishes a complete file without replacing a concurrent upload.
    await link(partial, localPath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = await lstat(localPath);
    if (!existing.isFile() || existing.size !== size) throw new Error("已存原片与上传内容不一致。");
  }
  return { platform: "upload", id, title: info.title, media_type: info.mediaType, size_bytes: size, localPath };
}

export async function finalizeVideoUpload(partial, directory, name, size) {
  const info = videoName(name);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(partial, { highWaterMark: 512 * 1024 })) {
    if (!bytes) validateVideoHeader(chunk, info.mediaType);
    bytes += chunk.length;
    if (bytes > size) throw new Error("视频暂存大小异常。");
    hash.update(chunk);
  }
  if (bytes !== size) throw new Error("视频暂存不完整。");
  return publishVideo(partial, directory, info, size, hash.digest("hex"));
}

export async function receiveVideo(request, { name, directory, maxBytes = maxVideoUploadBytes, onProgress, beforePublish }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("上传大小上限无效。");
  const { title, mediaType } = videoName(name);
  const headers = request.headers;
  if (headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/octet-stream" ||
      (headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
    throw inputError(415, "请以原始视频文件上传。");
  }
  const declared = headers["content-length"];
  if (declared !== undefined && (typeof declared !== "string" || !/^\d+$/.test(declared))) {
    throw inputError(400, "上传长度无效。");
  }
  const lengthError = () => inputError(413, `视频超过上传大小上限（${maxBytes} 字节）。`);
  if (declared !== undefined && Number(declared) > maxBytes) throw lengthError();

  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const partial = join(root, `.upload-${randomUUID()}.part`);
  const handle = await open(partial, "wx", 0o600);
  const hash = createHash("sha256");
  const header = Buffer.alloc(16);
  let size = 0;
  async function* chunks() {
    // On input errors keep the HTTP socket available for the caller's 4xx reply.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (size + chunk.length > maxBytes) throw lengthError();
      if (size < header.length) {
        header.set(chunk.subarray(0, header.length - size), size);
        if (size + chunk.length >= header.length) validateVideoHeader(header, mediaType);
      }
      size += chunk.length;
      onProgress?.(size);
      hash.update(chunk);
      yield chunk;
    }
  }
  try {
    try {
      await handle.writeFile(chunks());
    } finally {
      await handle.close();
    }
    if (request.complete === false || (declared !== undefined && size !== Number(declared))) {
      throw inputError(400, "视频上传不完整，请重新选择文件。");
    }
    if (size < header.length) throw inputError(400, "视频文件为空或不完整。");
    await beforePublish?.(partial);
    return await publishVideo(partial, root, { title, mediaType }, size, hash.digest("hex"));
  } catch (error) {
    if (request.aborted || ["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE", "ABORT_ERR"].includes(error.code)) {
      throw inputError(400, "视频上传中断，请重新选择文件。");
    }
    throw error;
  } finally {
    await unlink(partial);
  }
}
