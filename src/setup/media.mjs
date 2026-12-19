import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { downloadAsset, install, InstallInterrupted, runTool } from "./download.mjs";

const windows = process.platform === "win32";
const binary = name => windows ? name + ".exe" : name;
const target = process.platform + "_" + process.arch;
const releases = "https://github.com/";
const models = releases + "k2-fsa/sherpa-onnx/releases/download/asr-models/";
const voice = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const vad = "silero_vad.onnx";

// SHA-256 from astral-sh/uv 0.14.0, GyanD/codexffmpeg 9.1 and
// zackees/ffmpeg-bins2 v8.1.2. Install CPU builds in the project only.
const uvBuilds = {
  win32_x64: ["x86_64-pc-windows-msvc", "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"],
  win32_arm64: ["aarch64-pc-windows-msvc", "8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404"],
  darwin_x64: ["x86_64-apple-darwin", "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45"],
  darwin_arm64: ["aarch64-apple-darwin", "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1"],
  linux_x64: ["x86_64-unknown-linux-gnu", "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9"],
  linux_arm64: ["aarch64-unknown-linux-gnu", "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef"],
};
const ffmpegHashes = {
  win32_x64: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
  darwin_x64: "60839c7196d19512e6b1fc9f9f46897a39438e408f4c95c28ebe178d080c038e",
  darwin_arm64: "842ba18551e73f1f7f0e92408b210503fc9a13b88182db2014fd553bce990895",
  linux_x64: "150f20cfa659754115b74c2aa32f0e1aa150d08a14191156875c8efeb5713b29",
  linux_arm64: "a7c8ea67d87f97dcbfcb76bd48b0dadf92ccdad2acb77422e4597ba5e97c9093",
};

async function preparePython(tools, configured) {
  const { directory, log, run } = tools;
  const venv = join(directory, "asr");
  const local = join(venv, windows ? "Scripts" : "bin", binary("python"));
  const python = configured || local;
  const check = () => run(python, ["-B", "-I", "-c", "import numpy, sherpa_onnx"]);
  try { await check(); return python; } catch {
    if (resolve(python) !== local) throw new Error("请修正 WORKBENCH_ASR_PYTHON，或移除此项以自动安装 Python 转录环境。");
  }
  if (!uvBuilds[target]) throw new Error("请在本机安装 Python、sherpa-onnx 和 NumPy，并设置 WORKBENCH_ASR_PYTHON。");
  const [platform, hash] = uvBuilds[target];
  const uv = join(directory, "uv-0.14.0", binary("uv"));
  if (!existsSync(uv)) {
    const asset = "uv-" + platform;
    const url = releases + "astral-sh/uv/releases/download/0.14.0/" + asset + (windows ? ".zip" : ".tar.gz");
    await install(tools, "uv-0.14.0", url, hash, async (file, stage) => {
      const out = join(stage, "bin");
      await mkdir(out);
      await run("tar", ["-xf", file, "-C", out, ...(windows ? ["uv.exe"] : ["--strip-components=1", asset + "/uv"])]);
      return out;
    });
  }
  log("正在准备项目专用的 Python 3.12、Sherpa-ONNX 和 NumPy…");
  const options = { timeout: 15 * 60_000, env: {
    ...process.env, UV_PYTHON_INSTALL_DIR: join(directory, "python"),
    UV_PYTHON_INSTALL_REGISTRY: "0", UV_PYTHON_INSTALL_BIN: "0", UV_CACHE_DIR: join(directory, "uv-cache"),
  } };
  try {
    if (!existsSync(local)) await run(uv, ["--no-config", "venv", "--managed-python", "--python", "3.12", venv], options);
    await run(uv, ["--no-config", "pip", "install", "--only-binary", ":all:", "--python", local,
      "sherpa-onnx==2.0.4", "numpy==2.5.5"], options);
    await check();
    return local;
  } catch {
    throw new InstallInterrupted("无法配置转录用 Python。请检查 GitHub、PyPI 连接和项目路径，也可设置 WORKBENCH_ASR_PYTHON。");
  }
}

