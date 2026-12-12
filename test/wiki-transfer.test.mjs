import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWikiTransfer } from "../src/knowledge/wiki-transfer.mjs";

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "wiki-transfer-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const syncDirectory = join(base, "shared");
  mkdirSync(syncDirectory);
  function client(name, options) {
    const dataDirectory = join(base, name);
    const directory = join(dataDirectory, "wiki");
    mkdirSync(directory, { recursive: true });
    return { dataDirectory, directory, ...createWikiTransfer({ dataDirectory, syncDirectory, ...options }) };
  }
  return { client, syncDirectory };
}

test("external sources retain immutable text, reject temporary links and strip inert HTML", async t => {
  const wiki = fixture(t).client("A");
  const source = { title: "案例", text: "<article><script>alert()</script><p>条件 &amp; 示例</p><p>第二段</p></article>",
    url: "https://example.invalid/a" };
  const first = await wiki.importSource(source);
  assert.equal(first.text, "条件 & 示例\n第二段");
  assert.deepEqual(await wiki.importSource(source), first);
  const next = await wiki.importSource({ ...source, text: "新版本" });
  assert.notEqual(first.id, next.id);
  assert.deepEqual(wiki.get(first.id), first);
  const md = await wiki.importSource({ filename: "合成.md", base64: Buffer.from("## 原文").toString("base64") });
  assert.equal(wiki.get(md.id).text, "## 原文");
  assert.equal(wiki.list().length, 3);
  assert.ok(wiki.list().every(item => !("text" in item)));
  assert.equal(wiki.get("../../local.env"), null);
  await assert.rejects(wiki.importSource({ ...source, url: "file:///local" }), /网页链接/);
  await assert.rejects(wiki.importSource({ ...source, url: "https://example.invalid/?token=secret" }), /临时签名/);
  await assert.rejects(wiki.importSource({ filename: "伪造.pdf", base64: "YWJj" }), /PDF/);
  await assert.rejects(wiki.importSource({ filename: "错误.png", base64: "YWJj" }), /图片/);
  await assert.rejects(wiki.importSource({ filename: "错误.txt", base64: "?" }), /编码/);
  await assert.rejects(wiki.importSource({ title: "大文件", text: "甲".repeat(500_001) }), /50 万/);
  const backup = wiki.backup();
  const path = join(wiki.dataDirectory, "wiki-sources", first.id + ".json");
  writeFileSync(path, readFileSync(path, "utf8").replace("第二段", "被修改"));
  assert.throws(() => wiki.get(first.id), /完整性/);
  assert.match(wiki.list().find(item => item.id === first.id).error, /恢复/);
  wiki.restore(backup.id, wiki.preview(backup.id).token);
  assert.deepEqual(wiki.get(first.id), first);
});

