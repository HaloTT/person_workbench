import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { extractPublicVideoUrl, publicVideo } from "../../src/submissions/public-video-source.mjs";

export const item = id => ({ id, title: "合成课程 " + id, url: "https://www.douyin.com/video/" + id });
export const event = id => ({ title: item(id).title, original: item(id).url, versions: [{ ...publicVideo(item(id).url), full: true }] });
export const query = "找合成讲师的三个视频并整理成笔记";
export const subtitles = "1\r\n00:00:00,100 --> 00:00:01,200\r\n测试字幕。\r\n";

export async function syntheticWebm(duration, frame = new Uint8Array(16)) {
  const { BufferTarget, EncodedPacket, EncodedVideoPacketSource, Output, WebMOutputFormat } = await import("mediabunny");
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const video = new EncodedVideoPacketSource("vp8");
  output.addVideoTrack(video);
  await output.start();
  for (let i = 0; i < duration; i++) {
    await video.add(new EncodedPacket(frame, "key", i, 1), {
      decoderConfig: { codec: "vp8", codedWidth: 16, codedHeight: 16 }
    });
  }
  await output.finalize();
  return output.target.buffer;
}

export async function finished(service, id) {
  for (let i = 0; i < 500; i++) {
    const result = service.get(id);
    if (result?.status !== "running") return result;
    await delay(25);
  }
  throw new Error("合成任务超时");
}

export async function fixture(t, { failures = ["102", "202"], duration = 2,
  sources = new URL("../../src/", import.meta.url), inMemory = false, enableDiscovery = true, withoutSummary = false } = {}) {
  const { createWebServer } = await import(new URL("entries/web-server.mjs", sources));
  const { openStore } = await import(new URL("submissions/store.mjs", sources));
  const { createWorkbench } = await import(new URL("submissions/workbench.mjs", sources));
  const root = await mkdtemp(join(tmpdir(), "wb-synthetic-batch-"));
  const store = openStore(inMemory ? ":memory:" : join(root, "synthetic.sqlite"));
  const calls = { pages: [], folders: [], sources: [], summaries: [], transcripts: [] };
  const workbench = createWorkbench({
    store, dataDirectory: root, enableDiscovery, extractShareUrl: extractPublicVideoUrl,
    discoverySearch: async () => ({ events: ["101", "102", "103"].map(event), candidates: [] }),
    async resolveSource(url) {
      const source = publicVideo(url);
      calls.sources.push(source.id);
      return { ...source, title: item(source.id).title, duration_seconds: duration };
    },
    async transcribe(source) {
      calls.transcripts.push(source.id);
      if (failures.includes(source.id)) throw new Error("缺少音轨 https://example.test/token");
      return [{ start: 0.1, end: 1.2, text: "合成时间稿。" }];
    },
    summarize: withoutSummary ? undefined : async ({ source, transcript }) => {
      calls.summaries.push(source.id);
      return { title: source.title, summary: "测试摘要", highlights: [
        { start: transcript[0].start, end: transcript[0].end, title: "测试片段", summary: transcript[0].text }
      ] };
    },
  });
  const favorites = {
    async readPage({ maxTime }) {
      calls.pages.push(maxTime);
      return maxTime ? { items: ["202", "203"].map(item), next: null } :
        { items: ["201", "202"].map(item), next: "99" };
    },
    async readFolder(title, { waitForSelection }) {
      calls.folders.push(title);
      await waitForSelection();
      return { title, items: ["201", "202", "203", "204"].map(item) };
    }
  };
  const server = createWebServer({ workbench, dataDirectory: root, favorites });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await workbench.close();
    await rm(root, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = (path, body, headers) => fetch(origin + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  return { workbench, store, discovery: workbench.videoDiscovery, root, calls, failures, origin, post, favorites };
}
