import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createKnowledgeWiki } from "../src/knowledge/wiki.mjs";
import { createKnowledgeSearch } from "../src/knowledge/search.mjs";
import { openStore } from "../src/submissions/store.mjs";

const help = `用法：node scripts/workbench-knowledge.mjs <命令>
  sources [标题关键词]  查找最近的已归档视频与任务 UUID，最多 50 条
  source <任务 UUID>   读取已归档原作、笔记和逐段时间稿
  search <关键词>     同时检索视频片段、Wiki 知识点、历史问答、首次作答及掌握证据，可用空格分词
  list [关键词]       在页面标题、知识点、问答和关联页中检索，可用空格分隔多个词
  evidence [关键词]   检索答题证据，包括目标、知识点、结果和原片时间码
  goals              列出可关联的目标 ID 与名称
  observe            从标准输入读取一条自述、解释或实际应用记录，追加到目标的掌握证据
  observations [关键词] [--goal 目标ID] [--topic 知识点] [--offset 跳过条数]  查询历史观察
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
observe 输入示例：
{"goal_id":"<目标 ID>","topic":"镜头选择","kind":"application","text":"我在本次拍摄中用长焦隔离了背景。"}
kind 可填 self_report（自述）、explanation（解释）或 application（实际应用）。可提供带时区的 observed_at
和从 source 复制的 refs。省略观察时间时记录当前时间。同一次写入重试时，可传相同 id 和相同内容。
WORKBENCH_DATA_DIR 默认为仓库的 .workbench，页面文件保存在其 wiki 子目录。`;

const [command, ...args] = process.argv.slice(2);
let store;
try {
  if (!command || ["help", "-h", "--help"].includes(command)) {
    console.log(help);
  } else {
    const usage = { sources: [0, Infinity], source: [1, 1], read: [1, 1], list: [0, Infinity], evidence: [0, Infinity], search: [1, Infinity],
      goals: [0, 0], observations: [0, Infinity], observe: [0, 0], save: [0, 0], check: [0, 0] };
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
    if (command === "save" || command === "observe") {
      const input = JSON.parse(readFileSync(0, "utf8").replace(/^\uFEFF/, ""));
      result = command === "save" ? wiki.save(input) : store.mastery.record(input);
    }
    else if (command === "goals") result = store.goals.list().map(({ id, title, active }) => ({ id, title, active }));
    else if (command === "observations") {
      const { values, positionals } = parseArgs({ args, allowPositionals: true,
        options: { goal: { type: "string" }, topic: { type: "string" }, offset: { type: "string" } } });
      result = store.mastery.list({ goalId: values.goal, topic: values.topic, query: positionals.join(" "),
        offset: Number(values.offset ?? 0) });
    }
    else if (command === "search") result = createKnowledgeSearch({ wiki, store })(args.join(" "));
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
