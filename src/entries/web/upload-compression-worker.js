import {
  Input, BlobSource, MP4, QTFF, Output, Mp4OutputFormat, BufferTarget, StreamTarget,
  AudioSample, AudioSampleSink, AudioSampleSource, Conversion, canEncodeVideo, canEncodeAudio,
  EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource,
} from "/upload-media-library.js";
import { compressionCache, compressionKey } from "./compression-cache.js";
import { batchSize, runBatches } from "./compression-pipeline.js";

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
  const conversion = await Conversion.init({ input, tracks: "primary", showWarnings: false, ...options });
  check(job);
  if (!conversion.isValid || conversion.discardedTracks.some(t => t.reason !== "discarded_by_user")) {
    throw new Error("该视频的轨道无法安全地压缩，可直接上传。");
  }
  job.conversions.add(conversion);
  return conversion;
}

// Use the same packet copier for ten segments -> one batch and batches -> file.
// Keep only the current input open. Each AAC encoder may add a priming packet
// before time zero. Only the first one belongs on the assembled timeline.
async function* packets(job, video, count, load, boundary) {
  for (let i = 0; i < count; i++) {
    check(job);
    const part = new Input({ source: new BlobSource(await load(i)), formats: [MP4] });
    try {
      const track = video ? await part.getPrimaryVideoTrack() : await part.getPrimaryAudioTrack();
      if (!track) throw new Error("压缩片段没有可用轨道。");
      let config = { decoderConfig: await track.getDecoderConfig() };
      const offset = boundary(i);
      for await (const packet of new EncodedPacketSink(track).packets()) {
        check(job);
        if (!video && i && packet.timestamp < 0) continue;
        const timestamp = offset + packet.timestamp;
        if (i + 1 < count && timestamp >= boundary(i + 1) - 1e-7) continue;
        yield { packet: packet.clone({ timestamp }), config, track };
        config = undefined;
      }
    } finally { part.dispose(); }
  }
}

async function mux(job, output, primary, secondary, original, advance) {
  const streams = [primary, secondary].filter(Boolean);
  try {
    const heads = await Promise.all(streams.map(stream => stream.next()));
    const sources = [];
    for (const head of heads) {
      if (head.done) throw new Error("压缩轨道没有可用数据。");
      const { track } = head.value;
      const codec = await track.getCodec();
      if (track.isVideoTrack()) {
        const source = new EncodedVideoPacketSource(codec);
        output.addVideoTrack(source, { rotation: await track.getRotation(), flip: await track.getFlip() });
        sources.push(source);
      } else {
        const source = new EncodedAudioPacketSource(codec);
        output.addAudioTrack(source);
        sources.push(source);
      }
    }
    await output.start();
    let until = 0;
    while (heads.some(head => !head.done)) {
      check(job);
      const i = heads[0].done || (heads[1]?.value && heads[1].value.packet.timestamp < heads[0].value.packet.timestamp) ? 1 : 0;
      const { packet, config } = heads[i].value;
      if (packet.timestamp >= until) {
        until = packet.timestamp + 1;
        if (original) await original.execute({ until });
        advance(packet.timestamp);
      }
      await sources[i].add(packet, config);
      heads[i] = await streams[i].next();
      if (heads[i].done) sources[i].close();
    }
    if (original) await original.execute();
    await output.finalize();
  } catch (error) {
    await original?.cancel().catch(() => {});
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    await Promise.all(streams.map(stream => stream.return()));
    job.conversions.delete(original);
  }
}

// A browser may return consecutive PCM frames across a gap in an MP4's
// timestamps. AAC has one access unit per packet. Keep the original clock
// for sparse tracks rather than letting later sound move into an earlier trim.
async function sparseAac(job, track, from, to, audio, update) {
  const sink = new EncodedPacketSink(track);
  const query = { metadataOnly: true };
  const frame = await track.getPreRollDuration();
  const first = await sink.getPacket(from, query) ?? await sink.getFirstPacket(query);
  if (!first) throw new Error("原片音轨没有可用数据。");
  const times = [];
  let gap = first.timestamp > from + frame;
  for (let packet = first; packet && packet.timestamp < to; packet = await sink.getNextPacket(packet, query)) {
    check(job);
    if (times.length && packet.timestamp - times.at(-1) > frame * 1.5) gap = true;
    times.push(packet.timestamp);
  }
  if (!gap && times.length && times.at(-1) + frame * 1.5 >= to) return;

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target });
  const source = new AudioSampleSource({ codec: "aac", bitrate: audio.bitrate, transform: {
    numberOfChannels: audio.numberOfChannels, sampleRate: audio.sampleRate, process: audio.process,
  } });
  output.addAudioTrack(source);
  const rate = await track.getSampleRate();
  const channels = await track.getNumberOfChannels();
  const frames = Math.round((to - from) * rate);
  const silence = new Float32Array(channels * rate);
  let written = 0;
  async function write(sample) {
    try {
      check(job);
      sample.setTimestamp(written / rate);
      await source.add(sample);
      written += sample.numberOfFrames;
      update(written / frames);
    } finally { sample.close(); }
  }
  async function pad(until) {
    while (written < until) {
      const data = silence.subarray(0, Math.min(until - written, rate) * channels);
      await write(new AudioSample({ data, format: "f32", sampleRate: rate, numberOfChannels: channels, timestamp: 0 }));
    }
  }
  try {
    await output.start();
    if (times.length) {
      let index = 0;
      const samples = new AudioSampleSink(track).samples(first.timestamp + 1e-6);
      for await (const sample of samples) {
        try {
          if (sample.sampleRate !== rate || sample.numberOfChannels !== channels) {
            throw new Error("音轨参数发生变化，已保留压缩进度。");
          }
          const offset = Math.round((times[index++] - from) * rate);
          const left = Math.max(0, written - offset);
          const right = Math.min(sample.numberOfFrames, frames - offset);
          if (right > left) {
            await pad(offset);
            await write(sample.trim(left, right));
          }
        } finally { sample.close(); }
        if (index === times.length) break;
      }
      if (index !== times.length) throw new Error("原片音频未完整解码，已保留压缩进度。");
    }
    await pad(frames);
    source.close();
    await output.finalize();
    return target.buffer;
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  }
}

