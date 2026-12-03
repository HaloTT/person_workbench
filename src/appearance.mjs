import { readFileSync } from "node:fs";

const style = readFileSync(new URL("./appearance.css", import.meta.url), "utf8");
const script = readFileSync(new URL("./appearance.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const beijingHour = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Shanghai", hour: "2-digit", hourCycle: "h23",
});
const staticStyle = /<style id="wb-appearance" data-wb-static="(light|dark)">[\s\S]*?<\/style>/;

export function addAppearance(html, { css = "", interactive = true } = {}) {
  if (!/<\/head\s*>/i.test(html)) return html;
  const combined = `${style}\n${css}`;
  if (interactive) {
    if (html.includes('id="wb-appearance"')) return html;
    return html.replace(/<\/head\s*>/i, () =>
      `<style id="wb-appearance">\n${combined}\n</style>\n<script>${script}</script>\n</head>`);
  }
  const hour = Number(beijingHour.format(new Date()));
  const theme = hour >= 6 && hour < 18 ? "light" : "dark";
  const existing = staticStyle.exec(html);
  if (existing?.[1] === theme || (!existing && html.includes('id="wb-appearance"'))) return html;
  const themed = (theme === "dark" ? combined.replaceAll('[data-wb-theme="dark"]', "") : combined)
    .replaceAll(":root[data-wb-theme]", ":root");
  const block = `<style id="wb-appearance" data-wb-static="${theme}">\n${themed}\n</style>`;
  return existing ? html.replace(staticStyle, () => block)
    : html.replace(/<\/head\s*>/i, () => `${block}\n</head>`);
}
