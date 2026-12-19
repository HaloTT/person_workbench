import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { addSettings, checkRuntime, configurePlugins, environment, installVersion, local, project,
  readyFile, saveText, serviceEnvironment } from "../src/setup/environment.mjs";
import { installPackages, prepareChromium, prepareCodex, prepareFinance, retryInstallation, run } from "../src/setup/install.mjs";

const flags = ["minimal", "no-media", "no-codex", "no-finance", "no-browser", "login", "help"];
const help = "pnpm run setup [--restore 迁移包目录] [--login] [--minimal] [--no-finance] [--no-media] [--no-codex] [--no-browser]";

async function ask(question) {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^(?:y|yes|是)$/iu.test((await reader.question(question + " [y/N] ")).trim()); }
  finally { reader.close(); }
}

async function login(context, codex, interactive) {
  const env = serviceEnvironment(context);
  if (codex) {
    try {
      await run(codex, ["login", "status"], { quiet: true, timeout: 15000 });
      console.log("Codex 已登录。");
    } catch {
      console.log("Codex 尚未登录。使用 Agent 和 AI 笔记前可运行 pnpm run setup --login 或 workbench.cmd setup --login。");
      if (interactive && await ask("现在登录 Codex 吗？")) await run(codex, ["login"]);
    }
  }
  if (!existsSync(join(context.dataDirectory, "wechat", "account.json"))) {
    console.log("微信尚未绑定。需要接收消息时请运行 pnpm wechat login 或 workbench.cmd wechat login。");
    if (interactive && await ask("现在用本人微信扫码绑定吗？")) {
      await run(process.execPath, ["scripts/workbench-wechat.mjs", "login"], { env });
    }
  }
}

async function setup() {
  checkRuntime();
  const { values } = parseArgs({ options: { restore: { type: "string" },
    ...Object.fromEntries(flags.map(name => [name, { type: "boolean" }])) } });
  if (values.help) return console.log(help);
  if (values.restore === "") throw new Error("请指定迁移包目录。");
  const enabled = name => !values.minimal && !values["no-" + name];
  const context = environment();
  const skipped = [];
  async function prepare(label, task) {
    console.log("正在检查" + label + "…");
    try { return await retryInstallation(task); }
    catch (error) {
      skipped.push(label);
      console.warn(label + "未就绪。", error.message);
    }
  }

  await installPackages();
  const finance = enabled("finance") && await prepare("金融插件", async retry => {
    await prepareFinance(project, retry);
    return true;
  });
  if (values.restore) {
    if (existsSync(context.pluginsFile)) {
      const { readConfiguredPlugins } = await import("../src/entries/local-plugins.mjs");
      await readConfiguredPlugins(context.pluginsFile);
    }
    const { importMigration } = await import("../src/storage/migration.mjs");
    const result = await importMigration(context, values.restore, { finance: Boolean(finance) });
    console.log("已恢复并校验数据。", JSON.stringify(result));
  }
  await configurePlugins(context, finance);
  if (enabled("browser")) await prepare("浏览器", () => prepareChromium(context.settings));
  const codex = enabled("codex") && await prepare("Codex CLI", () => prepareCodex(context.settings));
  const media = enabled("media") && await prepare("视频转录工具和模型", async () => {
    const { prepareMedia } = await import("../src/setup/media.mjs");
    return prepareMedia({ directory: join(local, "tools"), env: context.settings, log: console.log });
  });
  const settings = { ...media };
  if (codex && codex !== "codex") settings.WORKBENCH_CODEX = codex;
  await addSettings(context, settings);
  const options = flags.filter(flag => flag !== "login" && values[flag]);
  await saveText(readyFile, JSON.stringify({ version: installVersion(), options, skipped }) + "\n");
  if (skipped.length) console.warn("稍后可运行 pnpm run setup 或 workbench.cmd setup 补装以下功能。", skipped.join("、"));
  console.log("基础工作台已就绪。运行 pnpm start，或双击 workbench.cmd。");
  if (!values.minimal) await login(environment(project), codex, values.login);
}

setup().catch(error => { console.error("初始化中止。", error.message); process.exitCode = 1; });
