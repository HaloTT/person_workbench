import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { openStore } from "../src/submissions/store.mjs";

const help = `用法：node scripts/workbench-knowledge.mjs <命令>
  sources [标题关键词]  查找最近的已归档视频与任务 UUID，最多 50 条
  source <任务 UUID>   读取已归档原作、笔记和逐段时间稿
  list [关键词]       在页面标题、知识点、问答和关联页中检索，可用空格分隔多个词
  evidence [关键词]   检索答题证据，包括目标、知识点、结果和原片时间码
  read <页面名>       读取页面 JSON 和当前 revision
  save               从标准输入读取一页完整 JSON，核验原片引用并保存 Markdown
  check              检查库中来源、页间链接和孤立页面，有错误时退出码为 1

save 输入示例（UUID 和起止秒数均须从 source 复制）：
{"name":"示例主题","kind":"topic","points":[{"text":"有依据的要点","refs":[{"task_id":"<任务 UUID>","start":12,"end":17.5}]}],"questions":[],"related":[]}
name 为不带 .md 的页面名。kind 可选，默认为 topic，独立问答页可用 qa。
points、questions、related 缺省为空；至少要有一个知识点或一组问答。
问答格式为 {"question":"问题","answer":"答复","refs":[]}，没有原片依据时显示待核实。
refs 各区间须精确匹配时间稿或笔记精华的一整段。related 是其他页面名称的数组。
更新已有页面时传回 read 给出的 revision 到 base_revision，并保留仍需要的完整内容。
WORKBENCH_DATA_DIR 默认为仓库的 .workbench，页面文件保存在其 wiki 子目录。`;

const [command, ...args] = process.argv.slice(2);
let store;
try {
  if (!command || ["help", "-h", "--help"].includes(command)) {
    console.log(help);
  } else {
    const usage = { sources: [0, Infinity], source: [1, 1], read: [1, 1], list: [0, Infinity], evidence: [0, Infinity],
      save: [0, 0], check: [0, 0] };
    const count = Object.hasOwn(usage, command) && usage[command];
    if (!count || args.length < count[0] || args.length > count[1]) throw new Error("命令或参数不正确。使用 --help 查看示例。");
    const defaultDirectory = fileURLToPath(new URL("../.workbench", import.meta.url));
    if (!process.env.WORKBENCH_DATA_DIR) {
      try { process.loadEnvFile(join(defaultDirectory, "local.env")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const dataDirectory = resolve(process.env.WORKBENCH_DATA_DIR || defaultDirectory);
    store = openStore(join(dataDirectory, "workbench.sqlite"));
    const wiki = createKnowledgeWiki({ dataDirectory, store });
    let result;
    if (command === "save") result = wiki.save(JSON.parse(readFileSync(0, "utf8").replace(/^\uFEFF/, "")));
    else if (command === "sources") result = store.listArchivedSources(args.join(" "));
    else if (command === "list") result = wiki.list(args.join(" "));
    else if (command === "evidence") result = store.readingFeedback.listEvidence({ query: args.join(" ") });
    else result = wiki[command](...args);
    console.log(JSON.stringify(result, null, 2));
    if (command === "check" && !result.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { store?.close(); }
