import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { port: { type: "string", default: "8791" }, output: { type: "string" } } });
function readAsset(name) {
  return readFile(new URL(`../src/entries/web/workbench-home-${name}`, import.meta.url), "utf8");
}

const [template, shellCss, shellJs, commandCss, dashboardCss, dashboardCommandCss, dashboardJs, paletteCss, paletteJs, ambientCss, ambientJs, appearanceCss] = await Promise.all([
  readAsset("prototype.html"), readAsset("prototype.css"), readAsset("prototype.js"), readAsset("command.css"),
  readAsset("dashboard.css"), readAsset("dashboard-command.css"), readAsset("dashboard.js"),
  readAsset("palette.css"), readAsset("palette.js"), readAsset("ambient.css"), readAsset("ambient.js"),
  readAsset("appearance.css"),
]);

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const js = shellJs.replace("./workbench-home-dashboard.js", moduleUrl(dashboardJs))
  .replace("./workbench-home-palette.js", moduleUrl(paletteJs))
  .replace("./workbench-home-ambient.js", moduleUrl(ambientJs));
const css = [shellCss, commandCss, dashboardCss, dashboardCommandCss, paletteCss, ambientCss, appearanceCss].join("\n");
const html = template.replace("<!-- prototype stylesheet -->", () => `<style>\n${css}</style>`)
  .replace("<!-- prototype script -->", () => `<script type="module">\n${js}</script>`);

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
