import {
  Input, BlobSource, MP4, QTFF, Output, Mp4OutputFormat, BufferTarget, StreamTarget,
  AudioSample, Conversion, canEncodeVideo, canEncodeAudio,
  EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource,
} from "/upload-media-library.js";
import { compressionCache, compressionKey } from "./compression-cache.js";

let input, meta, active, sourceFile;
let aacFallback;
const temporaryPrefix = "workbench-upload-";
const fallbackLimit = 64 * 1024 ** 2;
const audioSampleRate = 48_000;
const videoCodecs = ["avc", "hevc", "av1"];
const aacAvailable = (numberOfChannels, bitrate) => canEncodeAudio("aac", {
  numberOfChannels, sampleRate: audioSampleRate, bitrate,
});

async function videoSizes(width, height, canDecode, playableCodecs) {
  const shortEdge = Math.min(width, height);
  const even = value => Math.max(2, Math.round(value / 2) * 2);
  const sizes = [{ width, height, limit: 0 }, ...[1080, 720, 540, 480, 360]
    .filter(limit => limit < shortEdge)
    .map(limit => ({ width: even(width * limit / shortEdge), height: even(height * limit / shortEdge), limit }))];
  const candidates = videoCodecs.filter(codec => playableCodecs.includes(codec));
  return Promise.all(sizes.map(async size => {
    const supported = canDecode ? await Promise.all(candidates.map(codec =>
      canEncodeVideo(codec, { width: size.width, height: size.height, bitrate: 400_000 }).catch(() => false))) : [];
    return { ...size, codecs: candidates.filter((_, index) => supported[index]) };
  }));
}

async function inspect(file, playableCodecs) {
  input?.dispose();
  sourceFile = file;
  input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
  const tracks = await input.getTracks();
  const video = await input.getPrimaryVideoTrack();
  const audio = await input.getPrimaryAudioTrack();
  if (!video || tracks.length !== 1 + Number(Boolean(audio))) {
    throw new Error("此文件的轨道需要原文件上传。");
  }
  const [stats, sound, duration, width, height, channels] = await Promise.all([
    video.computePacketStats(100), audio?.computePacketStats(100), input.computeDuration(),
    video.getDisplayWidth(), video.getDisplayHeight(), audio?.getNumberOfChannels(),
  ]);
  if (!(duration > 0)) throw new Error("无法读取视频时长。");
  const audioEncodeRate = channels > 1 ? 128_000 : 64_000;
  const [sizes, audioDecodes, nativeMono, nativeAudio, videoCodec, audioCodec] = await Promise.all([
    video.canDecode().then(ok => videoSizes(width, height, ok, playableCodecs)),
    audio?.canDecode() ?? false,
    channels > 1 ? aacAvailable(1, 64_000) : false,
    channels ? aacAvailable(channels, audioEncodeRate) : false,
    video.getCodec(), audio?.getCodec()
  ]);
  const supportsFallback = typeof WebAssembly !== "undefined";
  meta = {
    duration, width, height, channels: channels ?? 0, frameRate: stats.averagePacketRate || 0,
    videoRate: stats.averageBitrate || file.size * 8 / duration, audioRate: sound?.averageBitrate ?? 0,
    sizes, audioEncodeRate,
    monoOK: channels > 1 && audioDecodes && (nativeMono || supportsFallback),
    audioOK: audioDecodes && (nativeAudio || (channels <= 8 && supportsFallback)),
    videoCodec, audioCodec, name: file.name, size: file.size,
  };
  return meta;
}

function retimeVideo(speed, fps, duration) {
  let nextFrame = 0;
  return sample => {
    const start = sample.timestamp / speed;
    const end = (sample.timestamp + sample.duration) / speed;
    if (!fps) {
      sample.setTimestamp(start);
      sample.setDuration(end - start);
      return sample;
    }
    // Schedule frames on the output clock so the selected FPS applies after changing speed.
    const first = Math.max(nextFrame, Math.ceil(start * fps - 1e-6));
    const endFrame = Math.ceil(Math.min(end, duration) * fps - 1e-6);
    const frames = [];
    for (let frame = first; frame < endFrame; frame++) {
      const timestamp = frame / fps;
      const copy = frames.length ? sample.clone() : sample;
      copy.setTimestamp(timestamp);
      copy.setDuration(Math.min(1 / fps, duration - timestamp));
      frames.push(copy);
    }
    nextFrame = Math.max(nextFrame, endFrame);
    return frames;
  };
}

