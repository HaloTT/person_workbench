import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { stat, writeFile, rm } from "node:fs/promises";
import { cutFilters } from "./upload-cuts.mjs";

const sampleWidth = 96;
const sampleHeight = 144;
const frameSize = sampleWidth * sampleHeight;
const firstSplitRow = 48;
const lastSplitRow = 83;
const splitRowTolerance = 2;
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

function run(command, args, signal, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const timeout = AbortSignal.timeout(60 * 60_000);
    const child = spawn(command, args, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true
    });
    const parts = [];
    let size = 0;
    let overflow = false;
    let errorText = "";
    child.stdout.on("data", part => {
      size += part.length;
      if (size > limit) {
        overflow = true;
        child.kill();
      } else parts.push(part);
    });
    child.stderr.on("data", part => { errorText = (errorText + part.toString()).slice(-900); });
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0 && !overflow) resolve(Buffer.concat(parts, size));
      else reject(new Error(overflow ? "视频分析输出超过上限。" : errorText.trim() || "本机视频工具执行失败。"));
    });
  });
}

function seam(frame) {
  let best = { y: 0, score: 0 };
  for (let y = firstSplitRow; y <= lastSplitRow; y++) {
    let support = 0;
    for (let x = 4; x < sampleWidth - 4; x++) {
      const above = frame[(y - 2) * sampleWidth + x];
      const below = frame[(y + 1) * sampleWidth + x];
      if (Math.abs(above - below) >= 20) support++;
    }
    if (support > best.score) best = { y, score: support };
  }
  return best;
}

function cornerOccupied(frame, boundary) {
  // The window uses the top edge. A long, high-contrast row there can be a title or subtitle.
  const rows = Math.ceil((sampleHeight - boundary) * 0.18) + 1;
  const left = Math.floor(sampleWidth * 0.825);
  let busyRows = 0;
  for (let y = 2; y <= rows; y++) {
    let edges = 0;
    for (let x = left; x < sampleWidth - 1; x++) {
      if (Math.abs(frame[y * sampleWidth + x] - frame[y * sampleWidth + x + 1]) > 47) edges++;
    }
    if (edges >= 7) busyRows++;
  }
  return busyRows >= 5;
}

export function identifySplitLayout(buffer) {
  const frames = [];
  for (let offset = 0; offset + frameSize <= buffer.length; offset += frameSize) {
    frames.push(buffer.subarray(offset, offset + frameSize));
  }
  if (frames.length < 8) return null;
  const seams = frames.map(seam);
  const middle = median(seams.map(frame => frame.y));
  const support = Array(sampleHeight).fill(0);
  // Count the frames each possible split would keep within the allowed jitter.
  for (const { y, score } of seams) {
    if (score < 57) continue;
    const start = Math.max(firstSplitRow, y - splitRowTolerance);
    const end = Math.min(lastSplitRow, y + splitRowTolerance);
    for (let candidate = start; candidate <= end; candidate++) support[candidate]++;
  }
  let y = middle;
  for (let candidate = firstSplitRow; candidate <= lastSplitRow; candidate++) {
    if (support[candidate] > support[y] ||
        (support[candidate] === support[y] && Math.abs(candidate - middle) < Math.abs(y - middle))) {
      y = candidate;
    }
  }
  if (support[y] < frames.length * 0.82) return null;
  if (frames.filter(frame => cornerOccupied(frame, y)).length > frames.length * 0.12) return null;
  const motion = (a, b, top, bottom) => {
    let sum = 0;
    for (let row = top; row < bottom; row += 3) {
      for (let col = 20; col < 77; col += 3) {
        sum += Math.abs(a[row * sampleWidth + col] - b[row * sampleWidth + col]);
      }
    }
    return sum / (19 * Math.ceil((bottom - top) / 3));
  };
  const top = [], bottom = [];
  for (let i = 1; i < frames.length; i++) {
    top.push(motion(frames[i - 1], frames[i], 18, y - 5));
    bottom.push(motion(frames[i - 1], frames[i], y + 10, sampleHeight - 12));
  }
  if (median(bottom) < Math.max(6, median(top) * 1.7)) return null;
  // Retain a narrow band below the detected edge so slide footnotes stay visible.
  return (y + 2) / sampleHeight;
}

function videoFilter(split) {
  if (!split) return "[0:V:0]scale=2*floor(iw/2):2*floor(ih/2)[video]";
  const boundary = "2*round(ih*" + split + "/2)";
  return [
    "[0:V:0]split[screen][host]",
    "[screen]crop=iw:" + boundary + ":0:0,scale=2*floor(iw/2):-2[base]",
    "[host]crop=iw:ih-" + boundary + ":0:" + boundary
      + ",scale=w='max(2,2*floor(iw/12))':h=-2,pad=iw+4:ih+4:2:2:color=0xb69b65[overlay]",
    "[base][overlay]overlay=x=W-w:y=0[video]",
  ].join(";");
}

