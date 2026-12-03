import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { port: { type: "string", default: "8791" }, output: { type: "string" } } });
const files = ["html", "css", "js"].map(ext => new URL(`../src/entries/web/workbench-home-prototype.${ext}`, import.meta.url));
const [template, css, js] = await Promise.all(files.map(file => readFile(file, "utf8")));
const html = template.replace("<!-- prototype stylesheet -->", () => `<style>\n${css}</style>`)
  .replace("<!-- prototype script -->", () => `<script>\n${js}</script>`);

if (values.output) {
  await writeFile(values.output, html);
} else {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("请输入有效的预览端口。");
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    if (pathname !== "/" || !["GET", "HEAD"].includes(req.method)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer" }).end(req.method === "HEAD" ? undefined : html);
  });
  server.listen(port, "127.0.0.1", () => console.log(`首页原型 http://127.0.0.1:${port}/`));
}