function retimeAudio(sample, speed) {
  const { sampleRate, numberOfChannels, numberOfFrames } = sample;
  const sourceStart = sample.timestamp * sampleRate;
  // Round on the absolute audio clock so partial frames don't accumulate drift.
  const first = Math.round(sourceStart / speed);
  const length = Math.round((sourceStart + numberOfFrames) / speed) - first;
  if (length <= 0) return null;
  const source = new Float32Array(numberOfFrames * numberOfChannels);
  sample.copyTo(source, { planeIndex: 0, format: "f32" });
  const data = new Float32Array(length * numberOfChannels);
  for (let frame = 0; frame < length; frame++) {
    const position = Math.max(0, Math.min(numberOfFrames - 1, (first + frame) * speed - sourceStart));
    const left = Math.floor(position);
    const right = Math.min(left + 1, numberOfFrames - 1);
    const fraction = position - left;
    for (let channel = 0; channel < numberOfChannels; channel++) {
      const a = source[left * numberOfChannels + channel];
      const b = source[right * numberOfChannels + channel];
      data[frame * numberOfChannels + channel] = a + (b - a) * fraction;
    }
  }
  return new AudioSample({ data, format: "f32", sampleRate, numberOfChannels, timestamp: first / sampleRate });
}

async function storage() {
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    // Clear old outputs, including files left by interrupted compression.
    for await (const handle of root.values()) {
      if (handle.kind !== "file" || !handle.name.startsWith(temporaryPrefix)) continue;
      const file = await handle.getFile().catch(() => null);
      if (file && Date.now() - file.lastModified > 7 * 86_400_000) await root.removeEntry(handle.name).catch(() => {});
    }
    return root;
  } catch {
    return undefined;
  }
}

function check(job) {
  if (job.canceled) throw new Error("本机压缩已取消。");
}

async function initConversion(job, options) {
  check(job);
  job.conversion = await Conversion.init({ input, tracks: "primary", showWarnings: false, ...options });
  check(job);
  if (!job.conversion.isValid || job.conversion.discardedTracks.some(t => t.reason !== "discarded_by_user")) {
    throw new Error("该视频的轨道无法安全地压缩，可直接上传。");
  }
  return job.conversion;
}

