import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { loginOwner, validateAccount } from "../src/entries/wechat/ilink.mjs";
import { protectWechatDirectory } from "../src/entries/wechat/private-directory.mjs";

const defaultDirectory = fileURLToPath(new URL("../.workbench/", import.meta.url));
try { process.loadEnvFile(join(defaultDirectory, "local.env")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const dataDirectory = resolve(process.env.WORKBENCH_DATA_DIR || defaultDirectory);
const directory = join(dataDirectory, "wechat");
const accountPath = join(directory, "account.json");
const command = process.argv[2] || "status";

async function readAccount() {
  try { return validateAccount(JSON.parse(await readFile(accountPath, "utf8"))); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function main() {
  if (command === "status") {
    console.log(await readAccount() ? "微信已绑定。运行 run 接收本人会话投递。" : "微信尚未绑定。运行 login 后由本人扫码。");
    return;
  }
  if (!["login", "run"].includes(command)) throw new Error("用法：node scripts/workbench-wechat.mjs login | run | status");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await protectWechatDirectory(directory);
  const lock = new DatabaseSync(join(directory, "process-lock.sqlite"));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (process.connected) process.once("disconnect", stop);
  try {
    // OS releases this separate database lock even if the process is killed.
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch { throw new Error("微信接收器或扫码已在运行，请先关闭已有进程。"); }
    const previous = await readAccount();
    if (command === "login") {
      const { default: QRCode } = await import("qrcode");
      const qrPath = join(directory, "pairing.png");
      const temp = accountPath + "." + randomUUID() + ".tmp";
      try {
        console.log("请用工作台所有者本人的微信扫描二维码，并在手机上确认。");
        const account = await loginOwner({ previous, signal: controller.signal,
          displayQr: async (value) => {
            await writeFile(qrPath, await QRCode.toBuffer(value, { width: 480, margin: 4 }), { mode: 0o600 });
            console.log("微信绑定二维码 " + qrPath);
          },
          readPin: async () => {
            const reader = createInterface({ input: process.stdin, output: process.stdout });
            try { return await reader.question("请输入手机微信显示的绑定数字：", { signal: controller.signal }); }
            finally { reader.close(); }
          },
        });
        await writeFile(temp, JSON.stringify(account), { flag: "wx", mode: 0o600 });
        await rename(temp, accountPath);
        console.log("微信已绑定。运行 run 开始接收消息。");
      } finally {
        await Promise.all([rm(qrPath, { force: true }), rm(temp, { force: true })]);
      }
    } else {
      if (!previous) throw new Error("微信尚未绑定，请先运行 login。");
      const { runReceiver } = await import("../src/entries/wechat/receiver.mjs");
      await runReceiver({ account: previous, directory, dataDirectory, signal: controller.signal });
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("disconnect", stop);
    lock.close();
  }
}

main().catch(error => {
  if (error.name !== "AbortError") {
    console.error(error.message.replace(/https?:\/\/\S+/gi, "〔地址〕"));
    process.exitCode = 1;
  }
});
