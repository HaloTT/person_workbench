import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { restrictedCodexEnvironment } from "../../video-notes/codex-summary.mjs";

export const repository = fileURLToPath(new URL("../../../", import.meta.url));
export const sourceDirectories = ["src", "scripts", "docs", "test", "examples"];
export const rootFiles = ["AGENTS.md", "README.md", "GLOSSARY.md", "package.json"];
export const sourceLimit = 150_000;
export const credential = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{32,}/u;
const git = promisify(execFile);
const serverScript = fileURLToPath(new URL("../../../scripts/wechat-development-source.mjs", import.meta.url));
const text = { type: "string" };
export const developmentModel = Object.freeze({ model: "gpt-6.2-sol", reasoningEffort: "high" });
export const developmentEditsSchema = {
  type: "object", additionalProperties: false, required: ["summary", "edits"],
  properties: { summary: text, edits: { type: "array", items: {
    type: "object", additionalProperties: false, required: ["path", "before", "after"],
    properties: { path: text, before: text, after: text }
  } } }
};

export const financePrefix = "plugins/finance/";

export function developmentSourceServer({ revision, financeRevision }, { delegation = false } = {}) {
  const args = [serverScript, revision];
  if (delegation) args.push("--delegate", process.env.WORKBENCH_CODEX || "codex");
  if (financeRevision) args.push("--finance", financeRevision);
  return { workbench_source: { command: process.execPath, args, toolTimeoutSec: delegation ? 200 : 20 } };
}

export function allowedPath(name, finance = false) {
  if (typeof name !== "string" || name.length > 220) return false;
  if (finance && name.startsWith(financePrefix)) name = name.slice(financePrefix.length);
  if (rootFiles.includes(name)) return true;
  if (!/\.(?:m?js|cjs|ts|css|html|md|json)$/u.test(name)) return false;
  const parts = name.split("/");
  return parts.length > 1 && sourceDirectories.includes(parts[0]) && parts.every(part =>
    /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(part) && !part.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^(?:node_modules|dist|coverage|credentials?|tokens?|secrets?|auth|account)(?:\.|$)/iu.test(part));
}

// Use the same committed, bounded set of blobs for discovery, validation and publication.
async function snapshot(prefix, revision, signal) {
  const cwd = resolve(repository, prefix);
  if (await realpath(cwd) !== resolve(await realpath(repository), prefix)) throw new Error("源码目录不能重定向。");
  const options = { cwd, env: restrictedCodexEnvironment(), signal, maxBuffer: 6_000_000,
    windowsHide: true, timeout: 10_000 };
  const readGit = async args => (await git("git", args, options)).stdout;
  if ((await readGit(["rev-parse", "--show-prefix"])).trim()) throw new Error("目标目录不是独立仓库。");
  revision ??= (await readGit(["rev-parse", "--verify", "HEAD"])).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision)) throw new Error("无效的开发源码版本。");
  const objects = [];
  let bytes = 0;
  for (const entry of (await readGit(["ls-tree", "-r", "-z", "--long", revision])).split("\0")) {
    const match = /^(?:100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/u.exec(entry);
    if (!match || !allowedPath(match[3]) || Number(match[2]) > sourceLimit) continue;
    bytes += Number(match[2]);
    if (bytes > 5_000_000 || objects.length >= 500) throw new Error("源码快照超出当前容量。");
    objects.push({ path: prefix + match[3], hash: match[1], size: Number(match[2]) });
  }
  const batch = git("git", ["cat-file", "--batch"], { ...options, encoding: "buffer" });
  batch.child.stdin.on("error", () => {});
  batch.child.stdin.end(objects.map(o => o.hash + "\n").join(""));
  const { stdout } = await batch;
  const files = new Map();
  let offset = 0;
  for (const { path, hash, size } of objects) {
    const end = stdout.indexOf(10, offset);
    if (end < 0 || stdout.toString("utf8", offset, end) !== hash + " blob " + size ||
        stdout[end + size + 1] !== 10) throw new Error("无法校验源码快照。");
    const content = stdout.toString("utf8", end + 1, end + 1 + size);
    if (!credential.test(content) && !content.includes("\0")) files.set(path, content);
    offset = end + size + 2;
  }
  if (!Array.from(files.keys()).some(path => path.startsWith(prefix + "src/"))) throw new Error("缺少可读源码。");
  return { revision, files };
}

export async function openDevelopmentSource({ revision, finance = false, financeRevision, signal } = {}) {
  const main = await snapshot("", revision, signal);
  const plugin = finance ? await snapshot(financePrefix, financeRevision, signal) : null;
  const files = new Map([...main.files, ...(plugin?.files ?? [])]);
  return {
    revision: main.revision, financeRevision: plugin?.revision,
    paths: [...files.keys()],
    copy: () => new Map(files),
    async search(query) {
      const needle = query.toLowerCase();
      return [...files].filter(([, value]) => value.toLowerCase().includes(needle)).map(([path]) => path);
    },
    async read(path) { return files.get(path) ?? null; }
  };
}
