import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { douyinCliPath, readOfficialFavorites } from "../src/submissions/douyin-open-favorites.mjs";

const help = `用法：pnpm favorites [--count 1..30] [--preview]
      pnpm favorites --folder "收藏夹名称" [--preview]
默认从官方 douyin-open-cli 读取本人最近的收藏。先运行 douyin-open-cli auth login 授权。
--folder 在可见的抖音页面读取本人指定的命名收藏夹。
--preview 只显示候选作品。交互时可选择编号、全部或更多；直接回车退出。
启动本机网页工作台后才能投递。任务号和结果可在「最近任务」查看。`;

function printable(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().slice(0, 160);
}

function selectedItems(answer, items) {
  if (answer === "全部") return items;
  const indices = new Set();
  for (const value of answer.split(/[,，\s]+/u)) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(value);
    if (!match) throw new Error("请输入当前预览中的编号或范围，如 1,3-5。");
    const first = Number(match[1]), last = Number(match[2] ?? match[1]);
    if (first < 1 || last > items.length || last < first) throw new Error("所选编号超出了当前预览范围。");
    for (let i = first; i <= last; i++) indices.add(i - 1);
  }
  return [...indices].map(index => items[index]);
}

export async function reviewFavorites({ firstPage, loadMore, ask, submit, print = console.log, previewOnly = false }) {
  const items = [];
  const seen = new Set();
  let page = firstPage;
  let cursor;
  while (true) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      print(`${items.length}. ${printable(item.title)}  ${item.url}`);
    }
    if (page.skipped) print(`本页有 ${page.skipped} 条缺少可识别的作品链接或编号。`);
    if (page.unknownMore) print("本页没有可用的下一页游标，无法确认是否还有更早的收藏。");
    if (!items.length) print("当前预览内没有可投递的视频。");
    if (previewOnly) return 0;
    const anotherPage = loadMore && page.next && (!cursor || BigInt(page.next) < BigInt(cursor));
    if (loadMore && page.next && !anotherPage) print("分页时间没有向前推进，已停止翻页，可以投递当前预览中的作品。");
    if (!items.length && !anotherPage) return 0;
    const answer = (await ask("输入要投递的编号或「全部」" + (anotherPage ? "，或输入「更多」继续查看" : "") + "，直接回车结束：")).trim();
    if (!answer) return 0;
    if (answer === "更多" && anotherPage) {
      try {
        const next = await loadMore(page.next);
        cursor = page.next;
        page = next;
      } catch (error) {
        print("读取下一页失败，可以重试「更多」或投递已有预览。" + printable(error.message));
      }
      continue;
    }
    let selected;
    try { selected = selectedItems(answer, items); }
    catch (error) { print(error.message); continue; }
    let failed = 0;
    for (const item of selected) {
      try { print(`${item.url} → 任务 #搜${await submit(item)}`); }
      catch (error) { failed++; print(`${item.url} 投递未确认：${printable(error.message)}`); }
    }
    return failed ? 1 : 0;
  }
}

export async function queueFavorite(item, port, request = fetch) {
  const response = await request(`http://127.0.0.1:${port}/api/submissions`, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ share_text: "整理成阅读笔记 " + item.url }) });
  if (!response.ok) throw new Error(`工作台响应 HTTP ${response.status}，请核对工作台地址和最近任务。`);
  const { discovery } = await response.json();
  if (!Number.isSafeInteger(discovery?.id) || discovery.id < 1) throw new Error("工作台未返回视频笔记任务号。");
  return discovery.id;
}

async function main() {
  const { values } = parseArgs({ options: {
    count: { type: "string" }, folder: { type: "string" }, preview: { type: "boolean" }, help: { type: "boolean", short: "h" }
  } });
  if (values.help) { console.log(help); return 0; }
  if (values.folder !== undefined && (!values.folder.trim() || values.count)) throw new Error("指定 --folder 时请填写收藏夹名称；--count 用于官方 CLI。");
  const configDirectory = process.env.WORKBENCH_DATA_DIR || fileURLToPath(new URL("../.workbench/", import.meta.url));
  try { process.loadEnvFile(join(configDirectory, "local.env")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const port = Number(process.env.WORKBENCH_WEB_PORT || 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("工作台端口无效。");
  const interactive = Boolean(stdin.isTTY && stdout.isTTY);
  const terminal = interactive ? createInterface({ input: stdin, output: stdout }) : null;
  try {
    let page, loadMore;
    if (values.folder) {
      if (!terminal) throw new Error("读取命名收藏夹需要在交互终端中确认已打开的页面。");
      const { readDouyinFavoriteFolder } = await import("../src/submissions/douyin-favorite-folder.mjs");
      const folder = await readDouyinFavoriteFolder(values.folder.trim(), {
        waitForSelection: () => terminal.question(`请在浏览器中登录本人账号，打开「${printable(values.folder)}」并逐页滚到末尾。完成后在这里按回车：`)
      });
      console.log("收藏夹 «" + printable(folder.title) + "»");
      page = folder;
    } else {
      const executable = douyinCliPath();
      const count = Number(values.count ?? 20);
      loadMore = maxTime => readOfficialFavorites({ executable, count, maxTime });
      page = await loadMore();
      console.log("抖音账号收藏作品");
    }
    return await reviewFavorites({ firstPage: page, loadMore, previewOnly: values.preview || !interactive,
      ask: prompt => terminal.question(prompt), submit: item => queueFavorite(item, port) });
  } finally { terminal?.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
