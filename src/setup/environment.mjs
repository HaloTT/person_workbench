import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const project = fileURLToPath(new URL("../../", import.meta.url));
export const local = join(project, ".workbench");
export const readyFile = join(local, "setup.json");

export function checkRuntime() {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("工作台需要 Node.js 24 或更新版本。Windows 可双击 workbench.cmd。");
  process.chdir(project);
}

export function environment(base = project, env = process.env) {
  const initial = resolve(base, env.WORKBENCH_DATA_DIR || ".workbench");
  const file = join(initial, "local.env");
  const values = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  const settings = { ...values, ...env };
  const dataDirectory = resolve(base, settings.WORKBENCH_DATA_DIR || initial);
  const pluginsFile = resolve(base, settings.WORKBENCH_PLUGINS_FILE || join(dataDirectory, "plugins.json"));
  return { base, file, settings, dataDirectory, pluginsFile };
}

export function serviceEnvironment({ dataDirectory, pluginsFile, settings }) {
  const env = { ...settings, WORKBENCH_DATA_DIR: dataDirectory };
  if (existsSync(pluginsFile) || settings.WORKBENCH_PLUGINS_FILE) env.WORKBENCH_PLUGINS_FILE = pluginsFile;
  return env;
}

export function installVersion() {
  const hash = createHash("sha256").update([process.platform, process.arch, process.versions.node.split(".")[0]].join("/"));
  for (const name of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) hash.update(readFileSync(join(project, name)));
  return hash.digest("hex");
}

export function installationOptions() {
  try {
    const saved = JSON.parse(readFileSync(readyFile, "utf8"));
    return ["minimal", "no-media", "no-finance", "no-codex", "no-browser"]
      .filter(flag => saved.options?.includes(flag)).map(flag => "--" + flag);
  } catch { return []; }
}

export function installed() {
  try {
    const saved = JSON.parse(readFileSync(readyFile, "utf8"));
    const { dependencies } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    return saved.version === installVersion() && Object.keys(dependencies).every(name =>
      existsSync(join(project, "node_modules", name, "package.json")));
  } catch { return false; }
}

export async function saveText(path, contents) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

export async function addSettings({ file, settings }, additions) {
  const lines = [];
  for (const [key, path] of Object.entries(additions)) {
    if (Object.hasOwn(settings, key) || !path) continue;
    if (!/^WORKBENCH_[A-Z_]+$/.test(key) || /["\n\r]/.test(path)) throw new Error("本机工具路径无法写入 local.env。");
    lines.push(key + '="' + path.replaceAll("\\", "/") + '"');
  }
  if (!lines.length && existsSync(file)) return;
  const current = existsSync(file) ? await readFile(file, "utf8") : "# 仅供本机使用，勿提交或随备份传输。\n";
  await saveText(file, current + (current.endsWith("\n") ? "" : "\n") + lines.join("\n") + "\n");
}

export async function configurePlugins({ base, dataDirectory, pluginsFile }, finance) {
  const { readConfiguredPlugins } = await import("../entries/local-plugins.mjs");
  const existing = existsSync(pluginsFile);
  const entries = existing ? await readConfiguredPlugins(pluginsFile) : [];
  const data = existing ? JSON.parse((await readFile(pluginsFile, "utf8")).replace(/^\uFEFF/, "")) : { plugins: [] };
  function add(id, path, config) {
    const absolute = join(base, "plugins", path);
    if (id === "finance" && entries.some(entry => entry.id === "finance-morning-brief")) return;
    if (entries.some(entry => entry.id === id || resolve(fileURLToPath(entry.url)) === absolute)) return;
    data.plugins.push({ id, module: relative(dirname(pluginsFile), absolute).replaceAll("\\", "/"), config });
  }
  if (!existing) add("topic-brief", "topic-brief/index.mjs", { stateFile: join(dataDirectory, "topic-brief.sqlite") });
  if (finance) add("finance", "finance/src/morning-brief.mjs", {});
  if (!existing || data.plugins.length !== entries.length) await saveText(pluginsFile, JSON.stringify(data, null, 2) + "\n");
}
