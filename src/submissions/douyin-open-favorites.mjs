import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractShareUrl } from "./douyin.mjs";

const execute = promisify(execFile);
const canonicalUrl = /^https:\/\/www\.douyin\.com\/video\/(\d{1,20})$/u;

function objectFields(object) {
  return Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) =>
    [key.replaceAll("_", "").toLowerCase(), value]));
}

function favoriteItem(row) {
  const item = objectFields(row);
  const video = objectFields(item.iteminfo ?? item.videoinfo ?? item.awemeinfo ?? item.item ?? item.video ?? {});
  const id = item.itemidstr ?? item.itemid ?? item.awemeid ?? item.videoid ?? video.itemid ?? video.awemeid ?? video.videoid;
  const link = item.shareurl ?? item.itemurl ?? video.shareurl ?? video.itemurl;
  let url;
  try {
    url = extractShareUrl(/^\d{1,20}$/u.test(id ?? "") ? "https://www.douyin.com/video/" + id : link);
  } catch { return; }
  const match = canonicalUrl.exec(url);
  if (!match) return;
  const title = [item.title, item.desc, item.itemtitle, video.title, video.desc].find(value => typeof value === "string" && value.trim());
  return { id: match[1], url, title: title || "抖音作品 " + match[1] };
}

export function parseFavoritePage(stdout) {
  let payload;
  try {
    // Some server versions return numeric video IDs longer than the JS integer precision.
    payload = JSON.parse(stdout, (_key, value, context) =>
      typeof value === "number" && !Number.isSafeInteger(value) && /^\d+$/u.test(context.source) ? context.source : value);
  } catch { throw new Error("抖音 CLI 没有返回可读的 JSON，请检查 CLI 版本和登录状态。"); }
  if (payload?.ok !== true) {
    const code = payload?.error?.code ?? payload?.code;
    const label = typeof code === "string" && /^[A-Z_0-9-]{1,60}$/u.test(code) ? "（" + code + "）" : "";
    throw new Error("抖音 CLI 无法读取收藏" + label + "。用同一 CLI 运行 auth status 检查授权。");
  }
  let data = objectFields(payload.data);
  for (let level = 0; level < 3; level++) {
    const status = data.statuscode ?? data.errorcode ?? objectFields(data.baseresp).statuscode;
    if (status != null && Number(status) !== 0) throw new Error("抖音服务端未能返回收藏，请在官方 CLI 中查看本次错误。");
    const rows = [data.collectlist, data.collectrecordlist, data.collectvideolist, data.favoritevideos, data.favorites,
      data.videolist, data.itemlist, data.awemelist, data.list, data.items, data.data].find(Array.isArray);
    if (rows) {
      const items = rows.map(favoriteItem).filter(Boolean);
      const next = data.nextcursor ?? data.cursor ?? data.nextmaxtime;
      const cursor = /^\d{1,19}$/u.test(String(next)) && BigInt(next) > 0n ? String(next) : null;
      return { items, skipped: rows.length - items.length,
        next: [false, 0, "0"].includes(data.hasmore) ? null : cursor,
        unknownMore: !cursor && ![false, 0, "0"].includes(data.hasmore) };
    }
    if (!data.data || typeof data.data !== "object") break;
    data = objectFields(data.data);
  }
  throw new Error("当前官方 CLI 返回了无法识别的收藏列表格式，请核对 user favorites 的版本和输出。");
}

export function douyinCliPath() {
  if (process.env.WORKBENCH_DOUYIN_CLI) return process.env.WORKBENCH_DOUYIN_CLI;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const installed = join(process.env.LOCALAPPDATA, "douyin-open-cli", "bin", "douyin-open-cli.exe");
    if (existsSync(installed)) return installed;
  }
  return "douyin-open-cli";
}

export async function readOfficialFavorites({ executable, count, maxTime }, run = execute) {
  if (!Number.isInteger(count) || count < 1 || count > 30) throw new Error("每页收藏数应为 1 至 30。");
  if (maxTime != null && !/^\d{1,19}$/u.test(maxTime)) throw new Error("收藏分页时间无效。");
  const args = ["user", "favorites", "--count", String(count), "--output", "json"];
  if (maxTime != null) args.push("--max-time", String(maxTime));
  let stdout;
  try {
    ({ stdout } = await run(executable, args, { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 12 * 1024 * 1024 }));
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("找不到 douyin-open-cli，请按 README 安装官方 CLI 或设置 WORKBENCH_DOUYIN_CLI。");
    if (error.stdout) return parseFavoritePage(error.stdout);
    throw new Error("抖音 CLI 调用失败，请用同一可执行文件核对登录状态和网络。");
  }
  return parseFavoritePage(stdout);
}
