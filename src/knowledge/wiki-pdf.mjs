import { parentPort, workerData } from "node:worker_threads";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

// Uploaded documents are never URLs. Keep fonts, character maps and decoders local too.
const root = dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/package.json"))).replaceAll("\\", "/");
const task = getDocument({
  data: workerData, useWorkerFetch: false, useSystemFonts: false, enableXfa: false,
  verbosity: 0, maxImageSize: 16_000_000, disableAutoFetch: true, disableStream: true,
  cMapUrl: root + "/cmaps/", cMapPacked: true,
  standardFontDataUrl: root + "/standard_fonts/", wasmUrl: root + "/wasm/"
});

try {
  const pdf = await task.promise;
  if (pdf.numPages > 200) throw new RangeError("PDF 超过 200 页，请分段导入。");
  const pages = [];
  let scanned = 0;
  let characters = 0;
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const text = content.items.map(item => item.str + (item.hasEOL ? "\n" : "")).join("").trim();
    characters += text.length;
    if (characters > 500_000) throw new RangeError("PDF 正文超过 50 万字符，请分段导入。");
    if (text) {
      pages.push(text);
    } else {
      if (++scanned > 10) throw new RangeError("PDF 中有超过 10 张无文字层的页面，请分段导入。");
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1800 / Math.max(width, height) });
      const target = pdf.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      try {
        await page.render({ canvas: target.canvas, canvasContext: target.context, viewport }).promise;
        pages.push(target.canvas.toBuffer("image/png"));
      } finally { pdf.canvasFactory.destroy(target); }
    }
    page.cleanup();
  }
  parentPort.postMessage({ pages });
} catch (error) {
  parentPort.postMessage({ error: error instanceof RangeError && error.message.startsWith("PDF ") ?
    error.message : "无法读取 PDF，请确认文件完整且未加密，或粘贴可复制的文字。" });
} finally {
  await task.destroy();
}
