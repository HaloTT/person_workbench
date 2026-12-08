import assert from "node:assert/strict";
import { test } from "node:test";
import { searchWechatWeb, WechatResearchError } from "../src/entries/wechat/web-search.mjs";
import { calculate, compareReturns, dailyCloses } from "../src/entries/wechat/research-tools.mjs";

test("WeChat web search cites only public pages observed in completed tool calls", async () => {
  const result = await searchWechatWeb("今天 CCTV-5 有什么节目？", { generate: async (prompt, _schema, signal, { onWebSearch }) => {
    assert.match(prompt, /今天 CCTV-5 有什么节目/u);
    assert.match(prompt, /"timeZone":"Asia\/Shanghai"/u);
    assert.equal(signal.aborted, false);
    onWebSearch({ action: { type: "open_page", url: "https://tv.example.com/schedule?d=20261202#cctv5" } });
    onWebSearch({ results: [{ url: "https://sports.example.com/schedule" }, { url: "http://127.0.0.1/private" }] });
    return { status: "complete", format: "text", answer: "19:30 女排联赛。", sources: ["https://not-searched.example.com/", "http://127.0.0.1/private",
      "https://tv.example.com/schedule?d=20261202&utm_source=openai", "https://sports.example.com/schedule"] };
  } });
  assert.equal(result, "19:30 女排联赛。\n\n来源\nhttps://tv.example.com/schedule?d=20261202\nhttps://sports.example.com/schedule");
});

test("WeChat retries when there are no confirmed sources and does not present an unsupported answer", async () => {
  let tries = 0;
  await assert.rejects(searchWechatWeb("今天有什么节目？", {
    generate: async () => { tries++; return { status: "complete", format: "text",
      answer: "这一条内容未经核实。", sources: ["https://tv.example.com/schedule"] }; },
  }), error => error instanceof WechatResearchError && /不同的公开来源/u.test(error.message)
    && !/这一条内容未经核实|https:/u.test(error.message));
  assert.equal(tries, 2);
});

test("a link-only request delivers a verified source even when the answer is empty", async () => {
  const link = "https://notice.example.com/report";
  const result = await searchWechatWeb("只发原公告链接。", {
    generate: async (_prompt, _schema, _signal, { onWebSearch }) => {
      onWebSearch({ action: { url: link } });
      return { status: "complete", format: "links", answer: "", sources: [link], missing: "" };
    }
  });
  assert.equal(result, link);
});

test("partial evidence survives a failed alternative and a primary timeout triggers a retry", async () => {
  const link = "https://notice.example.com/report";
  for (const firstHasEvidence of [true, false]) {
    let tries = 0;
    const attempts = [];
    const result = await searchWechatWeb("查两个有出处的数字。", {
      onActivity: (_type, stage) => attempts.push(stage),
      generate: async (_prompt, _schema, _signal, { onWebSearch }) => {
        const tryHasEvidence = ++tries === (firstHasEvidence ? 1 : 2);
        if (!tryHasEvidence) throw new DOMException("synthetic provider timeout", "TimeoutError");
        onWebSearch({ action: { url: link } });
        return { status: "partial", format: "text", answer: "第一个数字是 42。", sources: [link], missing: "第二个数字缺原始记录。" };
      }
    });
    assert.match(result, /42。[\s\S]*第二个数字缺原始记录/u);
    assert.deepEqual(attempts, ["尝试其他公开来源或计算方法"]);
  }
});

test("daily data tries an independent feed and returns only requested dated closes", async () => {
  const providers = [];
  const series = await dailyCloses({ symbol: "sz000001", start: "2026-11-23", end: "2026-11-24", fetcher: async url => {
    providers.push(url.hostname);
    if (providers.length === 1) throw new Error("unsupported feed");
    return new Response('/* synthetic */\nvar=([{"day":"2026-11-23","close":"10"},{"day":"2026-11-24","close":"11"},{"day":"2026-11-25","close":"12"}]);');
  }});
  assert.deepEqual(providers, ["web.ifzq.gtimg.cn", "quotes.sina.cn"]);
  assert.deepEqual(series.closes, [["2026-11-23", 10], ["2026-11-24", 11]]);
  assert.equal(series.basis, "unadjusted");
});

