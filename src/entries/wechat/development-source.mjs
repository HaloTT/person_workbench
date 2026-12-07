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

export function developmentSourceServer(revision, { delegation = false, checkpointPath, checkpointKey } = {}) {
  const args = [serverScript, revision];
  if (delegation) args.push("--delegate", process.env.WORKBENCH_CODEX || "codex");
  if (checkpointPath) args.push("--checkpoint", checkpointPath);
  if (checkpointKey) args.push("--checkpoint-key", checkpointKey);
  return { workbench_source: { command: process.execPath, args, toolTimeoutSec: delegation ? 200 : 20 } };
}

export function allowedPath(name) {
  if (rootFiles.includes(name)) return true;
  if (typeof name !== "string" || name.length > 220 || !/\.(?:m?js|cjs|ts|css|html|md|json)$/u.test(name)) return false;
  const parts = name.split("/");
  return parts.length > 1 && sourceDirectories.includes(parts[0]) && parts.every(part =>
    /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(part) && !part.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^(?:node_modules|dist|coverage|credentials?|tokens?|secrets?|auth|account)(?:\.|$)/iu.test(part));
}

export async function openDevelopmentSource({ revision, signal } = {}) {
  const options = { cwd: repository, env: restrictedCodexEnvironment(), signal, maxBuffer: 512_000,
    windowsHide: true, timeout: 10_000 };
  async function readGit(args) {
    return (await git("git", args, options)).stdout;
  }
  revision ??= (await readGit(["rev-parse", "--verify", "HEAD"])).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision)) throw new Error("无效的开发源码版本。");
  const objects = new Map();
  for (const entry of (await readGit(["ls-tree", "-r", "-z", "--long", revision])).split("\0")) {
    const match = /^(?:100644|100755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/u.exec(entry);
    if (match && allowedPath(match[3]) && Number(match[2]) <= sourceLimit) objects.set(match[3], match[1]);
  }
  return {
    revision,
    paths: [...objects.keys()],
    async search(query) {
      if (!objects.size) return [];
      try {
        const output = await readGit(["--literal-pathspecs", "grep", "--name-only", "-z", "--no-textconv",
          "--fixed-strings", "--ignore-case", "-e", query, revision, "--", ...objects.keys()]);
        return output.split("\0").map(entry => entry.slice(revision.length + 1)).filter(path => objects.has(path));
      } catch (error) {
        if (error.code === 1) return [];
        throw error;
      }
    },
    async read(path) {
      const object = objects.get(path);
      if (!object) return null;
      const source = await readGit(["cat-file", "blob", object]);
      return credential.test(source) ? null : source;
    }
  };
}
