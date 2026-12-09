import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { extractShareUrl } from "./douyin.mjs";

const execute = promisify(execFile);
const canonicalUrl = /^https:\/\/www\.douyin\.com\/video\/(\d{1,20})$/u;

function favoriteItem(row) {
  const video = row?.ItemInfo;
  const base = video?.BaseInfo;
  const id = base?.Id;
  let url;
  try {
    url = extractShareUrl(/^\d{1,20}$/u.test(id ?? "") ? "https://www.douyin.com/video/" + id : video?.ShareInfo?.Url);
  } catch { return; }
  const match = canonicalUrl.exec(url);
  if (!match) return;
  const title = [base?.ItemTitle, base?.Caption, base?.Desc].find(value => typeof value === "string" && value.trim());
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
  const envelope = payload.data;
  if (envelope?.err_no != null && envelope.err_no !== 0) throw new Error("抖音服务端未能返回收藏，请在官方 CLI 中查看本次错误。");
  const data = envelope?.data;
  if (!Array.isArray(data?.Items)) {
    if (data?.Items == null && data?.HasMore === false && !data.ItemIds?.length) {
      return { items: [], skipped: 0, next: null, unknownMore: false };
    }
    throw new Error("当前官方 CLI 返回了无法识别的收藏列表格式，请核对 user favorites 的版本和输出。");
  }
  const items = data.Items.map(favoriteItem).filter(Boolean);
  const cursor = /^\d{1,19}$/u.test(String(data.Cursor)) && BigInt(data.Cursor) > 0n ? String(data.Cursor) : null;
  return { items, skipped: data.Items.length - items.length, next: data.HasMore === false ? null : cursor,
    unknownMore: data.HasMore !== false && !cursor };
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
