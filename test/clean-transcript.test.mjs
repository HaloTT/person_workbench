import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/entries/mcp.mjs";
import { openStore } from "../src/submissions/store.mjs";
import { createWorkbench } from "../src/submissions/workbench.mjs";
import { summarizeWithCodex } from "../src/video-notes/codex-summary.mjs";

const source = { platform: "upload", id: "a".repeat(64), title: "合成录屏" };
const raw = [
  { start: 1.125, end: 3.625, text: "嗯，目标是 <A>。" },
  { start: 4, end: 5.5, text: "呃，嗯。" },
  { start: 6, end: 6.5, text: "门口的外卖到了。" },
  { start: 7.25, end: 9.875, text: "嗯，只在周三运行。" }
];

function sampleResponse(prompt) {
  const { rows, sections } = JSON.parse(prompt.split("\n").at(-1));
  if (sections) return sections.at(-1);
  const cleaned_rows = rows.map(({ row, text }) => ({
    row, text: ["呃，嗯。", "门口的外卖到了。"].includes(text) ? "" : text.replace(/^嗯，/, "")
  }));
  const last = rows.findLast((_, i) => cleaned_rows[i].text);
  return {
    title: "示例", tags: [], summary: last?.text ?? "无实质内容",
    highlights: last ? [{ first_row: last.row, last_row: last.row, title: "末段条件", summary: last.text }] : [],
    transcript: last ? [{ heading: "条件", text: "保留限定条件。" }] : [], cleaned_rows
  };
}

test("long recordings retain every cleaned row and propagate the last highlight through overview reduction", async () => {
  const transcript = Array.from({ length: 557 }, (_, i) => ({
    start: i * 3 + 0.125, end: i * 3 + 1.875, text: `嗯，第 ${i + 1} 段。`
  }));
  const rowsSeen = [];
  let merges = 0;
  const generate = async (prompt) => {
    const input = JSON.parse(prompt.split("\n").at(-1));
    if (input.rows) rowsSeen.push(...input.rows.map(({ row }) => row));
    if (input.sections) merges++;
    return sampleResponse(prompt);
  };
  const note = await summarizeWithCodex({ source, transcript }, { generate });
  assert.deepEqual(rowsSeen, transcript.map((_, i) => i + 1));
  assert.ok(merges >= 2);
  assert.deepEqual(note.cleaned_transcript, transcript.map(({ start, end, text }) => ({ start, end, text: text.slice(2) })));
  assert.equal(note.summary, transcript.at(-1).text);
  assert.equal(note.highlights[0].end, transcript.at(-1).end);
  assert.equal(note.highlights[0].start, transcript.at(-1).start);
});

test("an incomplete or reordered model response is rejected, including a missing last row", async () => {
  for (const change of [(rows) => rows.slice(0, -1), (rows) => rows.toReversed()]) {
    await assert.rejects(summarizeWithCodex({ source, transcript: raw }, {
      generate: async (prompt) => {
        const note = sampleResponse(prompt);
        return { ...note, cleaned_rows: change(note.cleaned_rows) };
      }
    }), /未完整对应/);
  }
  await assert.rejects(summarizeWithCodex({ source, transcript: [{ start: 0, end: 2, text: "甲".repeat(12_001) }] },
    { generate: () => assert.fail("unbounded input was sent") }), /第 1 段太长/);
});

test("explicitly omitted rows and whole filler-only chunks leave original evidence available", async () => {
  const input = Array.from({ length: 60 }, (_, i) => ({ start: i, end: i + 0.5, text: "呃，嗯。" }));
  await assert.rejects(summarizeWithCodex({ source, transcript: input }, { generate: sampleResponse }), /完整时间稿仍可查看/);
  const last = { start: 85, end: 86.25, text: "仅限晴天。" };
  const result = await summarizeWithCodex({ source, transcript: [...input, last] }, { generate: sampleResponse });
  assert.deepEqual(result.cleaned_transcript, [last]);
  assert.equal(result.highlights[0].start, 85);
});

test("MCP verifies retained source anchors before archiving; original, cleaned and condensed views remain distinct", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "workbench-cleaned-"));
  const store = openStore(join(directory, "test.sqlite"));
  const workbench = createWorkbench({ store, dataDirectory: directory });
  const server = createMcpServer(workbench);
  const client = new Client({ name: "cleaned-transcript-test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    await workbench.close();
    await rm(directory, { recursive: true, force: true });
  });
  await server.connect(serverSide);
  await client.connect(clientSide);
  const task = store.registerSource("upload:" + source.id, source);
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), raw);
  const note = await summarizeWithCodex({ source, transcript: raw }, { generate: sampleResponse });
  const save = (cleaned_transcript) => client.callTool({ name: "save_video_note",
    arguments: { task_id: task.id, ...note, cleaned_transcript } });
  assert.deepEqual(note.cleaned_transcript, [raw[0], raw.at(-1)].map((row) => ({ ...row, text: row.text.slice(2) })));
  const repeated = await save([note.cleaned_transcript[0], ...note.cleaned_transcript]);
  assert.equal(repeated.isError, true);
  const reversed = await save(note.cleaned_transcript.toReversed());
  assert.equal(reversed.isError, true);
  const shifted = await save(note.cleaned_transcript.map((row) => ({ ...row, start: row.start + 0.001 })));
  assert.equal(shifted.isError, true);
  assert.equal(store.findById(task.id).status, "ready");
  const markedRows = note.cleaned_transcript.map((row, i) => i === 1 ? { ...row, emphasis: ["只在周三"] } : row);
  const saved = await save(markedRows);
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual(workbench.getTranscript(task.id).transcript, raw);
  const stored = store.findById(task.id).note;
  assert.deepEqual(stored.cleaned_transcript, markedRows);
  const archive = JSON.parse(await readFile(saved.structuredContent.note_path, "utf8"));
  assert.deepEqual(archive, stored);
  const page = await readFile(saved.structuredContent.reading_path, "utf8");
  assert.match(page, /<details id="transcript"><summary>逐字稿<\/summary>/);
  assert.match(page, /class="transcript-line" data-start="1\.125" data-end="3\.625"/);
  assert.match(page, /精炼文字稿/);
  assert.match(page, /00:01–00:03/);
  assert.match(page, /目标是 &lt;A&gt;。/);
  assert.match(page, /<mark class="transcript-emphasis">只在周三<\/mark>/);
  assert.doesNotMatch(page, /呃，嗯。|门口的外卖/);
  assert.match(page, /末段条件/);
});
