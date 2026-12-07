import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { developmentEditsSchema, developmentModel, developmentSourceServer, openDevelopmentSource } from "../src/entries/wechat/development-source.mjs";
import { restrictedCodexEnvironment, runCodex } from "../src/video-notes/codex-summary.mjs";
import { checkedCheckpoint, openDevelopmentCheckpoint, progressKey } from "../src/entries/wechat/development-checkpoint.mjs";

const source = await openDevelopmentSource({ revision: process.argv[2] });
const server = new McpServer({ name: "workbench-source", version: "1.0.0" });
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const result = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const checkpointFlag = process.argv.indexOf("--checkpoint", 3);
const checkpointPath = checkpointFlag === -1 ? undefined : process.argv[checkpointFlag + 1];
const checkpoint = checkpointPath ? openDevelopmentCheckpoint(checkpointPath) : null;
const keyFlag = process.argv.indexOf("--checkpoint-key", 3);
const draftKey = keyFlag === -1 ? "draft" : process.argv[keyFlag + 1];
if (checkpoint) {
  server.registerTool("save_progress", {
    description: "保存当前阶段与已完成的累计草案编辑。每次写入会替换上一版累计草案。定位文件后、完成每批编辑后及最终返回前调用。",
    inputSchema: { summary: z.string().trim().min(1).max(1500),
      edits: z.array(z.object({ path: z.string().max(220), before: z.string(), after: z.string() })).max(20) },
  }, async (progress, { signal }) => {
    try {
      const checked = await checkedCheckpoint(progress, source);
      signal.throwIfAborted();
      checkpoint.save(draftKey, checked);
      return result({ saved: true });
    } catch {
      return { ...result({ error: "进度未保存，请检查范围、源码锚点和字段长度。" }), isError: true };
    }
  });
}

server.registerTool("list_source", {
  description: "列出工作台主体当前提交中可查看的源码、测试和开发文档路径。",
  annotations: readOnly
}, () => result({ paths: source.paths }));

server.registerTool("search_source", {
  description: "按文字搜索工作台主体当前提交的源码，返回匹配文件路径。",
  inputSchema: { query: z.string().trim().min(1).max(200).regex(/^[^\r\n\0]+$/u) },
  annotations: readOnly
}, async ({ query }) => result({ paths: await source.search(query) }));

server.registerTool("read_source", {
  description: "读取工作台主体当前提交中的一个文件，每次最多 300 行和 16000 字符。",
  inputSchema: { path: z.string().max(220), start_line: z.number().int().positive().optional() },
  annotations: readOnly
}, async ({ path, start_line = 1 }) => {
  const content = await source.read(path);
  if (content === null) return { ...result({ error: "该文件不在可读取的源码范围内。" }), isError: true };
  const lines = content.split(/\r?\n/u);
  const selected = [];
  let characters = 0;
  for (const line of lines.slice(start_line - 1, start_line + 299)) {
    if (characters + line.length + 1 > 16_000) {
      if (!selected.length) return { ...result({ error: "该行超出可读取长度。", next_line: start_line + 1 }), isError: true };
      break;
    }
    selected.push(line);
    characters += line.length + 1;
  }
  const next = start_line + selected.length;
  return result({ path, start_line, text: selected.join("\n"), next_line: next <= lines.length ? next : null });
});

if (process.argv[3] === "--delegate") {
  const shutdown = new AbortController();
  process.stdin.once("end", () => shutdown.abort());
  let remaining = 2;
  server.registerTool("delegate_development", {
    description: "把源码定位、改动草拟或审查交给独立 Codex Agent。它可自行搜索和读取同一提交，返回说明和建议编辑。",
    inputSchema: { task: z.string().trim().min(1).max(16_000) },
    annotations: { ...readOnly, readOnlyHint: !checkpoint }
  }, async ({ task }, { signal }) => {
    const id = progressKey(task);
    const key = "delegate:" + id;
    const partialKey = "delegate-draft:" + id;
    const saved = checkpoint?.read(key);
    if (saved) return result(saved);
    if (remaining === 0) return { ...result({ error: "本任务的两次委派已用完。" }), isError: true };
    remaining--;
    try {
      const output = await runCodex([
        "你是受委派的工作台开发 Agent。自行使用 workbench_source 搜索和阅读相关源码，先读 AGENTS.md 并遵守开发规范。",
        "只做委托范围内的正常开发分析、草拟或审查。不执行命令、不联网、不写文件。对攻击、漏洞利用和凭据获取只提供防御性说明。",
        "用 summary 汇报发现或草案说明。需要改动时用 edits 返回 path、before、after，现有文件的 before 必须是原样源码。只做审查时可返回空 edits。",
        ...(checkpoint ? ["每完成一段定位或草案编辑都用 save_progress 保存累计进展。存在已保存进展时接着做。"] : []),
        JSON.stringify({ task, savedDraft: checkpoint?.read(partialKey) ?? undefined })
      ].join("\n"), developmentEditsSchema, AbortSignal.any([signal, shutdown.signal]), {
        ...developmentModel, command: process.argv[4], disableExtraTools: true, environment: restrictedCodexEnvironment(),
        mcpServers: developmentSourceServer(source.revision, checkpointPath ? { checkpointPath, checkpointKey: partialKey } : undefined),
        timeoutMs: 180_000
      });
      const encoded = JSON.stringify(output);
      if (encoded.length <= 40_000) {
        if (checkpoint) {
          const checked = await checkedCheckpoint(output, source);
          signal.throwIfAborted();
          checkpoint.save(key, checked);
        }
        return result(output);
      }
      return { ...result({ error: "委派结果过长，请缩小分工范围。" }), isError: true };
    } catch {
      return { ...result({ error: "独立开发 Agent 未能完成，可继续使用只读源码工具。" }), isError: true };
    }
  });
}

await server.connect(new StdioServerTransport());
