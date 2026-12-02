import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { renderVideoNote } from "../src/video-notes/render.mjs";

const example = JSON.parse(await readFile(new URL("../examples/note.json", import.meta.url), "utf8"));
const note = { ...example, highlights: [
  { start: 1.25, end: 3.75, title: "片段 <A>", summary: "第一段。" },
  { start: 6, end: 8.5, title: "片段 B", summary: "第二段。" }
] };
const output = resolve("dist", "preview.html");

test("HTTP video fragments work without enhancement and preserve signed parameters and fractional boundaries", async () => {
  const html = await renderVideoNote(note, { output, video: "https://example.test/movie.mp4?x=a%2Fb&y=b#old" });
  const list = html.match(/<ol class="segments" id="nativeSegments">([\s\S]*?)<\/ol>/)[1];
  const fragments = [...list.matchAll(/<video class="native-clip" src="([^"]+)" controls playsinline webkit-playsinline preload="none"/g)].map(match => match[1]);
  assert.deepEqual(fragments, ["1.25,3.75", "6,8.5"].map(times =>
    "https://example.test/movie.mp4?x=a%2Fb&amp;y=b#t=" + times));
  assert.match(list, /片段 &lt;A&gt;/);
  assert.match(list, /00:06–00:08/);
  for (const url of fragments) assert.ok(list.includes('href="' + url + '"'));
  assert.match(html, /id="interactiveSegments" hidden/);
  assert.match(html, /id="interactiveControls" hidden/);
});

test("embedded and unavailable originals keep their timestamps without duplicating bytes or creating empty players", async () => {
  const bytes = Buffer.from("synthetic test bytes");
  const embedded = await renderVideoNote(note, { output, embeddedVideo: { type: "video/mp4", bytes } });
  assert.equal(embedded.split(bytes.toString("base64")).length - 1, 1);
  assert.equal((embedded.match(/<video\b/g) ?? []).length, 1);
  assert.match(embedded, /时间码拖动进度条/);
  const empty = await renderVideoNote(note, { output });
  assert.match(empty, /class="screen" hidden/);
  assert.doesNotMatch(empty, /<video[^>]+controls|<video class="native-clip"/);
  assert.match(empty, /<p class="native-hint" id="nativeHint">阅读模式/);
  for (const page of [embedded, empty]) {
    assert.match(page.match(/id="nativeSegments">([\s\S]*?)<\/ol>/)[1], /00:01–00:03/);
  }
});
