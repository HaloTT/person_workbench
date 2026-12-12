import { spawn } from "node:child_process";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const sampleRate = 16000;
const maxAudioSeconds = 2 * 60 * 60;

// One local Python process loads the two models once per video. Segment starts
// are VAD sample positions in the complete audio track, including silences.
const recognizeSpeech = String.raw`
import json
import re
import sys
import wave

try:
    import numpy as np
    import sherpa_onnx
except ImportError:
    sys.exit(78)

audio_file, model, tokens, vad_model = sys.argv[1:]
rate = 16000
recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=model, tokens=tokens, num_threads=4, language="auto", use_itn=True,
)
config = sherpa_onnx.VadModelConfig()
config.sample_rate = rate
config.silero_vad.model = vad_model
config.silero_vad.min_silence_duration = 0.55
config.silero_vad.max_speech_duration = 18
detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)

segments = []
with wave.open(audio_file, "rb") as audio:
    frames = audio.getnframes()
    while True:
        data = audio.readframes(config.silero_vad.window_size)
        if data:
            samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
            detector.accept_waveform(samples)
        else:
            detector.flush()
        while not detector.empty():
            speech = detector.front
            start = speech.start / rate
            waveform = speech.samples
            end = min(frames, speech.start + len(waveform)) / rate
            stream = recognizer.create_stream()
            stream.accept_waveform(rate, waveform)
            recognizer.decode_stream(stream)
            text = re.sub(r"<\|[^|]*\|>", "", stream.result.text).strip()
            if text and end > start:
                segments.append(dict(start=start, end=end, text=text))
            detector.pop()
        if not data:
            break

json.dump(segments, sys.stdout, ensure_ascii=True)
`;

export function validTranscript(rows, duration) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const transcript = [];
  for (const row of rows) {
    if (!row || !Number.isFinite(row.start) || !Number.isFinite(row.end) ||
        row.start < 0 || row.end <= row.start || row.start < (transcript.at(-1)?.start ?? 0) ||
        typeof row.text !== "string" || !row.text.trim()) return null;
    // Allow sub-frame rounding at the end of platform-provided captions.
    const end = duration > 0 ? Math.min(row.end, duration) : row.end;
    if (row.end - end > 0.1 || end <= row.start) return null;
    transcript.push({ start: row.start, end, text: row.text.trim() });
  }
  return transcript;
}

// Wait for 'close' even on timeout or cancellation, so no subprocess can
// still hold the temporary audio open when cleanup starts.
async function runTool(executable, args, { signal, timeout, label, outputLimit = 0 }) {
  signal?.throwIfAborted();
  const child = spawn(executable, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const output = [];
  let bytes = 0;
  let failure;
  function stop(error) {
    failure ??= error;
    child.kill("SIGKILL");
  }
  const onAbort = () => stop(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop(new Error(`${label}超时。`)), timeout);
  child.stdout.on("data", chunk => {
    bytes += chunk.length;
    if (bytes > outputLimit) stop(new Error(`${label}输出超出限制。`));
    else output.push(chunk);
  });
  child.once("error", error => {
    failure ??= new Error(`无法启动${label}（${error.code ?? "启动失败"}），请检查可执行文件路径。`);
  });
  try {
    const code = await new Promise(resolve => child.once("close", resolve));
    if (failure) throw failure;
    if (code === 78 && label.includes("Sherpa")) {
      throw new Error("WORKBENCH_ASR_PYTHON 指定的本机 Python 无法载入 numpy 或 sherpa_onnx，请检查已安装的运行环境。");
    }
    if (code !== 0) throw new Error(`${label}失败（退出码 ${code}）。`);
    return Buffer.concat(output).toString("utf8");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function transcribeVideo(source, { signal } = {}) {
  signal?.throwIfAborted();
  const duration = source?.duration_seconds;
  const provided = validTranscript(source?.transcript, duration);
  if (provided) return provided;

  let input;
  if (source?.localPath !== undefined) {
    const path = source.localPath;
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") ||
        /^[\\/]{2}/.test(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) {
      throw new Error("本机原片需要本地文件的绝对路径。");
    }
    if (!(await stat(path)).isFile()) throw new Error("本机原片需要是普通文件。");
    // Uploaded containers can be untrusted. Exclude playlist/concat demuxers and network protocols.
    input = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,mpeg,mpegvideo,asf", "-i", path];
  } else {
    const url = URL.canParse(source?.mediaUrl) ? new URL(source.mediaUrl) : null;
    if (url?.protocol !== "https:" || url.username || url.password) {
      throw new Error("没有可用的带时间码字幕、本机原片或 HTTPS 音视频源。");
    }
    input = ["-protocol_whitelist", "https,tls,tcp,httpproxy", "-rw_timeout", "20000000", "-tls_verify", "1", "-i", url.href];
  }
  if (duration > maxAudioSeconds) throw new Error("本机转写目前支持最长 2 小时的原作。");

  const modelDir = process.env.WORKBENCH_SENSEVOICE_DIR;
  const vadModel = process.env.WORKBENCH_VAD_MODEL;
  if (!modelDir || !vadModel) {
    throw new Error("本机转写需要设置 WORKBENCH_SENSEVOICE_DIR 和 WORKBENCH_VAD_MODEL。");
  }
  const model = join(modelDir, "model.int8.onnx");
  const tokens = join(modelDir, "tokens.txt");
  try {
    await Promise.all([model, tokens, vadModel].map(file => access(file)));
  } catch {
    throw new Error("找不到 SenseVoice 模型 model.int8.onnx、tokens.txt 或 Silero VAD 模型，请检查本机转写配置。");
  }

  const directory = await mkdtemp(join(tmpdir(), "workbench-transcription-"));
  const audio = join(directory, "speech.wav");
  try {
    await runTool(process.env.WORKBENCH_FFMPEG || "ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      ...input, "-map", "0:a:0", "-vn",
      "-t", String(maxAudioSeconds + 1), "-af", "aresample=async=1:first_pts=0",
      "-ac", "1", "-ar", String(sampleRate), "-map_metadata", "-1", "-c:a", "pcm_s16le", audio,
    ], { signal, timeout: 10 * 60_000, label: "FFmpeg 读取原作音轨" });
    // Mono signed 16-bit PCM plus the bounded WAV header written by FFmpeg.
    if ((await stat(audio)).size > maxAudioSeconds * sampleRate * 2 + 4096) {
      throw new Error("本机转写目前支持最长 2 小时的原作。");
    }
    const output = await runTool(process.env.WORKBENCH_ASR_PYTHON || "python", [
      "-B", "-I", "-c", recognizeSpeech, audio, model, tokens, vadModel,
    ], { signal, timeout: 30 * 60_000, label: "本机 Sherpa-ONNX 语音识别", outputLimit: 8 * 1024 * 1024 });
    const transcript = validTranscript(JSON.parse(output), duration);
    if (!transcript) throw new Error("没有识别到可用的带时间码语音，请检查原作音轨或提供字幕。");
    return transcript;
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
