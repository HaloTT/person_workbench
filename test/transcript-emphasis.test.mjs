import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";
import { renderVideoNote, validateVideoNote } from "../src/video-notes/render.mjs";
import { transcriptEmphasis } from "../src/video-notes/transcript-emphasis.mjs";

const source = { platform: "upload", id: "a".repeat(64), title: "合成灯光演示" };
const note = { title: source.title, summary: "练习控制拍摄参数。", source,
  highlights: [{ start: 2, end: 6, title: "锁定曝光补偿", summary: "比较同一物体时锁定曝光补偿。" }] };
const output = { output: "synthetic-note.html" };

test("cleaning extracts optional exact phrases in the same pass and never rewrites transcript text", async () => {
  const row = { start: 2.125, end: 5.875, text: "在仪表上读出 <12%>，条件不变。" };
  let requests = 0;
  const result = await summarizeWithCodex({ source, transcript: [row] }, { generate: async (prompt, schema) => {
    requests++;
    assert.equal(schema.properties.emphasis.maxItems, 8);
    assert.match(prompt, /保留否定词和单位/);
    return { title: "测量", summary: "仪表读数。", tags: [], transcript: [], cleaned_rows: [{ row: 1, text: row.text }],
      highlights: [{ first_row: 1, last_row: 1, title: "仪表", summary: "读出数值。" }],
      emphasis: [{ row: 1, phrase: "不存在" }, { row: 3, phrase: "条件不变" }, { row: 1, phrase: "<12%>" }, { row: 1, phrase: "<12%>" }] };
  } });
  assert.equal(requests, 1);
  assert.deepEqual(result.cleaned_transcript, [{ ...row, emphasis: ["<12%>"] }]);
  assert.equal(Object.hasOwn(result, "emphasis"), false);
  const html = await renderVideoNote({ ...result, source }, output);
  assert.match(html, /data-start="2\.125" data-end="5\.875"[^>]*>[\s\S]*?在仪表上读出 <mark class="transcript-emphasis">&lt;12%&gt;<\/mark>，条件不变。/);
  assert.throws(() => validateVideoNote({ ...note, cleaned_transcript: [{ ...row, emphasis: ["不存在"] }] }), /原文短语/);
});

test("existing notes derive static yellow marks from timed personal and general clips; unrelated repeated terms remain plain", async () => {
  const rows = [{ start: 0, end: 2, text: "这句闲聊中也会提到锁定曝光补偿。" },
    { start: 2, end: 6, text: "拍产品之前，先锁定曝光补偿，然后再进行下一步。" },
    { start: 19, end: 23, text: "第二次尝试时，不要启用锐化。" }];
  const point = { goal_id: "847d6827-1e68-47f2-ab35-957f678589e6", goal_title: "拍摄", title: "启用锐化", coverage: "unknown",
    reason: "对照拍摄条件。", start: 19, end: 23 };
  const html = await renderVideoNote({ ...note, cleaned_transcript: rows, personal_points: [point] }, output);
  const transcript = html.split('<details id="transcript">')[1].split("</details>")[0];
  assert.match(transcript, /这句闲聊中也会提到锁定曝光补偿。/);
  assert.match(transcript, /<mark class="transcript-emphasis">锁定曝光补偿<\/mark>/);
  assert.match(transcript, /<mark class="transcript-emphasis">不要启用锐化<\/mark>/);
  assert.match(html, /\.transcript-line\[aria-current=true\] \{ background:var\(--wash\)/);
  assert.match(html, /mark\.transcript-emphasis \{ background:#ffe589/);
});

test("older condensed-only notes keep their label; emissions are bounded and do not introduce markup from input", async () => {
  const sections = [{ heading: "实操", text: "先锁定曝光补偿，然后比较 <script> 与纸卡。" }];
  const html = await renderVideoNote({ ...note, transcript: sections }, output);
  assert.match(html, /<summary>精炼文字稿<\/summary>/);
  assert.doesNotMatch(html, /<details id="transcript">/);
  assert.match(html, /<mark class="transcript-emphasis">锁定曝光补偿<\/mark>/);
  assert.match(html, /比较 &lt;script&gt; 与纸卡/);
  const rows = Array.from({ length: 32 }, (_, i) => ({ start: i, end: i + 0.5, text: `请记录指标${i}的观察结果。`, emphasis: [`指标${i}`] }));
  const terms = transcriptEmphasis(rows, note).flat();
  assert.equal(terms.length, 8);
  const filler = { ...note, highlights: [{ start: 0, end: 8, title: "AI", summary: "可以。" }] };
  assert.deepEqual(transcriptEmphasis([{ start: 1, end: 2, text: "这里可以说 training。" }], filler), [[]]);
});
