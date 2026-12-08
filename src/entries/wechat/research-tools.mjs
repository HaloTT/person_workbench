const providers = {
  async tencent(symbol, start, end, signal, fetcher) {
    const url = new URL("https://web.ifzq.gtimg.cn/appstock/app/kline/kline");
    url.searchParams.set("param", [symbol, "day", start, end, 400].join(","));
    const payload = JSON.parse(await fetchText(url, signal, fetcher));
    return { url, entries: payload.code === 0 ? payload.data?.[symbol]?.day : null,
      row: entry => [entry[0], entry[2]] };
  },
  async sina(symbol, _start, _end, signal, fetcher) {
    const url = new URL("https://quotes.sina.cn/cn/api/jsonp_v2.php/var=/CN_MarketDataService.getKLineData");
    url.search = new URLSearchParams({ symbol, scale: "240", ma: "no", datalen: "1023" });
    const body = await fetchText(url, signal, fetcher);
    const match = /\bvar=\((\[[\s\S]*\])\);?\s*$/u.exec(body);
    return { url, entries: match ? JSON.parse(match[1]) : null, row: entry => [entry.day, entry.close] };
  },
};

async function fetchText(url, signal, fetcher) {
  const deadline = AbortSignal.timeout(8000);
  const response = await fetcher(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, redirect: "error" });
  if (!response.ok) throw new Error("行情源返回 HTTP " + response.status);
  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      bytes += next.value.byteLength;
      if (bytes > 750_000) throw new Error("行情响应超过容量上限");
      body += decoder.decode(next.value, { stream: true });
    }
    return body + decoder.decode();
  } finally {
    await reader.cancel();
  }
}

export function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}

export function validMarketSymbol(symbol) {
  return typeof symbol === "string" && /^(?:sh|sz)\d{6}$/u.test(symbol);
}

export async function dailyCloses({ symbol, start, end, provider = "auto", signal, fetcher = fetch }) {
  if (!validMarketSymbol(symbol) || !validDate(start) || !validDate(end) || start > end ||
      Date.parse(end) - Date.parse(start) > 400 * 86_400_000 ||
      (provider !== "auto" && !Object.hasOwn(providers, provider))) throw new Error("需要有效的沪深代码和不超过 400 天的日期区间。");
  const tried = [];
  let best;
  for (const name of provider === "auto" ? Object.keys(providers) : [provider]) {
    signal?.throwIfAborted();
    tried.push(name);
    try {
      const { url, entries, row } = await providers[name](symbol, start, end, signal, fetcher);
      if (!Array.isArray(entries)) continue;
      const values = new Map();
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const [date, value] = row(entry);
        const close = Number(value);
        if (validDate(date) && date >= start && date <= end && Number.isFinite(close) && close > 0) {
          if (values.has(date) && values.get(date) !== close) throw new Error("同一日期出现冲突行情");
          values.set(date, close);
        }
      }
      const closes = [...values].sort(([a], [b]) => a.localeCompare(b));
      if (!closes.length) continue;
      const result = { symbol, source: url.href, provider: name, basis: "unadjusted", closes };
      if (!best || closes.length > best.closes.length) best = result;
      // Market holidays can move the first or last date away from the requested bounds.
      const coveredEdges = Date.parse(closes[0][0]) - Date.parse(start) <= 8 * 86_400_000 &&
        Date.parse(end) - Date.parse(closes.at(-1)[0]) <= 8 * 86_400_000;
      if (coveredEdges) break;
    } catch {
      signal?.throwIfAborted();
    }
  }
  return best ? { ...best, tried } : { symbol, tried, error: "这些来源在指定日期内均未返回可用日线。" };
}

export function compareReturns(series, baseline, windows, end) {
  const required = Math.max(...windows) + 1;
  const first = series.closes.filter(([date]) => date <= end).slice(-required);
  const second = baseline.closes.filter(([date]) => date <= end).slice(-required);
  if (first.length !== required || second.length !== required || first.at(-1)[0] !== end ||
      first.some(([date], index) => date !== second[index][0])) {
    throw new Error("两组行情没有按交易日对齐或收盘数据不够。请核对交易日、日期范围与数据源。");
  }
  const [endDate, last] = first.at(-1);
  const indexLast = second.at(-1)[1];
  const round = value => Number(value.toFixed(4));
  const values = first.slice(0, -1).reverse().map(([baseDate, baseClose], offset) => {
    const position = first.length - offset - 2;
    const indexBase = second[position][1];
    const securityReturn = 100 * (last / baseClose - 1);
    const baselineReturn = 100 * (indexLast / indexBase - 1);
    return { sessions: offset + 1, start: first[position + 1][0], end: endDate, precedingCloseDate: baseDate,
      securityReturn, baselineReturn, difference: securityReturn - baselineReturn };
  });
  const display = result => ({ ...result, securityReturn: round(result.securityReturn),
    baselineReturn: round(result.baselineReturn), difference: round(result.difference) });
  return windows.map(window => {
    const within = values.slice(0, window);
    const max = within.reduce((a, b) => a.difference >= b.difference ? a : b);
    return { window, exact: display(within.at(-1)),
      max: display(max), maxLeavesAfterSessions: window - max.sessions + 1,
      min: display(within.reduce((a, b) => a.difference <= b.difference ? a : b)) };
  });
}

export function calculate(expression) {
  const tokens = expression.replace(/\s/gu, "").match(/(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|./gu) ?? [];
  const precedence = { "+": 1, "-": 1, "*": 2, "/": 2 };
  const operators = { "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b };
  let cursor = 0;
  function evaluate(level = 1) {
    const token = tokens[cursor++];
    let value;
    if (token === "-" || token === "+") value = (token === "-" ? -1 : 1) * evaluate(3);
    else if (token === "(") {
      value = evaluate();
      if (tokens[cursor++] !== ")") throw new Error("括号不匹配");
    } else value = /^\d|^\.\d/u.test(token ?? "") ? Number(token) : NaN;
    while (precedence[tokens[cursor]] >= level) {
      const operator = tokens[cursor++];
      value = operators[operator](value, evaluate(precedence[operator] + 1));
    }
    return value;
  }
  const value = evaluate();
  if (cursor !== tokens.length || !Number.isFinite(value)) throw new Error("只接受有限数值和带括号的加减乘除算式。");
  return value;
}
