import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { calculate, compareReturns, dailyCloses, validDate, validMarketSymbol } from "../src/entries/wechat/research-tools.mjs";

const server = new McpServer({ name: "workbench-research", version: "1.0.0" });
const date = z.string().refine(validDate, "使用 YYYY-MM-DD 的有效日期");
const symbol = z.string().refine(validMarketSymbol, "沪深行情代码须带 sh 或 sz 前缀");
const readonly = { readOnlyHint: true, destructiveHint: false };
const series = new Map();
const output = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const error = message => ({ ...output({ error: message }), isError: true });

server.registerTool("daily_closes", {
  description: "查询公开沪深股票和指数的不复权收盘日线，每个代码独立核验。auto 会在首选来源不可用时尝试第二个来源；复核时可指定 tencent 或 sina。返回实际日期范围、来源、seriesId 和收盘价，seriesId 可直接用于区间计算。",
  inputSchema: { symbols: z.array(symbol).min(1).max(8), start: date, end: date, provider: z.enum(["auto", "tencent", "sina"]).optional() },
  annotations: { ...readonly, openWorldHint: true },
}, async ({ symbols, start, end, provider }, { signal }) => {
  const results = await Promise.all([...new Set(symbols)].map(async symbol => {
    const seriesId = [symbol, start, end, provider ?? "auto"].join(":");
    const saved = series.get(seriesId);
    if (saved) return { ...saved, seriesId };
    try {
      const data = await dailyCloses({ symbol, start, end, provider, signal });
      if (!data.closes) return data;
      series.set(seriesId, data);
      return { ...data, seriesId };
    } catch (cause) {
      signal.throwIfAborted();
      return { symbol, error: cause.message };
    }
  }));
  return output({ series: results, sources: results.flatMap(row => row.source ? [row.source] : []) });
});

server.registerTool("compare_period_returns", {
  description: "对齐两条日线，以给定交易日为末日。对每个窗口返回整段涨跌幅差，以及以同日为末日、最多 N 个交易日的最大和最小涨跌幅差。maxLeavesAfterSessions 是这次最大值的起点完全移出对应窗口所需的新增交易日数。它不预测后续价格、监管状态或何时解除。需要 N+1 个相同交易日的收盘价。工具不决定交易所口径、复权规则或起算日。",
  inputSchema: { security: z.string().max(100), benchmark: z.string().max(100), end: date,
    windows: z.array(z.number().int().min(1).max(120)).min(1).max(8) },
  annotations: { ...readonly, openWorldHint: false },
}, ({ security, benchmark, end, windows }) => {
  const first = series.get(security);
  const second = series.get(benchmark);
  if (!first || !second) return error("请使用此前 daily_closes 返回的两条 seriesId。");
  try {
    return output({ security: first.symbol, benchmark: second.symbol, basis: first.basis,
      values: compareReturns(first, second, windows, end), sources: [first.source, second.source] });
  } catch (cause) { return error(cause.message); }
});

server.registerTool("record_findings", {
  description: "在继续查剩余问题前，将已核实的微信答复文字和出处交给当前接收器。助手机制会校验链接。每次提交应包含目前所有已核实的部分。只处理本次请求的内存进度。",
  inputSchema: { answer: z.string().trim().min(1).max(1800), sources: z.array(z.string().max(500)).min(1).max(8),
    missing: z.string().trim().min(1).max(350) },
  annotations: { ...readonly, openWorldHint: false },
}, findings => output(findings));

server.registerTool("calculate", {
  description: "对已核实的数字计算带括号的加、减、乘、除；可一次计算多条表达式。不执行代码。",
  inputSchema: { expressions: z.array(z.string().max(300)).min(1).max(20) },
  annotations: { ...readonly, openWorldHint: false },
}, ({ expressions }) => {
  try { return output({ results: expressions.map(expression => ({ expression, value: calculate(expression) })) }); }
  catch (cause) { return error(cause.message); }
});

await server.connect(new StdioServerTransport());