// Only segment the track being re-encoded. Keep the other track continuous
// so that AAC priming and original keyframe positions cannot accumulate drift.
async function segmented({ id, job, output, cache, options, video, audio, progress }) {
  const { videoConfig, speed, preferences } = options;
  const isVideo = Boolean(videoConfig);
  const track = isVideo ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
  const end = await track.computeDuration();
  const start = Math.max(0, await input.getFirstTimestamp());
  const duration = (end - start) / speed;
  // Limit the encoded bytes kept in memory per segment. Align audio-only
  // segments to a whole number of 1024-sample AAC packets at 48 kHz.
  const seconds = isVideo ? Math.max(1, Math.min(30, Math.floor(128_000_000 / videoConfig.bitrate))) : 25.6;
  const count = Math.max(1, Math.ceil((duration - 0.1) / seconds));
  const source = isVideo ? new EncodedVideoPacketSource(videoConfig.codec) : new EncodedAudioPacketSource("aac");
  const discard = { discard: true };
  const info = { name: meta.name, size: meta.size, preferences, count };
  const encodingShare = 0.9;
  let done = 0;
  for (let i = 0; i < count && cache.saved.has(i); i++) done++;
  self.postMessage({ id, saved: done, count, offset: encodingShare * done / count });
  for (let index = 0; index < count; index++) {
    check(job);
    if (!cache.saved.has(index)) {
      const from = start + index * seconds * speed;
      const to = index === count - 1 ? end : start + (index + 1) * seconds * speed;
      const target = new BufferTarget();
      const part = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target });
      const conversion = await initConversion(job, {
        output: part, tags: {}, trim: { start: from, end: to },
        video: isVideo ? video((to - from) / speed) : discard,
        audio: isVideo ? discard : audio,
      });
      conversion.onProgress = value => progress(encodingShare * (index + value) / count);
      await conversion.execute();
      check(job);
      await cache.save(index, target.buffer, { ...info, done: index + 1 });
      self.postMessage({ id, saved: index + 1, count });
    }
    progress(encodingShare * (index + 1) / count);
  }

  // Remux encoded packets without decoding them again. Advance the second
  // track in small steps to keep the muxer's pending data bounded.
  const other = await initConversion(job, {
    output, composable: true, trim: { start },
    video: isVideo ? discard : {}, audio: isVideo ? audio : discard,
  });
  let until = 0;
  try {
    for (let index = 0; index < count; index++) {
      check(job);
      const part = new Input({ source: new BlobSource(await cache.load(index)), formats: [MP4] });
      try {
        const stream = isVideo ? await part.getPrimaryVideoTrack() : await part.getPrimaryAudioTrack();
        if (!stream) throw new Error("压缩片段没有可用轨道。");
        if (!index) {
          if (isVideo) output.addVideoTrack(source, { rotation: await stream.getRotation(), flip: await stream.getFlip() });
          else output.addAudioTrack(source);
          await output.start();
        }
        let config = { decoderConfig: await stream.getDecoderConfig() };
        for await (const packet of new EncodedPacketSink(stream).packets()) {
          check(job);
          // Each AAC encoder can prepend a negative-time priming packet. At
          // later joins it overlaps the previous segment's final packet.
          if (!isVideo && index && packet.timestamp < 0) continue;
          if (packet.timestamp >= seconds && index < count - 1) continue;
          const timestamp = index * seconds + packet.timestamp;
          if (timestamp >= until) {
            until = timestamp + 1;
            if (other.utilizedTracks.length) await other.execute({ until });
            const fraction = Math.min(1, timestamp / duration);
            progress(encodingShare + (1 - encodingShare) * fraction,
              { segment: index + 1, count, fraction });
          }
          await source.add(packet.clone({ timestamp }), config);
          config = undefined;
        }
      } finally { part.dispose(); }
    }
    source.close();
    if (other.utilizedTracks.length) await other.execute();
    progress(1, { finalizing: true });
    await output.finalize();
    progress(1);
  } catch (error) {
    await other.cancel().catch(() => {});
    await output.cancel().catch(() => {});
    throw error;
  }
}

