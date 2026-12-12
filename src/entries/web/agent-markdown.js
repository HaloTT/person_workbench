// Model output stays text. Only this small set of Markdown constructs creates DOM nodes.
function add(parent, tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function inline(parent, text) {
  const token = /`([^`]+)`|\*\*([^*]+)\*\*|(?<!!)\[([^\[\]]+)\]\((https?:\/\/[^\s()\\<>]+)\)/gi;
  let offset = 0;
  for (const match of text.matchAll(token)) {
    if (match.index > offset) parent.append(text.slice(offset, match.index));
    const [raw, code, bold, label, href] = match;
    if (code) add(parent, "code", code);
    else if (bold) add(parent, "strong", bold);
    else {
      const url = URL.canParse(href) && new URL(href);
      if (url && !url.username && !url.password) {
        const link = add(parent, "a", label);
        link.href = url.href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      } else parent.append(raw);
    }
    offset = match.index + raw.length;
  }
  if (offset < text.length) parent.append(text.slice(offset));
}

export function agentCopyButton(text, label = "复制") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "agent-copy";
  button.textContent = label;
  button.setAttribute("aria-live", "polite");
  let reset;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "已复制";
    } catch {
      button.textContent = "请手动复制";
    }
    clearTimeout(reset);
    reset = setTimeout(() => { button.textContent = label; }, 2000);
  });
  return button;
}

function cells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
}

function tableRow(table, line, tag) {
  const row = add(table, "tr");
  for (const cell of cells(line)) inline(add(row, tag), cell);
}

export function renderAgentMarkdown(text) {
  const result = document.createElement("div");
  result.className = "agent-markdown";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let group;
  for (let i = 0; i < lines.length;) {
    const line = lines[i++].trim();
    const item = /^(?:[-+*]|(\d{1,9})[.)])\s+(.+)$/.exec(line);
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (line.startsWith("```")) {
      const start = i;
      while (i < lines.length && lines[i].trim() !== "```") i++;
      const code = lines.slice(start, i++).join("\n");
      const box = add(result, "div");
      box.className = "agent-code";
      const bar = add(box, "div");
      add(bar, "span", line.slice(3).trim() || "代码");
      bar.append(agentCopyButton(code, "复制代码"));
      const pre = add(box, "pre");
      pre.tabIndex = 0;
      add(pre, "code", code);
    } else if (heading) {
      inline(add(result, "h" + Math.min(6, heading[1].length + 2)), heading[2]);
    } else if (item) {
      const tag = item[1] ? "ol" : "ul";
      if (group?.localName !== tag) {
        group = add(result, tag);
        if (item[1]) group.start = Number(item[1]);
      }
      inline(add(group, "li"), item[2]);
      continue;
    } else if (line.includes("|") && lines[i]?.includes("|") &&
        cells(lines[i]).every(cell => /^:?-{3,}:?$/.test(cell))) {
      i++;
      const scroller = add(result, "div");
      scroller.className = "agent-table";
      scroller.tabIndex = 0;
      const table = add(scroller, "table");
      tableRow(add(table, "thead"), line, "th");
      const body = add(table, "tbody");
      while (i < lines.length && lines[i].includes("|")) tableRow(body, lines[i++], "td");
    } else if (line) {
      const quote = line.startsWith(">");
      const tag = quote ? "blockquote" : "p";
      if (group?.localName !== tag) group = add(result, tag);
      else group.append("\n");
      inline(group, quote ? line.slice(1).trim() : line);
      continue;
    }
    group = null;
  }
  return result;
}
