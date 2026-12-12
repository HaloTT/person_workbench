// node scripts/check-topic-workflow.mjs [含 Wiki 和知识整理的主体工作树]
// TOPIC_BROWSER 可指定本机 Chromium。服务只监听回环地址，所有资料都在一次性目录中。
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const root = resolve(process.argv[2] || fileURLToPath(new URL("../", import.meta.url)));
const load = file => import(pathToFileURL(join(root, "src", file)));
const browserPath = process.env.TOPIC_BROWSER || [
  chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome",
].find(existsSync);
assert.ok(browserPath, "请用 TOPIC_BROWSER 指定 Chromium、Chrome 或 Edge 的路径。");
const name = "采访录音";
const original = "采访时保留环境声。";
const rawInterview = "记录现场的声音。";
const cleanedInterview = "采访时建议保留环境声。";
const imported = "录制手册\n" + original + "\n现场示例";
const opposing = "采访时不要保留环境声。";
const pending = "设备型号是什么？";
const cited = "录音前如何校准？";
const summary = "来自另一端的补充，需保持不变。";

function archive(store, key, title, start, text, cleaned = {}) {
  const source = { platform: "upload", id: key.repeat(64), title };
  const task = store.registerSource("upload:" + source.id, source);
  const row = { start, end: start + 6, text };
  const highlight = { start: start - 1.25, end: start + 7.25, title: "现场示例", summary: original };
  store.markTranscriptReady(task.id, store.claimTranscription(task.id), [row]);
  store.saveNote(task.id, { title, source, summary: "合成的录音示例", cleaned_transcript: [{ ...row, ...cleaned }], highlights: [highlight] });
  const ref = ({ start, end }) => ({ task_id: task.id, start, end });
  return { id: task.id, line: ref(row), highlight: ref(highlight), url: "/notes/" + task.id + "/" };
}

async function client(browser, baseURL, width, issues) {
  const touch = width === 360;
  const context = await browser.newContext({ baseURL, hasTouch: touch, isMobile: touch,
    viewport: { width, height: 810 }, reducedMotion: "reduce", serviceWorkers: "block" });
  await context.route("**/*", route => {
    if (new URL(route.request().url()).origin === baseURL) return route.continue();
    issues.push("非本机请求已拦截");
    return route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", error => issues.push(error.message));
  page.setDefaultTimeout(20_000);
  return page;
}

async function fits(page) {
  const overflow = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("dialog[open]")]
    .some(node => node.scrollWidth > node.clientWidth + 1));
  assert.equal(overflow, false, "页面或弹窗横向溢出");
}

async function submit(page, button, path, code = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === path && res.request().method() === "POST"),
    page.viewportSize().width === 360 ? button.tap() : button.click(),
  ]);
  const data = await response.json();
  assert.equal(response.status(), code, path + " " + (data.error?.message || response.status()));
  return data;
}

async function importArticle(page) {
  await page.goto("/#wiki/sources");
  const wiki = page.locator("#wiki-content");
  await wiki.getByText("导入文章、网页、文档或图片", { exact: true }).click();
  await wiki.getByLabel("资料标题", { exact: true }).fill("手册节选");
  await wiki.getByLabel("正文", { exact: true }).fill(imported);
  const data = await submit(page, wiki.getByRole("button", { name: "导入并整理" }), "/api/wiki");
  const id = data.result.id;
  assert.match(id, /^ext-[a-f0-9]{64}$/);
  assert.equal(data.jobs.find(job => job.id === id).status, "queued");
  const start = imported.indexOf(original);
  return { task_id: id, start, end: start + original.length };
}

async function openEditor(page) {
  await page.goto("/#wiki/page/" + encodeURIComponent(name));
  // Hash navigation reuses the existing Wiki snapshot, including before seeding the page.
  await page.reload();
  await page.locator("#wiki-content").getByText("编辑主题", { exact: true }).click();
  return async (text, code = 200) => {
    await page.locator("#wiki-content").getByLabel("摘要", { exact: true }).fill(text);
    await submit(page, page.getByRole("button", { name: "保存主题", exact: true }), "/api/wiki", code);
    await page.locator("#wiki-status").filter({ hasText: code === 409 ? "变化" : "已保存主题" }).waitFor();
  };
}