test("compare_returns uses matched closing dates and reports both requested and rolling intervals", () => {
  const end = "2026-11-25";
  const closes = values => ({ closes: values.map((price, index) => ["2026-11-" + (23 + index), price]) });
  const stock = closes([10, 8, 12]);
  const index = closes([100, 100, 105]);
  const [result] = compareReturns(stock, index, [2], end);
  assert.equal(result.exact.difference, 15);
  assert.deepEqual([result.max.sessions, result.max.difference], [1, 45]);
  assert.equal(result.maxLeavesAfterSessions, 2);
  assert.throws(() => compareReturns(stock, closes([100, 101]), [2], end), /没有按交易日对齐/u);
  assert.equal(calculate("(12/10-105/100)*100").toFixed(2), "15.00");
  assert.throws(() => calculate("process.exit()"), /只接受/u);
});

test("research accepts sources observed in the public market tool and tracks the calculation", async () => {
  const api = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=synthetic";
  const activities = [];
  const result = await searchWechatWeb("计算测试样本相对指数的窗口收益。", {
    onActivity: (_type, stage) => activities.push(stage),
    generate: async (_prompt, _schema, _signal, { onEvent }) => {
      const item = { type: "mcp_tool_call", server: "workbench_research", tool: "compare_period_returns",
        status: "completed", result: { content: [{type: "text", text: JSON.stringify({ sources: [api], values: [15] })}] } };
      onEvent({ type: "item.completed", item });
      return { status: "complete", format: "text", answer: "偏离 15 个百分点。", sources: [api], missing: "" };
    }
  });
  assert.match(result, /偏离 15 个百分点/u);
  assert.ok(result.includes(api));
  assert.deepEqual(activities, ["已根据公开数据完成计算"]);
});

test("a combined query retains dated comparisons and cites actual inputs even when both answer generations time out", async () => {
  const sources = ["https://quotes.example.com/security", "https://quotes.example.com/index"];
  const point = (sessions, difference) => ({ sessions, start: "2026-11-24", end: "2026-12-07", difference });
  const responses = [
    { security: "sz000001", benchmark: "sz399107", basis: "unadjusted", sources,
      values: [{ window: 10, exact: point(10, 72.25), max: point(8, 81.2), min: point(1, 3.4) }] },
    { security: "sh600000", benchmark: "sh000002", basis: "unadjusted", sources,
      values: [{ window: 10, exact: point(10, 61.32), max: point(10, 61.32), min: point(1, 4.2) }] },
  ];
  let attempts = 0;
  const result = await searchWechatWeb("查两个合成标的10日偏离值，还要卡几天的异动？", {
    generate: async (_prompt, _schema, _signal, { onEvent, onWebSearch }) => {
      if (++attempts === 1) {
        onWebSearch({ action: { url: sources[0] } });
        const checkpoint = { answer: "部分规则已核实。", sources: [sources[0]], missing: "其余条款仍待核对。" };
        for (const [tool, evidence] of [["record_findings", checkpoint], ...responses.map(data => ["compare_period_returns", data])]) {
          onEvent({ type: "item.completed", item: { type: "mcp_tool_call", server: "workbench_research",
            tool, status: "completed", result: { content: [{ type: "text", text: JSON.stringify(evidence) }] } } });
        }
      }
      throw new DOMException("synthetic model timeout", "TimeoutError");
    },
  });
  assert.equal(attempts, 2);
  assert.match(result, /部分规则已核实。[\s\S]*其余条款仍待核对。/u);
  assert.match(result, /2026-12-07/u);
  assert.match(result, /72\.25[\s\S]*81\.20[\s\S]*3 个交易日/u);
  assert.match(result, /61\.32[\s\S]*1 个交易日/u);
  assert.match(result, /只表示.*移出/u);
  for (const source of sources) assert.ok(result.includes(source));
});

test("a news checkpoint keeps its sourced text across timeouts and cannot register its own evidence", async () => {
  const known = "https://notice.example.com/original";
  const unknown = "https://other.example.com/unobserved";
  const result = await searchWechatWeb("先查公告，再核实后续。", {
    generate: async (_prompt, _schema, _signal, { onWebSearch, onEvent }) => {
      onWebSearch({ action: { url: known } });
      for (const [answer, source] of [["公告已经核实。", known], ["不应发出的结论。", unknown]]) {
        onEvent({ type: "item.completed", item: { type: "mcp_tool_call", server: "workbench_research",
          tool: "record_findings", status: "completed", result: { content: [
            { type: "text", text: JSON.stringify({ answer, sources: [source], missing: "后续情况仍需确认。" }) },
          ] } } });
      }
      throw new DOMException("synthetic provider timeout", "TimeoutError");
    },
  });
  assert.match(result, /公告已经核实。[\s\S]*后续情况仍需确认。/u);
  assert.match(result, /notice\.example\.com/u);
  assert.doesNotMatch(result, /不应发出的结论|unobserved/u);
});