async function prepareFFmpeg(tools, python, env) {
  const { directory, run } = tools;
  async function usable(file) {
    const probe = env.WORKBENCH_FFPROBE || (isAbsolute(file) ? join(dirname(file), binary("ffprobe")) : "ffprobe");
    try {
      const encoders = await run(file, ["-encoders"]);
      if (!/\blibx264\b/.test(encoders)) return false;
      // The fine cut filter script uses the -/filter_complex option from FFmpeg 7.
      const version = await run(file, ["-version"]);
      if (Number(version.match(/ffmpeg version n?(\d+)\./i)?.[1]) < 7) return false;
      await run(probe, ["-version"]);
      return true;
    } catch { return false; }
  }
  const current = env.WORKBENCH_FFMPEG || "ffmpeg";
  if (await usable(current)) return current;
  const folder = windows ? "ffmpeg-9.1-essentials_build" : target;
  const name = windows ? "ffmpeg-9.1" : "ffmpeg-8.1.2";
  const ffmpeg = join(directory, name, binary("ffmpeg"));
  const error = "请检查 WORKBENCH_FFMPEG 和 WORKBENCH_FFPROBE，需要有 libx264 的 FFmpeg 7 或更新版本及 ffprobe。";
  if (env.WORKBENCH_FFMPEG && resolve(current) !== ffmpeg) throw new Error(error);
  if (!existsSync(ffmpeg)) {
    const hash = ffmpegHashes[target === "win32_arm64" ? "win32_x64" : target];
    if (!hash) throw new Error(error);
    const repo = windows ? "GyanD/codexffmpeg/releases/download/9.1/" : "zackees/ffmpeg-bins2/releases/download/v8.1.2/";
    await install(tools, name, releases + repo + folder + ".zip", hash, async (file, stage) => {
      // The x64 zip names include the architecture but their folders omit it.
      const bin = windows ? folder + "/bin" : folder.replace(/_x64$/, "");
      await run(python, ["-I", "-B", "-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    for member in sys.argv[3:]:
        archive.extract(member, sys.argv[2])
`, file, stage, bin + "/" + binary("ffmpeg"), bin + "/" + binary("ffprobe")], { timeout: 180000 });
      const out = join(stage, bin);
      if (!windows) for (const tool of ["ffmpeg", "ffprobe"]) await chmod(join(out, tool), 0o755);
      return out;
    });
  }
  if (!await usable(ffmpeg)) throw new Error(error);
  return ffmpeg;
}

export async function prepareMedia({ directory, env = process.env, log = console.log, run = runTool, download = downloadAsset }) {
  directory = resolve(directory);
  const tools = { directory, log, run, download };
  const python = await preparePython(tools, env.WORKBENCH_ASR_PYTHON);
  const ffmpeg = await prepareFFmpeg(tools, python, env);
  const model = env.WORKBENCH_SENSEVOICE_DIR || join(directory, voice);
  const detector = env.WORKBENCH_VAD_MODEL || join(directory, vad);
  if (resolve(model) !== join(directory, voice) && !existsSync(model)) throw new Error("请修正 WORKBENCH_SENSEVOICE_DIR。");
  if (resolve(detector) !== join(directory, vad) && !existsSync(detector)) throw new Error("请修正 WORKBENCH_VAD_MODEL。");
  if (resolve(model) === join(directory, voice) && !existsSync(model)) {
    await install(tools, voice, models + voice + ".tar.bz2",
      "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e", async (file, stage) => {
        await run("tar", ["-xf", file, "-C", stage, ...["model.int8.onnx", "tokens.txt", "LICENSE"].map(x => voice + "/" + x)],
          { timeout: 180000 });
        return join(stage, voice);
      });
  }
  if (resolve(detector) === join(directory, vad) && !existsSync(detector)) {
    await install(tools, vad, models + vad,
      "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", null);
  }
  try {
    await run(python, ["-I", "-B", "-c", `
import sys, sherpa_onnx as s
s.OfflineRecognizer.from_sense_voice(model=sys.argv[1], tokens=sys.argv[2], language="auto", use_itn=True)
config = s.VadModelConfig()
config.silero_vad.model = sys.argv[3]
s.VoiceActivityDetector(config, buffer_size_in_seconds=60)
`, join(model, "model.int8.onnx"), join(model, "tokens.txt"), detector]);
  } catch {
    throw new Error("无法载入 SenseVoice 或 Silero 模型，请检查 WORKBENCH_SENSEVOICE_DIR 和 WORKBENCH_VAD_MODEL。");
  }
  return { WORKBENCH_FFMPEG: ffmpeg, WORKBENCH_ASR_PYTHON: python,
    WORKBENCH_SENSEVOICE_DIR: model, WORKBENCH_VAD_MODEL: detector };
}
