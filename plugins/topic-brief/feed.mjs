import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns";
import https from "node:https";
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

export function parseFeed(xml, source, onInvalid) {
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
      } else onInvalid?.();
      item = undefined;
    }
    stack.pop();
  });
  parser.write(xml).close();
  return entries;
}

// Check the actual connection address, including DNS answers for web-entered hosts.
const excluded = new BlockList();
for (const [base, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 3]]) excluded.addSubnet(base, bits);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
excluded.addSubnet("2002::", 16, "ipv6");

export function publicAddress({ address, family }) {
  return family === 4 ? !excluded.check(address) :
    globalV6.check(address, "ipv6") && !excluded.check(address, "ipv6");
}

function publicLookup(host, options, done) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error);
    const allowed = addresses.filter(publicAddress);
    if (!allowed.length) return done(new Error("订阅地址不公开。"));
    if (options.all) done(null, allowed);
    else done(null, allowed[0].address, allowed[0].family);
  });
}

export async function readFeed(source, signal, onInvalid) {
  const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const url = publicLink(source.url);
  if (!url) throw new Error("需要公开 HTTPS 订阅源。");
  try {
    const response = await new Promise((resolve, reject) => {
      https.get(url, { signal: request, agent: false, lookup: publicLookup,
        headers: { accept: "application/atom+xml, application/rss+xml, application/xml, text/xml" } }, resolve)
        .on("error", reject);
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new Error("订阅源暂不可读。");
    }
    if (Number(response.headers?.["content-length"]) > maxBytes) {
      response.destroy();
      throw Object.assign(new Error("订阅源超过 1 MiB。"), { code: "LARGE_FEED" });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.byteLength;
      if (size > maxBytes) throw Object.assign(new Error("订阅源超过 1 MiB。"), { code: "LARGE_FEED" });
      chunks.push(chunk);
    }
    try {
      return parseFeed(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), source, onInvalid);
    } catch (cause) {
      throw Object.assign(new Error("订阅源格式无效。", { cause }), { code: "INVALID_FEED" });
    }
  } catch (error) {
    request.throwIfAborted();
    throw error;
  }
}