async function segmented({ id, job, output, cache, options, video, audio, progress }) {
  const { videoConfig, audioConfig, speed, preferences } = options;
  const isVideo = Boolean(videoConfig);
  const both = isVideo && Boolean(audioConfig);
  const track = isVideo ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
  const end = await track.computeDuration();
  const start = Math.max(0, await input.getFirstTimestamp());
  const duration = (end - start) / speed;
  // These boundaries and the v1 key must match the already saved pieces.
  const seconds = isVideo ? Math.max(1, Math.min(30, Math.floor(128_000_000 / videoConfig.bitrate))) : 25.6;
  const count = Math.max(1, Math.ceil((duration - 0.1) / seconds));
  const total = Math.ceil(count / batchSize);
  const batchTime = i => i * batchSize * seconds;
  const audioTime = i => Math.round(batchTime(i) * audioSampleRate / 1024) * 1024 / audioSampleRate;
  const discard = { discard: true };
  const info = { name: meta.name, size: meta.size, preferences, count };
  const keepPieces = cache.saved.size === count;
  let lastSaved = -1, lastTime = -Infinity, lastStatus, lastValue = 0;
  function report(state) {
    const { saved, fraction, batches, lanes, active } = state;
    const now = performance.now();
    const status = [saved, batches, lanes, active, ...state.details.map(d => [d.batch, d.stage, d.piece])].join("/");
    if (status === lastStatus && now - lastTime < 150) return;
    lastTime = now;
    lastStatus = status;
    lastValue = Math.max(lastValue, fraction);
    if (saved !== lastSaved) {
      self.postMessage({ id, saved, count, offset: lastSaved < 0 ? lastValue : undefined });
      lastSaved = saved;
    }
    progress(lastValue, state);
  }
  async function compress(from, to, picture, update) {
    const target = new BufferTarget();
    const part = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target });
    if (!picture && meta.audioCodec === "aac") {
      const corrected = await sparseAac(job, await input.getPrimaryAudioTrack(), from, to, audio, update);
      if (corrected) return corrected;
    }
    const conversion = await initConversion(job, {
      output: part, tags: {}, trim: { start: from, end: to },
      video: picture ? video((to - from) / speed) : discard,
      audio: picture ? discard : audio,
    });
    try {
      conversion.onProgress = value => { if (!job.canceled) update(value); };
      await conversion.execute();
      check(job);
      return target.buffer;
    } finally { job.conversions.delete(conversion); }
  }

  function encodePiece(index, update) {
    const from = start + index * seconds * speed;
    const to = index === count - 1 ? end : start + (index + 1) * seconds * speed;
    return compress(from, to, isVideo, update);
  }

  let committed = cache.saved.size, completedBatches = cache.merged.size;
  await runBatches({
    count, cache, check: () => check(job), report,
    parallel: !options.serial && (navigator.hardwareConcurrency ?? 4) >= 2,
    async encode(index, update) {
      const bytes = await encodePiece(index, update);
      await cache.save(index, bytes, { ...info, done: ++committed, batches: completedBatches });
    },
    prepareAudio: both ? async (batch, update) => {
      // An audio timeout gets smaller conversions aligned to AAC frames.
      const split = options.repairs?.some(item => item.batch === batch && item.stage === "audio");
      const parts = split ? Math.min(batchSize, count - batch * batchSize) : 1;
      const at = i => audioTime(batch + (split ? i / batchSize : i));
      const blobs = [];
      for (let i = 0; i < parts; i++) {
        const from = start + at(i) * speed;
        const to = batch === total - 1 && i === parts - 1 ? meta.duration : start + at(i + 1) * speed;
        blobs.push(new Blob([await compress(from, to, false, value => update((i + value) / parts))]));
      }
      return packets(job, false, parts, i => blobs[i], i => at(i) - at(0));
    } : undefined,
    async merge(batch, first, limit, sound, update) {
      const chunks = [];
      let offset = 0;
      const target = new StreamTarget(new WritableStream({
        write({ data, position }) {
          if (position !== offset) throw new Error("合成批次写入顺序异常，原片段已保留。");
          chunks.push(new Blob([data]));
          offset += data.byteLength;
        },
      }), { chunked: true, chunkSize: 1024 ** 2 });
      const group = new Output({ format: new Mp4OutputFormat({ fastStart: "fragmented" }), target });
      const repair = options.repairs?.find(item => item.batch === batch && item.stage === "mux");
      let piece = first;
      const main = packets(job, isVideo, limit - first, async i => {
        piece = first + i;
        update(i / (limit - first), piece);
        if (piece !== repair?.piece) return cache.load(piece);
        // Rebuild only the unresponsive piece from the source in memory.
        // The saved set remains available even if this retry fails.
        const bytes = await encodePiece(piece, value => update((i + value) / (limit - first), piece));
        return new Blob([bytes]);
      }, i => i * seconds);
      const length = Math.min(duration - batchTime(batch), batchSize * seconds);
      await mux(job, group, main, sound, null, time => update(Math.min(1, time / length), piece));
      update(1, undefined);
      check(job);
      await cache.saveBatch(batch, new Blob(chunks, { type: "video/mp4" }),
        { ...info, done: committed, batches: ++completedBatches });
    },
  });

  // Unchanged tracks are copied directly from the original file once. This
  // avoids cutting a source GOP or carrying the uncompressed video in storage.
  const original = !both && (!isVideo || meta.channels) ? await initConversion(job, {
    output, composable: true, trim: { start },
    video: isVideo ? discard : {}, audio: isVideo ? {} : discard,
  }) : undefined;
  const main = packets(job, isVideo, total, cache.loadBatch, batchTime);
  const extra = both && packets(job, false, total, cache.loadBatch, audioTime);
  await mux(job, output, main, extra, original, time => {
    const fraction = Math.min(1, time / duration);
    progress(0.9 + 0.1 * fraction, { writing: true, fraction, total });
  });
  progress(1, { finalizing: true });
  return keepPieces;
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
      || !Number.isFinite(fps) || fps < 0 || (fps > 0 && fps < 1) || fps >= meta.frameRate + 0.01) {
      throw new Error("设备无法使用所选分辨率、帧率或视频编码。");
    }
  }
  if (audioConfig) {
    const { mono, bitrate } = audioConfig;
    if (!(mono ? meta.monoOK : meta.audioOK) || ![48_000, 64_000, 96_000, 128_000].includes(bitrate)) {
      throw new Error("此设备暂无法使用所选音频设置。");
    }
    // Some devices advertise AAC support but stop returning encoded audio.
    // A fresh serial worker would otherwise select the same stalled encoder.
    const retryAudio = options.serial && (!videoConfig || options.repairs?.some(item => item.stage === "audio"));
    if ((retryAudio && typeof WebAssembly !== "undefined") || !await aacAvailable(mono ? 1 : meta.channels, bitrate)) {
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
      // At low frame rates, a whole extra final frame can shift the archive duration.
      if (changesSpeed || (fps && fps < 8)) config.process = retimeVideo(speed, fps || meta.frameRate, length);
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
    let cache, keepPieces;
    if (!preview && duration > 30) {
      const key = await compressionKey(sourceFile, [1, fps, speed, videoConfig, audioConfig], () => {
        check(job);
        progress(0);
      });
      cache = await compressionCache(key).catch(() => undefined);
    }
    if (cache) {
      keepPieces = await segmented({ id, job, output, cache, options, video, audio, progress });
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
    return { file, duration, sourceDuration, cacheKey: cache?.key, keepPieces, ...(!keepFile ? {} : { temporary: filename }) };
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
      await Promise.allSettled([...active.conversions].map(conversion => conversion.cancel()));
    }
    return;
  }
  if (active) return self.postMessage({ id, error: "已有本机压缩正在运行。" });
  const job = { conversions: new Set() };
  active = job;
  try {
    const result = operation === "probe" ? await inspect(file, playableCodecs) : await convert(id, options, job);
    if (!job.canceled) self.postMessage({ id, result });
    else self.postMessage({ id, error: "本机压缩已取消。" });
  } catch (error) {
    const canceled = job.canceled;
    job.canceled = true;
    await Promise.allSettled([...job.conversions].map(conversion => conversion.cancel()));
    self.postMessage({ id, error: canceled ? "本机压缩已取消。" : error.message || "本机压缩失败。", name: error.name });
  } finally {
    active = undefined;
  }
};