async function selectClip(page, video, part) {
  await page.goto(video.url);
  if (part === "line") await page.locator("#transcript summary").click();
  const trigger = page.locator(part === "line" ? ".transcript-line .topic-mark" : ".native-segment .topic-mark");
  if (page.viewportSize().width === 360) await trigger.tap();
  else await trigger.press("Enter");
  const dialog = page.locator("#reading-topics");
  await dialog.locator("select").selectOption(name);
  await dialog.locator("button[type=submit]:enabled").waitFor();
  const { start, end } = video[part];
  const range = await dialog.locator("[data-topic-clip]").innerText();
  assert.ok(range.endsWith(start + "–" + end + " 秒"), range);
  await fits(page);
  return dialog;
}

async function confirmMerge(page, dialog, external, code = 200) {
  const option = dialog.locator(".topic-option").filter({ hasText: "可能重复" }).filter({ hasText: original });
  if (page.viewportSize().width === 360) await option.tap();
  else await option.click();
  const doc = dialog.locator("[data-topic-sources] a").filter({ hasText: "手册节选" });
  assert.match(await doc.innerText(), new RegExp("字符 " + external.start + "–" + external.end + "$"));
  assert.match(await doc.getAttribute("href"), /^\/#wiki\/source/);
  await fits(page);
  const data = await submit(page, dialog.getByRole("button", { name: "确认合并出处" }), "/api/knowledge/topics", code);
  if (code === 409) await dialog.locator("[data-topic-reload]").waitFor();
  else await dialog.locator(":scope > a").waitFor();
  return data;
}

function changeWords(file, video) {
  // Change only the temporary archive's source words. All timestamps still match.
  const db = new DatabaseSync(file);
  try {
    const { start, end } = video.line;
    const updated = [{ start, end, text: "这里改成只检查单声道。" }];
    assert.equal(db.prepare("UPDATE submissions SET transcript=? WHERE id=?").run(JSON.stringify(updated), video.id).changes, 1);
  } finally { db.close(); }
}

async function exercise({ browser, baseURL, store, wiki, file, evidenceDigest, issues }) {
  const desktop = await client(browser, baseURL, 1280, issues);
  const mobile = await client(browser, baseURL, 360, issues);
  const a = archive(store, "a", "街头采访", 12.5, rawInterview, { text: cleanedInterview, translation: "Keep the ambience." });
  const b = archive(store, "b", "室内采访", 25.5, opposing);
  const calibration = "先校准左右声道。";
  const c = archive(store, "c", "录音校准", 1.25, calibration);
  const external = await importArticle(desktop);
  console.log("通过 · 真实 Wiki 表单导入合成文章，整理任务保持排队");
  const article = { ...external, digest: evidenceDigest(original) };
  const calibrated = { ...c.line, digest: evidenceDigest(calibration) };
  const goal = store.goals.save({ title: "录音实践" });
  const questions = [{ question: pending, answer: "尚未确定。", refs: [] },
    { question: cited, answer: calibration, refs: [calibrated] }];
  wiki.save({ name: "背景资料", kind: "qa", questions: [{ question: "何时录音？", answer: original, refs: [article] }] });
  const metadata = { name, type: "方法", summary, goals: [goal.id], aliases: ["外采"], starred: true,
    related: ["背景资料"], relations: [{ name: "背景资料", kind: "参考" }] };
  wiki.save({ ...metadata, summary: "初稿", questions, points: [{ text: original, refs: [article] },
    { text: "核对两份资料。", refs: [article, calibrated] }] });
  const read = () => wiki.read(name);
  const first = await selectClip(mobile, a, "line");
  const draft = first.locator("textarea");
  assert.match(await mobile.locator(".transcript-line .reference-original").textContent(), /记录现场的声音/);
  assert.equal(await draft.inputValue(), cleanedInterview + "\nKeep the ambience.");
  await draft.fill(cleanedInterview);
  const edit = await openEditor(desktop);
  await edit(summary);
  console.log("通过 · Wiki 先保存新版摘要");
  const before = read();
  await confirmMerge(mobile, first, external, 409);
  assert.deepEqual(read(), before, "过期的阅读页覆盖了 Wiki 修改");
  await first.locator("[data-topic-reload]").tap();
  await first.locator("button[type=submit]:enabled").waitFor();
  const editAgain = await openEditor(desktop);
  await confirmMerge(mobile, first, external);
  const merged = read();
  assert.deepEqual(merged.points[0].refs.map(ref => ref.task_id), [article.task_id, a.id]);
  await editAgain("过期的 Wiki 修改", 409);
  assert.deepEqual(read(), merged, "过期的 Wiki 页覆盖了阅读页修改");
  console.log("通过 · 导入文字、手机选逐字稿、近似提示、Wiki 与阅读页双向版本冲突");

  const second = await selectClip(desktop, b, "highlight");
  await confirmMerge(desktop, second, external);
  const mixed = read();
  for (const [key, value] of Object.entries(metadata)) assert.deepEqual(mixed[key], value, "主题字段丢失 " + key);
  assert.deepEqual(mixed.questions, questions);
  assert.deepEqual(mixed.points[1], before.points[1]);
  const refs = mixed.points[0].refs;
  assert.deepEqual(refs[0], article);
  assert.deepEqual(refs.map(({ task_id, start, end }) => ({ task_id, start, end })), [external, a.line, b.highlight]);
  await desktop.goto("/#wiki/page/" + encodeURIComponent(name));
  await desktop.locator("#wiki-content summary").filter({ hasText: "核对原文" }).first().click();
  const quotes = desktop.locator(".wk-quotes").first();
  await quotes.getByText(original, { exact: true }).nth(1).waitFor();
  await quotes.getByText(rawInterview, { exact: true }).waitFor();
  assert.deepEqual(await quotes.locator("p.wk-copy").allTextContents(), [original, rawInterview, original]);
  await desktop.locator(".wk-citation").filter({ hasText: "手册节选" }).first().click();
  await desktop.locator("#wiki-content mark").filter({ hasText: original }).waitFor();
  console.log("通过 · 两个视频与文字共同引用，字符、秒、摘要指纹、关联、目标、问答及原文回看");

  const conflict = await selectClip(mobile, b, "line");
  assert.equal(await conflict.locator("textarea").inputValue(), opposing);
  await conflict.locator(".topic-option").filter({ hasText: "可能冲突" }).waitFor();
  assert.deepEqual(read(), mixed, "提示出现时不应写入内容");
  await submit(mobile, conflict.getByRole("button", { name: "单独保存知识点" }), "/api/knowledge/topics");
  await conflict.locator(":scope > a").tap();
  const panel = mobile.locator("#knowledge");
  await panel.locator(".topic-source").nth(5).waitFor();
  await fits(mobile);
  const points = panel.locator("ol > li");
  const links = points.first().locator(".topic-source a");
  assert.equal(await links.count(), 3);
  assert.match(await links.first().innerText(), /字符/);
  const anchor = a.url + "#t=12.5,18.5";
  assert.equal(await links.nth(1).getAttribute("href"), anchor);
  assert.match(await links.nth(1).innerText(), /12\.5–18\.5 秒/);
  await desktop.goto(anchor);
  await desktop.locator('#transcript[open] .transcript-line[data-referenced][data-start="12.5"]').waitFor();
  const revised = "只在室内保留自然声。";
  await points.first().getByRole("button", { name: "修改此条" }).last().tap();
  await panel.locator("textarea").fill(revised);
  await submit(mobile, panel.getByRole("button", { name: "保存修改" }), "/api/knowledge/topics");
  await panel.locator("#topics-status").filter({ hasText: "已保存修改" }).waitFor();
  assert.deepEqual(read().points.slice(0, 3), [
    { text: original, refs: refs.slice(0, 2) }, { text: revised, refs: [refs[2]] }, before.points[1],
  ]);
  assert.equal(read().points[3].text, opposing);
  console.log("通过 · 桌面选重点片段、冲突观点并存、精确定位、只拆出所改来源");

  const view = async tab => {
    const response = mobile.waitForResponse(res => res.url() === baseURL + "/api/knowledge/topics?view=" + tab);
    await panel.locator('[data-topic-view="' + tab + '"]').tap();
    const result = await response;
    assert.equal(result.status(), 200);
    return result.json();
  };
  assert.equal((await view("check")).ok, true);
  assert.deepEqual((await view("pending")).questions.map(q => q.question), [pending]);
  await panel.getByText(pending, { exact: true }).waitFor();

  changeWords(file, c);
  const beforeReview = read();
  const broken = await view("check");
  assert.equal(broken.ok, false);
  assert.match(broken.errors.join(" "), /原文已变化/);
  const waiting = await view("pending");
  assert.equal(waiting.questions.find(item => item.question === cited).refs[0].valid, false);
  await panel.getByText(cited, { exact: true }).waitFor();

  await desktop.goto("/#wiki/tools");
  const report = await submit(desktop, desktop.getByRole("button", { name: "立即检查", exact: true }), "/api/wiki");
  assert.equal(report.reviews.filter(row => row.kind === "stale" && row.name === name).length, 1);
  assert.deepEqual(read(), beforeReview, "检查不得代替用户确认");
  await desktop.goto("/#wiki/review");
  const approved = await submit(desktop, desktop.getByRole("button", { name: "确认更新", exact: true }), "/api/wiki");
  assert.equal(approved.reviews.length, 0);
  const after = read();
  assert.deepEqual(after.points[2].refs, [article]);
  assert.deepEqual(after.points.slice(0, 2), beforeReview.points.slice(0, 2));
  assert.deepEqual(after.questions[1], { ...questions[1], refs: [] });
  assert.equal((await view("check")).ok, true);
  const unresolved = await view("pending");
  assert.deepEqual(unresolved.questions.map(row => row.question), [pending, cited]);
  assert.ok(unresolved.questions.every(row => !row.refs.length));
  console.log("通过 · 指纹失效、来源检查、人工确认、保留有效出处、待核实问答");

  // An existing Wiki citation can already carry a digest even if a reading-page POST omits it.
  const digest = evidenceDigest(rawInterview);
  assert.equal(refs[1].digest, digest, "优先采用原始时间稿，不能用清理稿、译文或用户草稿生成指纹");
  assert.equal(refs[2].digest, evidenceDigest(original), "仅重点片段匹配时以片段摘要为准");
  after.points[0].refs.find(ref => ref.task_id === a.id).digest = digest;
  wiki.save({ ...after, base_revision: after.revision });
  const protectedPage = read();
  const same = await selectClip(mobile, a, "line");
  await same.locator("textarea").fill(original);
  const repeat = await confirmMerge(mobile, same, external);
  const repeated = read();
  assert.equal(repeated.points[0].refs.length, 2);
  if (repeated.points[0].refs.find(ref => ref.task_id === a.id)?.digest !== digest) {
    issues.push("重复合并同一片段丢失已有视频引用的 digest");
  } else if (repeat.changed || repeated.revision !== protectedPage.revision) {
    issues.push("重复合并同一片段意外产生新版本");
  }
  changeWords(file, b);
  const updated = await mobile.request.get(baseURL + "/api/knowledge/topics?" + new URLSearchParams({ name }));
  assert.ok(updated.ok());
  const conflictRef = (await updated.json()).points.find(point => point.text === opposing).refs[0];
  if (conflictRef.valid) issues.push("手动保存的逐字稿在原文改变、时间不变后仍被视为有效");
  assert.equal(issues.length, 0, issues.join("\n"));
  console.log("通过 · 重复合并不降级已有引用，手动整理后能识别同时间码的原文变化");
}

async function main() {
  const temporary = await mkdtempDisposable(join(tmpdir(), "workbench-topics-"));
  const dataDirectory = temporary.path;
  process.env.WORKBENCH_DATA_DIR = dataDirectory;
  delete process.env.WORKBENCH_WIKI_SYNC_DIR;
  const file = join(dataDirectory, "workbench.sqlite");
  const issues = [];
  const blocked = async () => { issues.push("意外的生成或联网请求"); throw new Error(issues.at(-1)); };
  let store, workbench, server, browser;
  try {
    const { openStore } = await load("submissions/store.mjs");
    const { createKnowledgeWiki } = await load("knowledge/wiki.mjs");
    const { evidenceDigest } = await load("knowledge/video-references.mjs");
    const { openLocalWorkbench } = await load("local-workbench.mjs");
    const { createWebServer } = await load("entries/web-server.mjs");
    const { comparePoint } = await load("entries/web/topic-tools.js");
    for (const [draft, text, expected] of [
      ["采访时建议保留环境声。", original, "可能重复"],
      [opposing, original, "可能冲突"],
      ["先提高人声增益", "先降低人声增益", "可能冲突"],
      ["采集环境声 1.5 秒", "采集环境声 15 秒", "可能冲突"],
      ["按镜头顺序整理素材", original, ""],
    ]) assert.equal(comparePoint(draft, { text, refs: [] }, {}), expected, draft);
    console.log("通过 · 近似表达、否定、相反用语、数字差异和无关内容");
    store = openStore(file);
    const wiki = createKnowledgeWiki({ store, dataDirectory });
    assert.equal(typeof wiki.verify, "function", "请指定包含新 Wiki 和知识整理的主体工作树。");
    ({ workbench } = openLocalWorkbench({ wikiWorker: false, wikiGenerate: blocked, recommend: blocked,
      enableDiscovery: false, resolveSource: blocked, transcribe: blocked }));
    assert.ok(workbench.topics && workbench.wiki, "主体需同时接入知识整理和 Wiki。");
    server = createWebServer({ workbench, dataDirectory });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseURL = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ["--disable-background-networking"] });
    await exercise({ browser, baseURL, store, wiki, file, evidenceDigest, issues });
  } finally {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await workbench?.close();
    store?.close();
    await temporary.remove();
  }
}

await main();
