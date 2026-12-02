import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderVideoNote } from "../src/video-notes/render.mjs";

async function main() {
  const { values, positionals } = parseArgs({
    options: { video: { type: "string" }, poster: { type: "string" } },
    allowPositionals: true
  });
  if (positionals.length !== 2) {
    throw new Error("用法 node scripts/build-note.mjs <笔记.json> <输出.html> [--video <文件或 HTTPS URL>] [--poster <文件或 HTTPS URL>]");
  }
  const [input, destination] = positionals;
  const output = resolve(destination);
  const json = await readFile(input, "utf8");
  const note = JSON.parse(json.replace(/^\uFEFF/, ""));
  const html = await renderVideoNote(note, { output, ...values });
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, html, "utf8");
  console.log(output);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
