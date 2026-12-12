import { join } from "node:path";
import { checkRecording } from "../submissions/video-recovery.mjs";
import { createFavoritePreviews } from "./favorite-previews.mjs";
import { receiveVideo } from "./video-upload.mjs";

async function recordingDuration(file) {
  const { FilePathSource, Input, MP4, QTFF, MATROSKA, WEBM } = await import("mediabunny");
  const input = new Input({ source: new FilePathSource(file), formats: [MP4, QTFF, WEBM, MATROSKA] });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error();
    return await input.computeDuration([video], { skipLiveWait: true });
  } catch {
    throw new Error("无法读取录播画面或时长，请使用完整的 MP4、MOV、WebM 或 MKV 文件。");
  } finally { input.dispose(); }
}

export function createVideoBatchRoutes({ discovery, favorites, dataDirectory, maxBytes, jsonBody, json, upload }) {
  const previews = createFavoritePreviews(discovery, favorites);

  async function recording(req, url, id, item) {
    let timeline;
    try { timeline = JSON.parse(decodeURIComponent(req.headers["x-workbench-timeline"])); }
    catch { throw new Error("请先核对录播与原作的时间轴。"); }
    const duration = discovery.recordingDuration(id, item, timeline);
    let actual;
    const source = await receiveVideo(req, {
      name: url.searchParams.get("name"), directory: join(dataDirectory, "uploads"), maxBytes,
      async beforePublish(file) {
        actual = await recordingDuration(file);
        checkRecording(duration, actual);
        discovery.recordingDuration(id, item, timeline);
      }
    });
    const { platform, title, id: hash, media_type, size_bytes } = source;
    return discovery.recover(id, item, { ...timeline, recording: {
      platform, title, id: hash, media_type, size_bytes, duration_seconds: actual
    } });
  }

  async function handle(req, res, url) {
    const { pathname } = url;
    if (req.method === "GET" && pathname === "/api/favorite-batches") {
      const before = url.searchParams.get("before");
      json(res, discovery.listBatches(before === null ? undefined : Number(before)));
      return true;
    }
    if (req.method !== "POST") return false;
    const favorite = /^\/api\/favorite-batches\/(preview|confirm|more|cancel|submit)$/u.exec(pathname);
    if (favorite) {
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("请从工作台预览收藏。");
      const input = await jsonBody(req);
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("请从工作台预览收藏。");
      const action = favorite[1];
      const result = action === "preview" ? await previews.preview(input) : await previews[action](input?.preview, input?.ids);
      json(res, result, action === "submit" ? 202 : 200);
      return true;
    }
    const match = /^\/api\/video-discoveries\/(\d{1,14})\/items\/(\d{1,3})\/(retry|subtitles|recording)$/u.exec(pathname);
    if (!match) return false;
    const [, rawId, rawItem, action] = match;
    const id = Number(rawId), item = Number(rawItem);
    if (action === "recording") {
      await upload(res, async () => json(res, await recording(req, url, id, item), 202));
    } else if (action === "subtitles") {
      const input = await jsonBody(req, 2 * 1024 * 1024);
      const { original, confirmed, duration_seconds, subtitles } = input ?? {};
      json(res, discovery.recover(id, item, { original, confirmed, duration_seconds, subtitles }), 202);
    } else json(res, discovery.recover(id, item), 202);
    return true;
  }
  return { handle, close: previews.close };
}
