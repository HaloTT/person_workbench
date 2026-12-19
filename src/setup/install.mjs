import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { local, project } from "./environment.mjs";
import { install, InstallInterrupted, runTool } from "./download.mjs";
import { setTimeout as wait } from "node:timers/promises";

export async function retryInstallation(task, log = console.warn) {
  try { return await task(false); }
  catch (error) {
    if (!(error instanceof InstallInterrupted)) throw error;
    log("安装中断，将保留已完成的步骤并自动重试一次。");
    await wait(1500);
    return task(true);
  }
}

export function run(command, args, { cwd = project, quiet = false, timeout, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: quiet ? "ignore" : "inherit", windowsHide: true, timeout });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("命令执行失败，请核对上方提示。")));
  });
}

function pnpm(args, cwd) {
  const cli = process.env.WORKBENCH_PNPM_CLI || process.env.npm_execpath;
  if (cli && /pnpm\.[cm]?js$/i.test(cli)) return run(process.execPath, [cli, ...args], { cwd });
  // Only fixed switches go through cmd. Paths are passed as the process working directory.
  if (process.platform === "win32") return run("cmd.exe", ["/d", "/c", "pnpm", ...args], { cwd });
  return run("pnpm", args, { cwd });
}

export async function installPackages() {
  console.log("正在按锁文件安装工作台依赖…");
  await pnpm(["install", "--frozen-lockfile"], project);
}

export async function prepareFinance(base = project, retry = false) {
  const path = join(base, "plugins", "finance");
  const entry = join(path, "src", "morning-brief.mjs");
  if (existsSync(entry)) return;
  const existing = existsSync(path);
  if (existing && (await readdir(path)).length) {
    throw new Error("plugins/finance 已有其他文件，已保留原目录。请核对金融插件路径。");
  }
  const workspace = join(base, ".workbench");
  await mkdir(workspace, { recursive: true });
  const stage = await mkdtemp(join(workspace, ".finance-clone-"));
  try {
    const destination = existing ? path : join(stage, "finance");
    const protocol = retry ? "http.version=HTTP/1.1" : "protocol.version=0";
    await run("git", ["-c", protocol, "-c", "http.lowSpeedLimit=100", "-c", "http.lowSpeedTime=60",
      "clone", "--depth=1", "--branch", "codex/run", "--single-branch",
      "https://github.com/HaloTT/person-workbench-finance.git", destination],
      { timeout: 180000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    if (!existing) await rename(destination, path);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("请先安装 Git，再运行 pnpm run setup。");
    throw new InstallInterrupted("未能拉取私有金融插件。请确认 GitHub 网络连接及私有仓库读取权限，再运行 pnpm run setup。");
  } finally { await rm(stage, { recursive: true, force: true, maxRetries: 3 }); }
  if (!existsSync(entry)) throw new Error("金融插件缺少入口，请检查 plugins/finance 的版本。");
}

export async function prepareChromium(settings) {
  const { chromium } = await import("playwright-core");
  const { executablePath } = await import("../submissions/local-chromium.mjs");
  const path = settings.WORKBENCH_BROWSER_PATH || executablePath(chromium);
  if (existsSync(path)) return;
  if (settings.WORKBENCH_BROWSER_PATH) throw new Error("请修正 local.env 中的 WORKBENCH_BROWSER_PATH。");
  await run(process.execPath, [join(project, "node_modules/playwright-core/cli.js"), "install", "chromium", "--no-shell"]);
  if (!existsSync(chromium.executablePath())) throw new Error("请安装 Chrome 或 Edge。");
}

async function available(command) {
  try { await run(command, ["--version"], { quiet: true, timeout: 15000 }); return true; }
  catch { return false; }
}

// npm dist.integrity of the official @openai/codex platform packages.
const codexHashes = {
  "darwin-x64": "sha512-k0UcN5+YNcOD7MsRSP8mhhKRid82/rRrsIRgEmxRv2rm6pek7rOQVFe7uwWyCLpQPQt+H2xpKC+u1oYSHaNSkQ==",
  "darwin-arm64": "sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==",
  "linux-arm64": "sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==",
  "linux-x64": "sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
  "win32-arm64": "sha512-qD1noukqopmXQG7PXztLkEGFQGVZGck+AsR5wOgyzHL3nmSHzTkD58IEh1eFwHCOuj4fYcTdLDno6lqc1d51hQ==",
  "win32-x64": "sha512-+5PWoSzczP4pq5IiBTSSyQme0kbpYBRYqKbpZ8lxkH3InEa93WlHhYEAJ/yWem1zE2/YboHeF4hgoSC8Aj+mdg==",
};

export async function prepareCodex(settings) {
  const configured = settings.WORKBENCH_CODEX;
  if (await available(configured || "codex")) return configured || "codex";
  if (configured) throw new Error("请修正 local.env 中的 WORKBENCH_CODEX。");
  const platform = process.platform + "-" + process.arch;
  if (!codexHashes[platform]) throw new Error("请安装本平台的 Codex CLI。");
  const name = "codex-0.179.0-" + platform;
  const directory = join(local, "tools");
  const path = join(directory, name, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  if (!existsSync(path)) {
    const url = "https://registry.npmjs.org/@openai/codex/-/" + name + ".tgz";
    await install({ directory }, name, url, codexHashes[platform], async (file, stage) => {
      await runTool("tar", ["-xf", file, "-C", stage], { timeout: 180000 });
      const vendor = join(stage, "package", "vendor");
      const [target] = await readdir(vendor);
      return join(vendor, target);
    });
  }
  if (!await available(path)) throw new Error("请核对本地 Codex CLI 安装目录。");
  return path;
}