function syntheticPDF(content) {
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  const entries = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  for (const [i, entry] of entries.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += (i + 1) + " 0 obj\n" + entry + "\nendobj\n";
  }
  return Buffer.from(pdf + xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF").toString("base64");
}

test("PDF text is extracted locally, image-only pages and images use the restricted OCR runner and clean up", async t => {
  const temporary = [];
  const wiki = fixture(t).client("A", { generate: async (prompt, schema, signal, options) => {
    assert.equal(options.disableExtraTools, true);
    assert.equal(readFileSync(options.imagePath).toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(options.environment.ARK_API_KEY, undefined);
    temporary.push(options.imagePath);
    return { text: "识别片段" };
  } });
  const text = await wiki.importSource({ filename: "资料.pdf",
    base64: syntheticPDF("BT /F 14 Tf 20 100 Td (Wiki fixture) Tj ET") });
  assert.match(text.text, /第 1 页.*\nWiki fixture/);
  assert.equal(temporary.length, 0);
  const scan = await wiki.importSource({ filename: "扫描.pdf", base64: syntheticPDF("40 40 100 100 re f") });
  assert.match(scan.text, /识别片段/);
  const input = { filename: "资料.png", base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO9E31kAAAAASUVORK5CYII=" };
  assert.equal((await wiki.importSource(input)).text, "识别片段");
  await wiki.importSource(input);
  assert.equal(temporary.length, 2);
  assert.ok(temporary.every(path => !existsSync(path)));
});

test("backup scopes, previews, stale edits, partial failure rollback and safety snapshots", async t => {
  const wiki = fixture(t).client("A");
  const sample = await wiki.importSource({ title: "来源", text: "原文" });
  const a = join(wiki.directory, "A.md");
  const b = join(wiki.directory, "B.md");
  writeFileSync(a, "before");
  mkdirSync(join(wiki.directory, "_catalog"));
  writeFileSync(join(wiki.directory, "_catalog", "index.md"), "index");
  const history = join(wiki.dataDirectory, "wiki-state", "history");
  mkdirSync(history, { recursive: true });
  writeFileSync(join(history, "fixture.json"), "{}");
  writeFileSync(join(wiki.dataDirectory, "local.env"), "PRIVATE");
  writeFileSync(join(wiki.directory, "test.tmp"), "PRIVATE");
  writeFileSync(join(wiki.directory, "test.lock"), "PRIVATE");
  const backup = wiki.backup();
  assert.equal(backup.files, 4);
  assert.deepEqual(wiki.backups(), [backup]);
  const path = join(wiki.dataDirectory, "wiki-backups", backup.id + ".json");
  assert.doesNotMatch(readFileSync(path, "utf8"), /PRIVATE/);
  const { token } = wiki.preview(backup.id);
  writeFileSync(a, "after");
  writeFileSync(b, "another");
  assert.throws(() => wiki.restore(backup.id, token), /预览/);
  const review = wiki.preview(backup.id);
  assert.equal(review.changed, 1);
  assert.equal(review.removed, 1);
  writeFileSync(b + ".lock", "");
  assert.throws(() => wiki.restore(backup.id, review.token), /更新/);
  assert.equal(readFileSync(a, "utf8"), "after");
  rmSync(b + ".lock");
  const result = wiki.restore(backup.id, review.token);
  assert.ok(result.safety_backup);
  assert.equal(readFileSync(a, "utf8"), "before");
  assert.equal(existsSync(b), false);
  assert.deepEqual(wiki.get(sample.id), sample);
  assert.equal(readFileSync(join(wiki.directory, "test.tmp"), "utf8"), "PRIVATE");
  assert.throws(() => wiki.preview("../../local.env"), /有效/);
  const forged = JSON.parse(readFileSync(path, "utf8"));
  forged.files[0][0] = "wiki/../local.env";
  const data = JSON.stringify(forged);
  const forgedId = backup.id.slice(0, -64) + createHash("sha256").update(data).digest("hex");
  writeFileSync(join(wiki.dataDirectory, "wiki-backups", forgedId + ".json"), data);
  assert.throws(() => wiki.preview(forgedId), /不允许/);
  writeFileSync(path, "{}");
  assert.throws(() => wiki.preview(backup.id), /校验/);
});

test("explicit push/pull, changed remote preview and concurrent edits never replace private data", async t => {
  const { client, syncDirectory } = fixture(t);
  const a = client("A");
  const b = client("B");
  const input = await a.importSource({ title: "资料", text: "内容" });
  const left = join(a.directory, "A.md");
  const right = join(b.directory, "A.md");
  writeFileSync(left, "v1");
  assert.equal(a.sync().status, "push");
  assert.equal(readdirSync(syncDirectory).length, 0);
  assert.throws(() => a.sync("push"), /预览/);
  assert.equal(a.sync("push", a.sync().token).status, "current");
  const stale = b.sync();
  assert.equal(stale.status, "pull");
  writeFileSync(left, "v2");
  a.sync("push", a.sync().token);
  assert.throws(() => b.sync("pull", stale.token), /预览/);
  assert.equal(b.sync("pull", b.sync().token).status, "current");
  assert.equal(readFileSync(right, "utf8"), "v2");
  assert.deepEqual(b.get(input.id), input);
  writeFileSync(right, "right");
  writeFileSync(left, "left");
  b.sync("push", b.sync().token);
  const blocked = a.sync();
  assert.equal(blocked.status, "conflict");
  assert.throws(() => a.sync("pull", blocked.token), /冲突/);
  assert.throws(() => a.sync("push", blocked.token), /冲突/);
  assert.equal(readFileSync(left, "utf8"), "left");
  assert.equal(readFileSync(right, "utf8"), "right");
  const off = client("off", { syncDirectory: "" });
  assert.equal(off.configured, false);
  assert.throws(() => off.sync(), /WORKBENCH_WIKI_SYNC_DIR/);
  const invalid = createWikiTransfer({ dataDirectory: a.dataDirectory, syncDirectory: a.dataDirectory });
  assert.throws(() => invalid.sync(), /相互包含/);
});
