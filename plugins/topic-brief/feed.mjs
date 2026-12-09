import { isIP } from "node:net";
import { SaxesParser } from "saxes";

const atom = "http://www.w3.org/2005/Atom";
const maxBytes = 1024 * 1024;

export function publicLink(text, base) {
  if (typeof text !== "string" || !text.trim() || !URL.canParse(text, base)) return null;
  const url = new URL(text, base);
  const host = url.hostname.replace(/\.$/u, "");
  if (url.protocol !== "https:" || url.username || url.password || url.port || !host.includes(".") ||
      isIP(host) || host.startsWith("[") || /\.(?:local|localhost|internal|lan|home\.arpa)$/iu.test(host)) return null;
  return url.href.length <= 600 ? url.href : null;
}

function articleKey(link) {
  const url = new URL(link);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/iu.test(key)) url.searchParams.delete(key);
  }
  return url.href;
}

function plain(value) {
  return (value ?? "").replace(/<[^>]*>/gu, " ").replace(/[\s\p{Cc}]+/gu, " ").trim();
}

export function parseFeed(xml, source) {
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  const entries = [];
  let mode, item, entryDepth, field;
  parser.on("doctype", () => { throw new Error("订阅源不能包含 DTD。"); });
  parser.on("opentag", node => {
    const parent = stack.at(-1);
    const xmlBase = node.attributes["xml:base"]?.value;
    const inherited = parent ? parent.base : source.url;
    const base = xmlBase ? publicLink(xmlBase, inherited) ?? undefined : inherited;
    stack.push({ local: node.local, base });
    if (stack.length === 1) {
      if (node.local === "rss" && !node.uri) mode = "rss";
      else if (node.local === "feed" && node.uri === atom) mode = "atom";
      else throw new Error("需要 RSS 2.0 或 Atom 1.0 订阅源。");
    }
    const rssItem = mode === "rss" && stack.length === 3 && parent.local === "channel" && node.local === "item" && !node.uri;
    const atomEntry = mode === "atom" && stack.length === 2 && node.local === "entry" && node.uri === atom;
    if (rssItem || atomEntry) {
      item = {};
      entryDepth = stack.length;
    } else if (item && stack.length === entryDepth + 1 && (mode === "atom" ? node.uri === atom : !node.uri)) {
      field = { name: node.local, text: "", base };
      if (mode === "atom" && node.local === "link") {
        const relation = node.attributes.rel?.value ?? "alternate";
        const type = node.attributes.type?.value;
        if (relation === "alternate" && (!type || type === "text/html" || type === "application/xhtml+xml")) {
          item.url ??= publicLink(node.attributes.href?.value, base);
        }
      }
    }
  });
  const append = text => { if (field) field.text += text; };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (field && stack.length === entryDepth + 1) {
      if (field.name === "link" && mode === "rss") item.url = publicLink(field.text.trim(), field.base);
      else if (["title", "published", "updated", "pubDate", "summary", "description"].includes(field.name)) {
        item[field.name] = plain(field.text);
      }
      field = undefined;
    } else if (item && stack.length === entryDepth) {
      const date = (item.published || item.pubDate || item.updated)?.replace(/\s*\([^()]*\)\s*$/u, "");
      const time = /(?:Z|GMT|UT|[ECMP][DS]T|[+-]\d\d:?\d\d)$/iu.test(date ?? "") ? Date.parse(date) : NaN;
      if (item.title && item.url && Number.isFinite(time)) {
        entries.push({ title: item.title.slice(0, 180), summary: (item.summary ?? item.description ?? "").slice(0, 1500),
          source: source.name, url: item.url, key: articleKey(item.url), time });
      }
      item = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return entries;
}

export async function readFeed(source, signal) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const response = await fetch(source.url, { signal: request, redirect: "error",
    headers: { accept: "application/atom+xml, application/rss+xml, application/xml, text/xml" } });
  if (!response.ok || Number(response.headers.get("content-length")) > maxBytes || !response.body) {
    await response.body?.cancel();
    throw new Error("订阅源暂不可读或超过 1 MiB。");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("订阅源超过 1 MiB。");
    chunks.push(chunk);
  }
  return parseFeed(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), source);
}
