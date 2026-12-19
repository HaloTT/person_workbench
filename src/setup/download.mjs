import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const windows = process.platform === "win32";
export class InstallInterrupted extends Error {}

const execute = promisify(execFile);
export async function runTool(command, args, options) {
  return (await execute(command, args, { timeout: 60000, windowsHide: true, ...options })).stdout;
}

// Use the system's proxy settings on Windows. URL and path are never shell text.
export async function downloadAsset(url, path) {
  const timeout = 15 * 60_000;
  if (windows) {
    await runTool("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; " +
      "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; " +
      "Invoke-WebRequest -UseBasicParsing -Uri $env:ASSET_URL -OutFile $env:ASSET_FILE -TimeoutSec 900"],
      { timeout, env: { ...process.env, ASSET_URL: url, ASSET_FILE: path } });
    return;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  await pipeline(response.body, createWriteStream(path, { flags: "wx" }));
}

export async function install({ directory, download = downloadAsset, log = console.log }, name, url, checksum, unpack) {
  const destination = join(directory, name);
  if (existsSync(destination)) throw new Error("请先检查不完整的工具目录 " + destination);
  log("正在下载并校验 " + name + "…");
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(join(directory, ".install-"));
  try {
    const archive = join(stage, "download");
    await download(url, archive).catch(() => {
      throw new InstallInterrupted("下载失败，请检查网络后重试。下载地址 " + url);
    });
    const npm = checksum.startsWith("sha512-");
    const hash = createHash(npm ? "sha512" : "sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const actual = npm ? "sha512-" + hash.digest("base64") : hash.digest("hex");
    if (actual !== checksum) throw new Error(name + " 校验失败，已放弃安装。请核对网络和下载源。");
    const output = unpack ? await unpack(archive, stage).catch(() => {
      throw new InstallInterrupted(name + " 解压失败，请检查 tar 和磁盘空间。");
    }) : archive;
    await rename(output, destination);
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
