import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareMedia } from "../src/setup/media.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "setup media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const detector = join(root, "voice.onnx");
  await writeFile(detector, "example");
  const env = {
    WORKBENCH_FFMPEG: join(root, "my encoder"),
    WORKBENCH_FFPROBE: join(root, "my probe"),
    WORKBENCH_ASR_PYTHON: join(root, "my python"),
    WORKBENCH_SENSEVOICE_DIR: root,
    WORKBENCH_VAD_MODEL: detector,
  };
  const commands = [];
  async function run(command, args) {
    commands.push({ command, args });
    if (args[0] === "-encoders") return "V....D libx264";
    if (args[0] === "-version") return "ffmpeg version 8.1.2";
  }
  return { directory: root, env, run, commands, log() {}, async download() { assert.fail("不应联网"); } };
}

test("复用本机工具，核对 ffprobe 并实际尝试载入两种模型", async t => {
  const options = await fixture(t);
  const { WORKBENCH_FFPROBE, ...expected } = options.env;
  assert.deepEqual(await prepareMedia(options), expected);
  assert.ok(options.commands.some(call => call.command === WORKBENCH_FFPROBE));
  const load = options.commands.at(-1);
  assert.equal(load.command, expected.WORKBENCH_ASR_PYTHON);
  assert.deepEqual(load.args.slice(-3), [join(options.directory, "model.int8.onnx"),
    join(options.directory, "tokens.txt"), expected.WORKBENCH_VAD_MODEL]);
  assert.deepEqual(await readdir(options.directory), ["voice.onnx"]);
});

test("不改写失效的外部 Python 和 FFmpeg 配置，指出需要修复的工具", async t => {
  const options = await fixture(t);
  await assert.rejects(prepareMedia({ ...options, run: async () => { throw new Error("missing"); } }),
    /WORKBENCH_ASR_PYTHON/);
  await assert.rejects(prepareMedia({ ...options, run: async (command, args) =>
    command === options.env.WORKBENCH_FFPROBE ? Promise.reject(new Error("missing")) : options.run(command, args)
  }), /WORKBENCH_FFPROBE/);
  await assert.rejects(prepareMedia({ ...options, run: async (command, args) =>
    args[0] === "-version" ? "ffmpeg version 6.0" : options.run(command, args)
  }), /FFmpeg 7/);
  assert.deepEqual(await readdir(options.directory), ["voice.onnx"]);
});

test("模型下载中断或校验失败后清除临时文件，不加载损坏的模型", async t => {
  const options = await fixture(t);
  delete options.env.WORKBENCH_VAD_MODEL;
  await assert.rejects(prepareMedia({ ...options, async download() { throw new Error("中断"); } }), /下载失败/);
  await assert.rejects(prepareMedia({ ...options, async download(url, file) {
    assert.match(url, /\/silero_vad\.onnx$/);
    await writeFile(file, "损坏的下载");
  } }), /校验失败/);
  assert.deepEqual(await readdir(options.directory), ["voice.onnx"]);
  assert.ok(!options.commands.some(call => call.args.includes(join(options.directory, "silero_vad.onnx"))));
});

test("自定义模型无法载入时提示修复，保留原文件", async t => {
  const options = await fixture(t);
  await assert.rejects(prepareMedia({ ...options, async run(command, args) {
    if (args.includes(options.env.WORKBENCH_VAD_MODEL)) throw new Error("invalid");
    return options.run(command, args);
  } }), /WORKBENCH_SENSEVOICE_DIR.*WORKBENCH_VAD_MODEL/);
  assert.deepEqual(await readdir(options.directory), ["voice.onnx"]);
});