export async function makeUploadRendition(input, output, { signal, env = process.env, cuts = [] } = {}) {
  const ffmpeg = env.WORKBENCH_FFMPEG || "ffmpeg";
  const ffprobe = env.WORKBENCH_FFPROBE || (isAbsolute(ffmpeg)
    ? join(dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe") : "ffprobe");
  async function inspect(file) {
    return JSON.parse(await run(ffprobe, ["-v", "error", "-of", "json", "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate:stream_disposition=attached_pic", file], signal));
  }
  const source = await inspect(input);
  const video = source.streams?.find(stream => stream.codec_type === "video" && !stream.disposition?.attached_pic);
  const duration = Number(source.format?.duration);
  if (!video || !(duration > 0)) throw new Error("无法读取录播的画面或时长。");
  let split = null;
  if (video.height >= video.width * 1.3 && duration >= 45) {
    const interval = Math.max(4, duration / 120);
    try {
      const frames = await run(ffmpeg, ["-v", "error", "-nostdin", "-i", input, "-map", "0:V:0", "-an",
        "-vf", "fps=1/" + interval + ",scale=96:144,format=gray", "-frames:v", "120", "-f", "rawvideo", "pipe:1"],
      signal, 120 * frameSize);
      split = identifySplitLayout(frames);
    } catch {
      signal?.throwIfAborted();
    }
  }
  const [frames, seconds] = video.avg_frame_rate?.split("/").map(Number) ?? [];
  const lowRate = frames / seconds < 5;
  const sound = source.streams.filter(stream => stream.codec_type === "audio");
  const audioCodec = !cuts.length && sound.every(stream => stream.codec_name === "aac") ? "copy" : "aac";
  const expected = duration - cuts.reduce((sum, cut) => sum + cut.end - cut.start, 0);
  if (cuts.length && (!sound.length || cuts.at(-1).end > duration || expected < 0.1)) {
    throw new Error("精剪时间范围与录播不符。");
  }
  async function encode(layout) {
    // Preserve the short final packet of a low-FPS H.264 upload. Rounding it
    // to a whole second would make the archive fail the duration check.
    const copyVideo = lowRate && !layout && !cuts.length && video.codec_name === "h264";
    const graph = videoFilter(layout) + (!cuts.length && lowRate ? ";[video]fps=5[converted]" : "");
    const script = output + ".filters";
    const filters = cuts.length
      ? ["-/filter_complex", script] : ["-filter_complex", graph];
    const picture = copyVideo ? ["-map", "0:V:0", "-c:v", "copy"]
      : [...filters, "-map", !cuts.length && lowRate ? "[converted]" : "[video]",
        "-c:v", "libx264", "-preset", "fast", "-crf", "24", "-pix_fmt", "yuv420p"];
    const audio = cuts.length ? sound.flatMap((_, i) => ["-map", "[a" + i + "]"]) : ["-map", "0:a?"];
    try {
      if (cuts.length) await writeFile(script, graph.replace("[video]", "[uncut]") + ";" + cutFilters(cuts, sound));
      await run(ffmpeg, ["-v", "error", "-nostdin", "-y", "-i", input, "-filter_complex_threads", "2",
        ...picture, ...audio, ...(cuts.length ? ["-fps_mode", "vfr"] : []),
        "-map_metadata", "-1", "-map_chapters", "-1", "-c:a", audioCodec, "-movflags", "+faststart", output], signal);
    } finally {
      if (cuts.length) await rm(script, { force: true });
    }
  }
  try {
    await encode(split);
  } catch (error) {
    if (!split || signal?.aborted) throw error;
    split = null;
    await encode(null);
  }
  const result = await inspect(output);
  const time = Number(result.format?.duration);
  const error = Math.abs(time - expected);
  if (!result.streams?.some(stream => stream.codec_type === "video" && stream.codec_name === "h264") ||
    result.streams.filter(stream => stream.codec_type === "audio").length !== sound.length || !Number.isFinite(time) || error > 0.25) {
    throw new Error("归档成片的时长或音视频轨道与上传原片不符。");
  }
  // Decode a frame near the tail as well as validating the container and duration.
  const seek = await run(ffmpeg, ["-v", "error", "-nostdin", "-ss", String(Math.max(0, time - (lowRate ? 1.5 : 0.5))), "-i", output,
    "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=16:16,format=gray", "-f", "rawvideo", "pipe:1"], signal);
  if (seek.length !== 256) throw new Error("无法读取归档成片末段画面。");
  return { size: (await stat(output)).size, ...(cuts.length ? { duration: time } : {}), mode: split ? "pip" : "full" };
}