async function convert(id, options, job) {
  const { fps, speed, videoConfig, audioConfig, start, preview } = options;
  if (!input || !meta || (!videoConfig && !audioConfig)) throw new Error("请至少选择一项压缩设置。");
  if (![0.75, 1, 1.25, 1.5, 1.75, 2].includes(speed)) throw new Error("请选择支持的倍速。");
  const changesSpeed = speed !== 1;
  if (videoConfig) {
    const { width, height, codec, bitrate } = videoConfig;
    const size = meta.sizes.find(size => size.width === width && size.height === height);
    if (!size?.codecs.includes(codec) || !Number.isFinite(bitrate) || bitrate <= 0
      || !Number.isFinite(fps) || fps < 0 || fps >= meta.frameRate + 0.01) {
      throw new Error("设备无法使用所选分辨率、帧率或视频编码。");
    }
  }
  if (audioConfig) {
    const { mono, bitrate } = audioConfig;
    if (!(mono ? meta.monoOK : meta.audioOK) || ![48_000, 64_000, 96_000, 128_000].includes(bitrate)) {
      throw new Error("此设备暂无法使用所选音频设置。");
    }
    if (!await aacAvailable(mono ? 1 : meta.channels, bitrate)) {
      aacFallback ??= import("/upload-aac-encoder.js").then(({ registerAacEncoder }) => registerAacEncoder());
      await aacFallback;
    }
  }
  if (changesSpeed && (!videoConfig || (meta.channels && !audioConfig))) {
    throw new Error("变速需要同时处理原视频和音频轨道。");
  }
  if ((!videoConfig && !videoCodecs.includes(meta.videoCodec)) ||
    (!audioConfig && meta.channels && meta.audioCodec !== "aac")) {
    throw new Error("原音视频轨道需要直接上传，或选择受支持的压缩设置。");
  }
  let filename, root, access, handle, keepFile = false;
  let target;
  try {
    if (!preview && (root = await storage())) {
      filename = temporaryPrefix + crypto.randomUUID() + ".mp4";
      handle = await root.getFileHandle(filename, { create: true });
      if (handle.createSyncAccessHandle) {
        access = await handle.createSyncAccessHandle();
        target = new StreamTarget(new WritableStream({
          write({ data, position }) {
            if (access.write(data, { at: position }) !== data.byteLength) throw new Error("暂存空间不足。");
          }
        }), { chunked: true, chunkSize: 1024 ** 2 });
      } else if (handle.createWritable) {
        target = new StreamTarget(await handle.createWritable(), { chunked: true, chunkSize: 1024 ** 2 });
      }
    }
    if (!target) {
      if (!preview && meta.size > fallbackLimit) throw new Error("暂存空间不可用，长视频可选择直接上传。");
      target = new BufferTarget();
    }
    const end = preview ? Math.min(meta.duration, start + 10) : undefined;
    const sourceDuration = preview ? end - start : meta.duration;
    const duration = sourceDuration / speed;
    function video(length) {
      if (!videoConfig) return {};
      const config = {
        codec: videoConfig.codec, bitrate: videoConfig.bitrate, forceTranscode: true,
        ...(videoConfig.width !== meta.width || videoConfig.height !== meta.height
          ? { width: videoConfig.width, height: videoConfig.height, fit: "contain" } : {}),
      };
      if (changesSpeed) config.process = retimeVideo(speed, fps || meta.frameRate, length);
      else if (fps) config.frameRate = fps;
      return config;
    }
    const audio = audioConfig ? {
      codec: "aac", bitrate: audioConfig.bitrate, sampleRate: audioSampleRate,
      numberOfChannels: audioConfig.mono ? 1 : meta.channels, forceTranscode: true,
      ...(changesSpeed ? { process: sample => retimeAudio(sample, speed) } : {}),
    } : {};
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target });
    const progress = (value, merge) => self.postMessage({ id, progress: value, merge });
    let cache;
    if (!preview && duration > 30) {
      const key = await compressionKey(sourceFile, [1, fps, speed, videoConfig, audioConfig], () => {
        check(job);
        progress(0);
      });
      cache = await compressionCache(key).catch(() => undefined);
    }
    if (cache) {
      await segmented({ id, job, output, cache, options, video, audio, progress });
    } else {
      if (!preview) self.postMessage({ id, saved: 0, count: 0 });
      const conversion = await initConversion(job, {
        output, tags: {}, video: video(duration), audio,
        ...(preview ? { trim: { start, end } } : {}),
      });
      conversion.onProgress = value => progress(value);
      await conversion.execute();
    }
    check(job);
    if (access) {
      access.flush();
      access.close();
      access = undefined;
    }
    const name = meta.name.replace(/\.[^.]+$/u, "") + "-预压缩.mp4";
    const bytes = target instanceof BufferTarget ? target.buffer : await handle.getFile();
    if (!bytes) throw new Error("本机压缩未生成文件。");
    const file = new File([bytes], name, { type: "video/mp4" });
    if (!file.size) throw new Error("本机压缩未生成文件。");
    keepFile = target instanceof StreamTarget;
    return { file, duration, sourceDuration, cacheKey: cache?.key, ...(!keepFile ? {} : { temporary: filename }) };
  } finally {
    if (access) access.close();
    if (filename && !keepFile) await root.removeEntry(filename).catch(() => {});
  }
}

self.onmessage = async ({ data }) => {
  const { id, operation, options, file, playableCodecs } = data;
  if (operation === "cancel") {
    if (active) {
      active.canceled = true;
      await active.conversion?.cancel().catch(() => {});
    }
    return;
  }
  if (active) return self.postMessage({ id, error: "已有本机压缩正在运行。" });
  const job = {};
  active = job;
  try {
    const result = operation === "probe" ? await inspect(file, playableCodecs) : await convert(id, options, job);
    if (!job.canceled) self.postMessage({ id, result });
    else self.postMessage({ id, error: "本机压缩已取消。" });
  } catch (error) {
    self.postMessage({ id, error: job.canceled ? "本机压缩已取消。" : error.message || "本机压缩失败。", name: error.name });
  } finally {
    active = undefined;
  }
};
