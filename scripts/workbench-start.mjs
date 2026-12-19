import { fork, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkRuntime, environment, installationOptions, installed, serviceEnvironment } from "../src/setup/environment.mjs";
import { run } from "../src/setup/install.mjs";

function openBrowser(port) {
  const address = "http://127.0.0.1:" + port + "/";
  const [command, ...args] = process.platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", address] :
    [process.platform === "darwin" ? "open" : "xdg-open", address];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => console.warn("请用浏览器打开", address));
  child.unref();
}

async function start() {
  checkRuntime();
  const { values } = parseArgs({ options: { lan: { type: "boolean" }, open: { type: "boolean" },
    "no-wechat": { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) return console.log("pnpm start [--open] [--lan] [--no-wechat]");
  if (!installed()) await run(process.execPath, ["scripts/workbench-setup.mjs", ...installationOptions()]);
  const context = environment();
  if (existsSync(context.dataDirectory) && readdirSync(context.dataDirectory).some(name => name.startsWith(".restore-"))) {
    throw new Error("发现尚未完成的迁移，请核对数据目录后再启动。");
  }
  const env = serviceEnvironment(context);
  const children = new Set();
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    for (const child of children) if (child.connected) child.disconnect();
    setTimeout(() => { for (const child of children) child.kill(); }, 10000).unref();
  }
  function launch(name, args) {
    const child = fork("scripts/workbench-" + name + ".mjs", args, { env, stdio: ["inherit", "inherit", "inherit", "ipc"] });
    children.add(child);
    child.on("error", error => console.error(error.message));
    child.once("close", code => {
      children.delete(child);
      if (stopping) return;
      if (name === "web") {
        process.exitCode = code ?? 1;
        stop();
      } else console.warn("微信收件器已退出，网页仍可使用。请检查绑定或已有进程。");
    });
    return child;
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.connected) process.once("disconnect", stop);
  const web = launch("web", values.lan ? ["--lan"] : []);
  web.once("message", message => {
    if (stopping || !Number.isInteger(message?.listening)) return;
    if (values.open) openBrowser(message.listening);
    if (values["no-wechat"]) return;
    if (existsSync(join(context.dataDirectory, "wechat/account.json"))) launch("wechat", ["run"]);
    else console.log("微信未绑定，仅启动网页。如需接收消息，请运行 pnpm wechat login 后重新启动。");
  });
}

start().catch(error => { console.error("启动中止。", error.message); process.exitCode = 1; });
