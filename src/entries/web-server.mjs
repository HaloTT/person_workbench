import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { discoveryIntent, videoNoteRequested } from "../submissions/video-discovery-search.mjs";
import { extractPublicVideoUrl } from "../submissions/public-video-source.mjs";
import { requireStorageOwner, storageRequest } from "./storage.mjs";
import { validRetentionDays } from "../submissions/upload-media-store.mjs";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { renderReadingLibrary } from "./reading-library.mjs";
import { taskBoardPage } from "./task-board.mjs";
import { addReadingAction } from "./reading-header.mjs";
import { renderReadingShare } from "./reading-share.mjs";
import { renderReadingPlayback } from "./reading-playback.mjs";
import { renderReadingFeedbackPanel } from "./reading-feedback-panel.mjs";
import { renderReadingRevisionEditor } from "./reading-revision-editor.mjs";
import { renderReadingTitleEditor } from "./reading-title-editor.mjs";
import { renderReadingTopics } from "./reading-topics.mjs";
import { pluginHomeWidgets } from "./home-widgets.mjs";
import { pluginForms, pluginNavigation } from "./plugin-workspaces.mjs";
import { readPluginReadingPage } from "./plugin-reading.mjs";
import { pluginReadingRoute, shortReadingRoute } from "./reading-links.mjs";
import { renderTimedTranscript } from "./timed-transcript.mjs";
import { receiveVideo } from "./video-upload.mjs";
import { createVideoBatchRoutes } from "./video-batches.mjs";
import { createResumableVideoUploads, uploadChunkBytes } from "./resumable-video-upload.mjs";
import { createWechatConversationViewer } from "./wechat/activity.mjs";
import { maxAgentAttachmentBytes } from "../agent/attachments.mjs";
import { loadWechatCapabilities, saveWechatCapabilities } from "./wechat/capabilities.mjs";
import { maxMediaBytes, validWechatFilename } from "./wechat/ilink.mjs";

const appearanceAssets = new Map([
  ["/appearance.css", [new URL("../appearance.css", import.meta.url), "text/css"]],
  ["/appearance.js", [new URL("../appearance.js", import.meta.url), "text/javascript"]],
]);

const workspaceShell = new URL("./web/index.html", import.meta.url);
const assets = new Map([
  ...appearanceAssets,
  ["/home.js", [new URL("./web/home.js", import.meta.url), "text/javascript"]],
  ["/home-grid.js", [new URL("./web/home-grid.js", import.meta.url), "text/javascript"]],
  ["/home-widgets.js", [new URL("./web/home-widgets.js", import.meta.url), "text/javascript"]],
  ["/home.css", [new URL("./web/home.css", import.meta.url), "text/css"]],
  ["/workspace-pages.js", [new URL("./web/workspace-pages.js", import.meta.url), "text/javascript"]],
  ["/workspace-pages.css", [new URL("./web/workspace-pages.css", import.meta.url), "text/css"]],
  ["/storage.js", [new URL("./web/storage.js", import.meta.url), "text/javascript"]],
  ["/storage.css", [new URL("./web/storage.css", import.meta.url), "text/css"]],
  ["/", [workspaceShell, "text/html"]],
  ["/styles.css", [new URL("./web/styles.css", import.meta.url), "text/css"]],
  ["/navigation.js", [new URL("./web/navigation.js", import.meta.url), "text/javascript"]],
  ["/workspace-ui.js", [new URL("./web/workspace-ui.js", import.meta.url), "text/javascript"]],
  ["/agent-launcher.js", [new URL("./web/agent-launcher.js", import.meta.url), "text/javascript"]],
  ["/agent.js", [new URL("./web/agent.js", import.meta.url), "text/javascript"]],
  ["/agent.css", [new URL("./web/agent.css", import.meta.url), "text/css"]],
  ["/agent-attachments.js", [new URL("./web/agent-attachments.js", import.meta.url), "text/javascript"]],
  ["/agent-attachments.css", [new URL("./web/agent-attachments.css", import.meta.url), "text/css"]],
  ["/agent-tools.js", [new URL("./web/agent-tools.js", import.meta.url), "text/javascript"]],
  ["/agent-tools.css", [new URL("./web/agent-tools.css", import.meta.url), "text/css"]],
  ["/agent-markdown.js", [new URL("./web/agent-markdown.js", import.meta.url), "text/javascript"]],
  ["/agent-markdown.css", [new URL("./web/agent-markdown.css", import.meta.url), "text/css"]],
  ["/workspace-shortcuts.js", [new URL("./web/workspace-shortcuts.js", import.meta.url), "text/javascript"]],
  ["/plugin-live.js", [new URL("./web/plugin-live.js", import.meta.url), "text/javascript"]],
  ["/wechat-compose.js", [new URL("./web/wechat-compose.js", import.meta.url), "text/javascript"]],
  ["/wechat-tasks.js", [new URL("./web/wechat-tasks.js", import.meta.url), "text/javascript"]],
  ["/task-history.js", [new URL("./web/task-history.js", import.meta.url), "text/javascript"]],
  ["/library.js", [new URL("./web/library.js", import.meta.url), "text/javascript"]],
  ["/library-comparisons.js", [new URL("./web/library-comparisons.js", import.meta.url), "text/javascript"]],
  ["/library.css", [new URL("./web/library.css", import.meta.url), "text/css"]],
  ["/batches.js", [new URL("./web/batches.js", import.meta.url), "text/javascript"]],
  ["/video-timeline.js", [new URL("../submissions/video-timeline.js", import.meta.url), "text/javascript"]],
  ["/batches.css", [new URL("./web/batches.css", import.meta.url), "text/css"]],
  ["/goal-evidence.js", [new URL("./web/goal-evidence.js", import.meta.url), "text/javascript"]],
  ["/video-notes/note-reference.js", [new URL("../video-notes/note-reference.js", import.meta.url), "text/javascript"]],
  ["/goal-progress.js", [new URL("./web/goal-progress.js", import.meta.url), "text/javascript"]],
  ["/goal-progress.css", [new URL("./web/goal-progress.css", import.meta.url), "text/css"]],
  ["/wiki.js", [new URL("./web/wiki.js", import.meta.url), "text/javascript"]],
  ["/wiki-tools.js", [new URL("./web/wiki-tools.js", import.meta.url), "text/javascript"]],
  ["/wiki-ui.js", [new URL("./web/wiki-ui.js", import.meta.url), "text/javascript"]],
  ["/wiki.css", [new URL("./web/wiki.css", import.meta.url), "text/css"]],
  ["/reading-title.js", [new URL("./web/reading-title.js", import.meta.url), "text/javascript"]],
  ["/reading-share.js", [new URL("./web/reading-share.js", import.meta.url), "text/javascript"]],
  ["/topics.css", [new URL("./web/topics.css", import.meta.url), "text/css"]],
  ["/topic-tools.js", [new URL("./web/topic-tools.js", import.meta.url), "text/javascript"]],
  ["/topics.js", [new URL("./web/topics.js", import.meta.url), "text/javascript"]],
  ["/reading-topics.js", [new URL("./web/reading-topics.js", import.meta.url), "text/javascript"]],
  ["/reading-playback.js", [new URL("./web/reading-playback.js", import.meta.url), "text/javascript"]],
  ["/reading-feedback.js", [new URL("./web/reading-feedback.js", import.meta.url), "text/javascript"]],
  ["/reading-personal-text.js", [new URL("./web/reading-personal-text.js", import.meta.url), "text/javascript"]],
  ["/reading-revision.js", [new URL("./web/reading-revision.js", import.meta.url), "text/javascript"]],
  ["/reading-revision.css", [new URL("./web/reading-revision.css", import.meta.url), "text/css"]],
  ["/upload-preparation.js", [new URL("./web/upload-preparation.js", import.meta.url), "text/javascript"]],
  ["/compression-cache.js", [new URL("./web/compression-cache.js", import.meta.url), "text/javascript"]],
  ["/compression-pipeline.js", [new URL("./web/compression-pipeline.js", import.meta.url), "text/javascript"]],
  ["/compression-screen.js", [new URL("./web/compression-screen.js", import.meta.url), "text/javascript"]],
  ["/upload-compression-worker.js", [new URL("./web/upload-compression-worker.js", import.meta.url), "text/javascript"]],
  ["/progress-time.js", [new URL("./web/progress-time.js", import.meta.url), "text/javascript"]],
  ["/resumable-upload.js", [new URL("./web/resumable-upload.js", import.meta.url), "text/javascript"]],
  ["/app.js", [new URL("./web/app.js", import.meta.url), "text/javascript"]]
]);
const mediaLibraries = new Map([
  ["/upload-media-library.js", new URL("../../node_modules/mediabunny/dist/bundles/mediabunny.min.mjs", import.meta.url)],
  ["/upload-aac-encoder.js", new URL("../../node_modules/@mediabunny/aac-encoder/dist/bundles/mediabunny-aac-encoder.min.mjs", import.meta.url)],
]);
const libraryCache = new Map();
async function readMediaLibrary(pathname, gzip) {
  const key = pathname + String(gzip);
  if (libraryCache.has(key)) return libraryCache.get(key);
  let contents = await readFile(mediaLibraries.get(pathname), "utf8");
  if (pathname === "/upload-aac-encoder.js") {
    contents = contents.replace(/\bfrom\s*["']mediabunny["']/gu, 'from"/upload-media-library.js"');
  }
  const bytes = gzip ? gzipSync(contents) : Buffer.from(contents);
  const version = { bytes, etag: '"' + createHash("sha256").update(bytes).digest("hex") + '"' };
  libraryCache.set(key, version);
  return version;
}
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const noteId = new RegExp(`^${uuid}$`, "i");
const taskPath = new RegExp(`^/api/tasks/(${uuid})(?:/(retry|summarize))?$`, "i");
const goalPath = new RegExp(`^/api/goals/(${uuid})(?:/(interview|evidence|progress|clips))?$`, "i");
const feedbackPath = new RegExp(`^/api/reading-feedback/(${uuid})(/personal-text)?$`, "i");
const revisionPath = new RegExp(`^/api/notes/(${uuid})/revisions$`, "i");
const noteTitlePath = new RegExp(`^/api/notes/(${uuid})/title$`, "i");
const sharingPath = new RegExp(`^/api/notes/(${uuid})/share$`, "i");
const playbackPath = new RegExp(`^/api/notes/(${uuid})/playback(?:/annotations/([0-9a-f]{32}))?$`, "i");
const readingPath = new RegExp(`^/(notes|transcripts)/(${uuid})/$`, "i");
const mediaPath = /^\/uploads\/([0-9a-f]{64})$/;
const resultPath = new RegExp(`^/results/(${uuid})/(video)?$`);
const pluginRoute = /^\/plugins\/([^/]+)(?:\/([a-z0-9-]+))?\/?$/u;
const pluginFrameRoute = /^\/api\/plugins\/([^/]+)\/pages\/([a-z0-9-]+)$/u;
const remoteFrameRoute = /^\/plugin-frame\/([a-f0-9]{64})\/plugins\/([^/]+)\/pages\/([a-z0-9-]+)$/u;
const signInPage = new URL("./web/sign-in.html", import.meta.url);
const signInScript = new URL("./web/sign-in.js", import.meta.url);
const workspaceRequestScript = new URL("./web/workspace-request.js", import.meta.url);
const uploadControlPath = /^\/internal\/runtime\/uploads\/(drain|resume)$/u;
const uploadSessionPath = /^\/api\/upload-sessions\/([a-f0-9]{32})(\/complete)?$/u;

function response(res, code, type, body) {
  res.writeHead(code, { "Content-Type": type + "; charset=utf-8" });
  res.end(body);
}

function json(res, body, code = 200) { response(res, code, "application/json", JSON.stringify(body)); }

function error(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }

function readingRequestUrl(req, readingLinks) {
  const origin = "http://localhost";
  const requested = new URL(req.url, origin);
  const short = shortReadingRoute.exec(requested.pathname);
  if (!short) return requested;
  const unavailable = () => error(404, "阅读短链无效或已过期。");
  const target = req.method === "GET" && readingLinks?.resolveShort?.(short[1]);
  if (typeof target !== "string" || !target.startsWith("/")) throw unavailable();

  // The stored destination is the sole source of the signature and page parameters.
  const url = new URL(target, origin);
  const note = resultPath.exec(url.pathname);
  if (url.origin !== origin || !(pluginReadingRoute.test(url.pathname) || (note && !note[2]))) {
    throw unavailable();
  }
  return url;
}

async function boundedBody(req, limit) {
  if (Number(req.headers["content-length"]) > limit) throw error(413, "提交的内容过长。");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw error(413, "提交的内容过长。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function textBody(req, limit) {
  return (await boundedBody(req, limit)).toString("utf8");
}

async function pluginForm(req, multipartForm) {
  const contentType = req.headers["content-type"];
  switch (contentType?.split(";", 1)[0].toLowerCase()) {
    case "application/x-www-form-urlencoded":
      return new URLSearchParams(await textBody(req, 128 * 1024));
    case "multipart/form-data":
      if (multipartForm) {
        const body = await boundedBody(req, 8 * 1024 * 1024 + 64_000);
        try { return await new Response(body, { headers: { "Content-Type": contentType } }).formData(); }
        catch { throw error(400, "无法读取提交的文件表单。"); }
      }
  }
  throw error(415, "请使用插件页面提交表单。");
}

async function jsonBody(req, limit = 32_768) {
  const body = await textBody(req, limit);
  try { return JSON.parse(body); }
  catch { throw error(400, "无法读取提交内容。"); }
}

function webTask(task) {
  const { task_id, status, source, label, error, has_transcript, video_archive, note_title } = task;
  return { task_id, status, source, label, error, video_archive,
    ...(status === "complete" ? { reading_url: `/notes/${task_id}/`, note_title } : {}),
    ...(has_transcript ? { transcript_url: `/transcripts/${task_id}/` } : {}) };
}

async function sendReadingPage(res, workbench, id, url, { ownerAccess, knowledgeAccess, askAgent, readingLinks, refreshPlayback, signedUploadUrl }) {
  const download = url.searchParams.get("download") === "html";
  ownerAccess = Boolean(ownerAccess && !download && url.searchParams.get("preview") !== "share");
  knowledgeAccess = ownerAccess && knowledgeAccess;
  const html = await workbench.renderReadingPage(id, { online: !download, ownerAccess, refreshPlayback,
    signedUploadUrl: ownerAccess ? undefined : signedUploadUrl });
  if (!html) throw error(404, "阅读页尚未生成。");
  if (download) {
    res.setHeader("Content-Disposition", `attachment; filename="video-note-${id.slice(0, 8)}.html"`);
    return response(res, 200, "text/html", html);
  }
  const parameters = new URLSearchParams(url.searchParams);
  parameters.set("download", "html");
  const href = ownerAccess ? `/notes/${id}/?download=html` : url.pathname + "?" + parameters.toString().replaceAll("&", "&amp;");
  let page = addReadingAction(html, `<a href="${href}" download>下载 HTML</a>`);
  if (knowledgeAccess && askAgent) {
    page = addReadingAction(page, `<a data-agent-note="${id}" href="/?agent-note=${id}#agent" target="_blank" rel="noopener noreferrer">问 Agent</a>`);
    page = page.replace("</head>", `<link rel="stylesheet" href="/agent.css">
      <link rel="stylesheet" href="/agent-attachments.css">
      <link rel="stylesheet" href="/agent-tools.css">
      <script type="module" src="/agent.js"></script></head>`);
  }
  if (ownerAccess) page = renderReadingShare(page, id, Boolean(readingLinks?.revoke));
  if (ownerAccess && workbench.readingPlayback) page = renderReadingPlayback(page, id);
  if (ownerAccess && workbench.readingFeedback) page = renderReadingFeedbackPanel(page, id, Boolean(workbench.readingFeedback.savePersonalText));
  if (knowledgeAccess && workbench.noteRevisions) page = renderReadingRevisionEditor(page, id);
  if (ownerAccess && workbench.renameVideoNote) page = renderReadingTitleEditor(page, id);
  if (knowledgeAccess && workbench.topics) page = renderReadingTopics(page, id);
  if (knowledgeAccess && workbench.library && page.includes('id="personalPoints"')) {
    page = page.replace("</head>", `<link rel="stylesheet" href="/library.css">
      <script type="module" src="/library-comparisons.js" data-library-task="${id}"></script></head>`);
  }
  return response(res, 200, "text/html", page);
}

function byteRange(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || !(match[1] || match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end && start < size
    ? { start, end } : null;
}

async function streamVideo(req, res, upload) {
  if (!upload) throw error(404, "找不到这份录播。");
  const info = await stat(upload.path).catch(() => null);
  if (!info?.isFile()) throw error(404, "录播文件已移走，请重新上传。");
  const range = req.headers.range ? byteRange(req.headers.range, info.size) : undefined;
  const headers = { "Accept-Ranges": "bytes", "Content-Type": upload.type || "video/mp4" };
  if (range === null) {
    res.writeHead(416, { ...headers, "Content-Range": `bytes */${info.size}` });
    res.end();
    return;
  }
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${info.size}`;
    headers["Content-Length"] = range.end - range.start + 1;
  } else headers["Content-Length"] = info.size;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD") return res.end();
  await pipeline(createReadStream(upload.path, { highWaterMark: 512 * 1024, ...range }), res);
}

async function withUpload(res, uploads, action) {
  if (uploads.draining) {
    res.setHeader("Retry-After", "5");
    throw error(503, "工作台正在更新，请稍等后重新上传。");
  }
  uploads.active++;
  let handling = true;
  let released = false;
  function releaseUpload() {
    if (handling || released || !(res.writableFinished || res.destroyed)) return;
    released = true;
    uploads.active--;
  }
  res.once("finish", releaseUpload);
  res.once("close", releaseUpload);
  try {
    return await action();
  } finally {
    handling = false;
    releaseUpload();
  }
}

async function acceptWebUpload(req, res, { name, workbench, dataDirectory, maxBytes, remote }) {
  const started = Date.now();
  let receivedBytes = 0;
  let phase = "receiving";
  try {
    const source = await receiveVideo(req, {
      name, directory: join(dataDirectory, "uploads"), maxBytes,
      onProgress: size => { receivedBytes = size; },
    });
    phase = "registering";
    const task = await workbench.submitUpload(source, { notifyWechat: true });
    phase = "accepted";
    return json(res, webTask(task), 202);
  } catch (failure) {
    console.warn("[upload]", JSON.stringify({
      remote, phase, receivedBytes, elapsedMs: Date.now() - started,
      status: failure.statusCode || 500, disconnected: req.aborted || res.destroyed,
    }));
    throw failure;
  } finally {
    if (phase === "accepted") {
      console.info("[upload]", JSON.stringify({ remote, phase, receivedBytes, elapsedMs: Date.now() - started }));
    }
  }
}

const privateIPv4 = new BlockList();
for (const [base, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16]]) {
  privateIPv4.addSubnet(base, bits);
}

export function listLanInterfaces(interfaces = networkInterfaces()) {
  return Object.values(interfaces).flat().filter(entry => entry?.family === "IPv4" && !entry.internal &&
    entry.cidr && privateIPv4.check(entry.address)).map(({ address, cidr }) => ({
    address, prefix: Number(cidr.split("/")[1])
  })).filter(({ prefix }) => Number.isInteger(prefix) && prefix > 0 && prefix <= 32);
}

export function workspaceAccess(lanInterfaces = []) {
  const subnets = new Map();
  for (const { address, prefix } of lanInterfaces) {
    const subnet = new BlockList();
    subnet.addSubnet(address, prefix);
    subnets.set(address, subnet);
  }
  const loopback = ip => ip === "::1" || (isIPv4(ip) && ip.startsWith("127."));
  return ({ headers, socket }) => {
    // Proxies may appear to come from localhost. The shared result route handles proxied requests separately.
    if (Object.keys(headers).some(key => key === "forwarded" || key === "via" || key === "x-real-ip" ||
      key === "cf-connecting-ip" || key.startsWith("x-forwarded-"))) return false;
    const local = socket.localAddress?.replace(/^::ffff:/i, "") || "";
    const peer = socket.remoteAddress?.replace(/^::ffff:/i, "") || "";
    const localOnly = loopback(local);
    if (localOnly ? !loopback(peer) : !(isIPv4(peer) && privateIPv4.check(peer) && subnets.get(local)?.check(peer))) return false;
    const host = headers.host?.toLowerCase();
    const names = localOnly ? [local === "::1" ? "[::1]" : local, "localhost"] : [local];
    return names.some(name => host === name + ":" + socket.localPort || (socket.localPort === 80 && host === name));
  };
}

export function createWebServer({ workbench, dataDirectory, lanInterfaces, maxBytes, readingLinks, readingOnly = false, remoteWorkspace,
  uploads = { active: 0, draining: false }, pluginWorkspaces = [], favorites, agentChat,
  wechatConversation = createWechatConversationViewer(dataDirectory) }) {
  const canOpenWorkspace = workspaceAccess(lanInterfaces);
  const canUseKnowledge = req => remoteWorkspace ? remoteWorkspace.hasSession(req)
    : !readingOnly && ["127.0.0.1", "::1"].includes(req.socket.remoteAddress?.replace(/^::ffff:/iu, "")) && canOpenWorkspace(req);
  const readingId = workbench.resolveReadingId ?? (id => id);
  const forms = pluginForms();
  const home = pluginHomeWidgets(pluginWorkspaces);
  const listGoals = workbench?.listGoals && (async () =>
    (await workbench.listGoals()).map(({ id, title, active }) => ({ id, title, active })));
  const batches = workbench.videoDiscovery && createVideoBatchRoutes({
    discovery: workbench.videoDiscovery, favorites, dataDirectory, maxBytes, jsonBody, json,
    upload: (res, action) => withUpload(res, uploads, action)
  });
  let uploadingWechatAttachment = false;
  const resumable = dataDirectory && (uploads.resumable ??= createResumableVideoUploads({
    directory: join(dataDirectory, "uploads"), maxBytes,
    submit: async source => webTask(await workbench.submitUpload(source, { notifyWechat: true })),
  }));
  const server = createServer({ requestTimeout: 0 }, async (req, res) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (readingOnly) res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (remoteWorkspace) res.setHeader("X-Frame-Options", "SAMEORIGIN");
    try {
      const url = readingRequestUrl(req, readingLinks);
      const head = req.method === "HEAD";
      if (req.method === "GET" && url.pathname === "/workspace-request.js") {
        return response(res, 200, "text/javascript", await readFile(workspaceRequestScript, "utf8"));
      }
      const sharedPluginPage = pluginReadingRoute.exec(url.pathname);
      if (sharedPluginPage && (req.method === "GET" || head)) {
        const [, id] = sharedPluginPage;
        if (!readingLinks?.verifyPluginPage?.(id, url.searchParams)) throw error(403, "插件阅读链接无效或已过期。");
        const html = await readPluginReadingPage(dataDirectory, id);
        if (html === null) throw error(404, "找不到这个插件阅读页。");
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox allow-top-navigation-by-user-activation");
        return response(res, 200, "text/html", html);
      }
      if (url.pathname === "/results/" && req.method === "GET" && (readingOnly || readingLinks?.libraryUrl())) {
        if (!readingLinks?.verifyLibrary(url.searchParams)) throw error(403, "无法打开视频笔记入口，请使用完整链接。");
        const pageNumber = url.searchParams.get("page") ?? "1";
        if (!/^[1-9]\d{0,8}$/.test(pageNumber)) throw error(400, "页码无效。");
        const page = Number(pageNumber);
        const pageSize = 50;
        const notes = workbench.listReadingNotes(pageSize + 1, (page - 1) * pageSize);
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
        return response(res, 200, "text/html", renderReadingLibrary(notes, readingLinks, { page, pageSize, remoteWorkspace }));
      }
      const sharedResult = resultPath.exec(url.pathname);
      if (sharedResult && (req.method === "GET" || (head && sharedResult[2]))) {
        const [, signedId, video] = sharedResult;
        const id = readingId(signedId);
        if (!readingLinks?.verify(signedId, url.searchParams, id)) throw error(403, "结果链接无效或已过期。请在微信里查询结果。");
        if (video) {
          const task = await workbench.getVideoTask(id, 0, { exportNote: false });
          if (task.status !== "complete") throw error(404, "阅读页尚未生成。");
          return await streamVideo(req, res, task.source.platform === "upload" && await workbench.getUpload(task.source.id, url.searchParams.get("cut") === "1"));
        }
        const signedUploadUrl = `/results/${signedId}/video?${url.searchParams}`;
        const ownerAccess = canUseKnowledge(req);
        return await sendReadingPage(res, workbench, id, url, { readingLinks, refreshPlayback: true, signedUploadUrl,
          ownerAccess, knowledgeAccess: ownerAccess, askAgent: Boolean(agentChat) });
      }
      const pathname = url.pathname;
      const uploadSession = uploadSessionPath.exec(pathname);
      if (resumable && (pathname === "/api/upload-sessions" || uploadSession)) {
        res.setHeader("X-Workbench-Upload", "1");
      }
      const uploadControl = uploadControlPath.exec(pathname);
      if (uploadControl) {
        const local = req.socket.localAddress?.replace(/^::ffff:/i, "");
        if (readingOnly || remoteWorkspace || req.method !== "POST" || local !== "127.0.0.1" ||
            req.headers["x-workbench-release"] !== "1" || req.headers.origin || req.headers["sec-fetch-site"] ||
            !canOpenWorkspace(req)) throw error(404, "找不到此页面。");
        uploads.draining = uploadControl[1] === "drain";
        return json(res, { activeUploads: uploads.active, draining: uploads.draining });
      }
      const mutation = !["GET", "HEAD"].includes(req.method);
      const remoteFrame = remoteWorkspace && req.method === "GET" && remoteFrameRoute.exec(pathname);
      const readFrame = remoteFrame && remoteWorkspace.canReadFrame(remoteFrame[1]);
      const fromWorkspace = req.headers["sec-fetch-site"] !== "cross-site" &&
        (remoteWorkspace ? req.headers.origin === remoteWorkspace.origin :
          !req.headers.origin || req.headers.origin === `http://${req.headers.host}`);
      if (readingOnly && !remoteWorkspace) throw error(404, "找不到此页面。");
      if (remoteWorkspace) {
        const signedIn = remoteWorkspace.hasSession(req);
        const loggingIn = pathname === "/session/login" && req.method === "POST";
        if (mutation && !fromWorkspace) throw error(403, "请在工作台页面发起此请求。");
        if (pathname === "/session/sign-in.js" && req.method === "GET") {
          return response(res, 200, "text/javascript", await readFile(signInScript, "utf8"));
        }
        if (loggingIn || (req.method === "GET" && (pathname === "/session/open" || (!signedIn && pathname === "/")))) {
          let feedback = "";
          if (loggingIn) {
            if (req.headers["content-type"]?.split(";", 1)[0] !== "application/x-www-form-urlencoded") {
              throw error(415, "请使用登录页面提交验证码。");
            }
            const input = new URLSearchParams(await textBody(req, 128));
            const credentials = { code: input.get("code"), ticket: input.get("ticket") };
            const permanent = input.size === 2 && input.has("code") && input.has("ticket");
            let session;
            if (permanent) session = remoteWorkspace.redeemPermanentSignIn(credentials, req);
            else if (input.size === 1) session = remoteWorkspace.redeemSignIn(credentials, req);
            if (session) {
              res.writeHead(303, { Location: "/", "Set-Cookie": session });
              return res.end();
            }
            feedback = permanent
              ? '<p role="alert">这次登录未完成。请重新打开永久登录链接，核对固定登录码。</p>'
              : '<p role="alert">这次登录未完成。请在微信助手里重新发送「工作台登录」。</p>';
          }
          res.setHeader("Referrer-Policy", "same-origin");
          res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
          const html = (await readFile(signInPage, "utf8")).replace("<!-- SIGN_IN_ERROR -->", feedback);
          return response(res, feedback ? 401 : 200, "text/html", html);
        }
        if (!signedIn && req.method === "GET" && appearanceAssets.has(pathname)) {
          const [file, type] = appearanceAssets.get(pathname);
          return response(res, 200, type, await readFile(file, "utf8"));
        }
        if (!signedIn && !readFrame) throw error(401, "请先登录个人工作台。");
        res.setHeader("Referrer-Policy", "same-origin");
        if (pathname === "/session/logout" && req.method === "POST") {
          res.writeHead(303, { Location: "/", "Set-Cookie": remoteWorkspace.logout(req) });
          return res.end();
        }
      } else if (!canOpenWorkspace(req)) {
        throw error(403, "请从本机或同一局域网直接打开工作台地址。");
      }
      const wikiRoute = workbench.wiki && (pathname === "/api/wiki" || pathname === "/api/wiki/source");
      const agentRoute = agentChat && ["/api/agent", "/api/agent/attachment"].includes(pathname);
      // A reading link, plugin frame token or LAN connection alone never grants access to private records.
      if (wikiRoute || agentRoute || pathname === "/api/knowledge/topics" || pathname.startsWith("/api/library/")) {
        if (!canUseKnowledge(req) || (mutation && !fromWorkspace)) throw error(403, agentRoute
          ? "请在本机或已登录的工作台使用 Agent 对话。" : "请在本机或已登录的工作台使用知识库。");
        res.setHeader("Cache-Control", "private, no-store");
      }
      if (agentRoute) {
        if (pathname.endsWith("/attachment")) {
          if (req.method !== "POST" || req.headers["content-type"] !== "application/octet-stream") {
            throw error(415, "请选择附件后上传。");
          }
          let name;
          try { name = decodeURIComponent(req.headers["x-agent-filename"] || ""); }
          catch { throw error(400, "无法读取附件名称。"); }
          const controller = new AbortController();
          res.once("close", () => { if (!res.writableEnded) controller.abort(); });
          const bytes = await boundedBody(req, maxAgentAttachmentBytes);
          return json(res, await agentChat.upload({ name, bytes, signal: controller.signal }));
        }
        if (req.method === "GET") {
          const data = agentChat.snapshot(url.searchParams.get("id"));
          const note = url.searchParams.get("note");
          if (note && noteId.test(note)) {
            const id = readingId(note.toLowerCase());
            const title = workbench.readArchivedNote(id)?.title;
            if (title) data.reference = { id, type: "task", title };
          }
          return json(res, data);
        }
        if (req.method !== "POST") throw error(405, "不支持此对话操作。");
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") throw error(415, "请使用工作台对话框。");
        const input = await jsonBody(req, 64 * 1024);
        if (input?.action === "importWechat") {
          if (!Number.isSafeInteger(input.ticket)) throw error(400, "请选择一组微信问答。");
          const record = await wechatConversation.read({ summary: false });
          const entry = record.entries?.find(row => row.ticket === input.ticket);
          if (!record.available || !entry) throw error(404, "微信问答已不在近期记录中。");
          return json(res, agentChat.importWechat(entry));
        }
        return json(res, agentChat.action(input));
      }
      if (wikiRoute) {
        if (pathname.endsWith("/source")) {
          if (req.method !== "GET") throw error(405, "请读取来源。");
          if (url.searchParams.has("start") && url.searchParams.has("end")) {
            return json(res, workbench.wiki.excerpt({ task_id: url.searchParams.get("id"),
              start: Number(url.searchParams.get("start")), end: Number(url.searchParams.get("end")),
              digest: url.searchParams.get("digest") ?? undefined }));
          }
          const source = workbench.wiki.external(url.searchParams.get("id"));
          if (!source) throw error(404, "找不到该资料。");
          return json(res, source);
        }
        if (req.method === "GET") return json(res, workbench.wiki.snapshot());
        if (req.method !== "POST") throw error(405, "不支持此知识库操作。");
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请从工作台知识库提交。");
        }
        const result = await workbench.wiki.action(await jsonBody(req, 9 * 1024 * 1024));
        return json(res, { ...workbench.wiki.snapshot(), result });
      }
      if (assets.has(url.pathname) && req.method === "GET") {
        const [file, type] = assets.get(url.pathname);
        return response(res, 200, type, await readFile(file, "utf8"));
      }
      if (mediaLibraries.has(pathname) && req.method === "GET") {
        const useGzip = /(?:^|,\s*)gzip(?:,|$)/i.test(req.headers["accept-encoding"] || "");
        const { bytes, etag } = await readMediaLibrary(pathname, useGzip);
        const cache = { "Cache-Control": "private, no-cache", Vary: "Accept-Encoding", ETag: etag };
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, cache);
          return res.end();
        }
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8", "Content-Length": bytes.length, ...cache,
          ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
        });
        return res.end(bytes);
      }
      const formTarget = req.method === "POST" && pluginFrameRoute.exec(pathname);
      const localOpaqueForm = !remoteWorkspace && formTarget && req.headers.origin === "null";
      if (mutation && !fromWorkspace && !localOpaqueForm) {
        throw error(403, "请在工作台页面发起此请求。");
      }
      if (req.method === "GET" && pathname === "/api/workbench/plugins") {
        return json(res, { plugins: pluginNavigation(pluginWorkspaces, Boolean(remoteWorkspace)), ...(remoteWorkspace && {
          remoteSession: true, frameBase: "/plugin-frame/" + remoteWorkspace.frameKey(req),
        }) });
      }
      if (pathname === "/api/home" || pathname === "/api/home/widget") {
        if (!canUseKnowledge(req)) throw error(403, "请在本机或登录本人的工作台后使用个人首页。");
        res.setHeader("Cache-Control", "private, no-store");
        if (req.method === "GET") {
          if (pathname === "/api/home/widget") {
            const result = await home.load(url.searchParams);
            if (!canUseKnowledge(req)) throw error(403, "本人会话已失效，请重新登录。");
            return json(res, result);
          }
          const saved = workbench.homeLayouts?.read() ?? { layout: null, revision: 0 };
          return json(res, { ...saved, widgets: home.widgets });
        }
        if (pathname !== "/api/home" || req.method !== "POST") throw error(405, "不支持此首页操作。");
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请从首页设置提交。");
        }
        if (!workbench.homeLayouts) throw error(503, "暂时无法保存首页配置。");
        const input = await jsonBody(req, 2 * 1024 * 1024);
        if (!canUseKnowledge(req)) throw error(403, "本人会话已失效，请重新登录。");
        return json(res, workbench.homeLayouts.save(input));
      }
      if (pathname === "/api/storage" || pathname.startsWith("/api/storage/")) {
        requireStorageOwner(req, remoteWorkspace);
        const input = req.method === "POST" && await jsonBody(req, 256 * 1024);
        return json(res, await storageRequest({ pathname, method: req.method, workbench, dataDirectory, input, uploads }));
      }
      if (pathname === "/api/settings/video-storage" && workbench.videoStorage) {
        if (mutation) requireStorageOwner(req, remoteWorkspace);
        if (req.method === "GET") return json(res, workbench.videoStorage());
        if (req.method === "PATCH") {
          const body = await jsonBody(req);
          const days = body?.retention_days;
          if (!body || Object.keys(body).length !== 1 || !validRetentionDays(days)) {
            throw error(400, "原片保留时间须为有效的正整数天数。");
          }
          return json(res, workbench.saveVideoStorage(days));
        }
      }
      const frame = readFrame ? [remoteFrame[0], remoteFrame[2], remoteFrame[3]] :
        req.method === "GET" && pluginFrameRoute.exec(pathname);
      const plugin = req.method === "GET" && pluginRoute.exec(pathname);
      if (frame || plugin || formTarget) {
        const [, encoded, pageId] = frame || plugin || formTarget;
        const workspace = pluginWorkspaces.find(item => encodeURIComponent(item.id) === encoded);
        if (!workspace) throw error(404, "找不到这个插件。");
        const page = workspace.pages.find(item => item.id === pageId);
        if (pageId && !page) throw error(404, "找不到这个插件页面。");
        const remoteEdit = remoteWorkspace && !remoteFrame && page?.remoteForm === true && typeof page.submit === "function";
        const formScope = remoteEdit ? [remoteWorkspace.origin, remoteWorkspace.frameKey(req)] : req.headers.host;
        if (formTarget) {
          if (!page.submit || (remoteWorkspace && !remoteEdit)) throw error(404, "这个插件页面没有表单。");
          if (remoteEdit && !remoteWorkspace.hasSession(req)) throw error(401, "请先登录个人工作台。");
          const form = await pluginForm(req, page.multipartForm);
          const tokens = form.getAll("_workbench_form");
          if (tokens.length !== 1 || typeof tokens[0] !== "string" || !forms.verify(formScope, pathname, tokens[0])) {
            throw error(403, "表单已失效，请刷新页面后重试。");
          }
          form.delete("_workbench_form");
          const next = await page.submit({ form, listGoals });
          if (!(next instanceof URLSearchParams)) throw error(500, "插件未返回有效的页面参数。");
          const search = next.toString();
          res.writeHead(303, { Location: pathname + (search ? "?" + search : "") });
          return res.end();
        }
        if (!frame) {
          const shell = await readFile(workspaceShell, "utf8");
          return response(res, 200, "text/html", shell.replace("<body>", '<body class="plugin-shell">'));
        }
        const formAction = page.submit && (!remoteWorkspace || remoteEdit) ? forms.issue(formScope, pathname) : undefined;
        const html = await page.render({ searchParams: url.searchParams, workspacePath: workspace.path, formAction,
          listGoals: readFrame ? undefined : listGoals });
        if (typeof html !== "string") throw error(500, "插件页面无法显示。");
        const formDestination = remoteEdit ? remoteWorkspace.origin + pathname : "'self'";
        const liveRegions = (!remoteWorkspace || remoteEdit) && page.liveRegions === true;
        const sandbox = (remoteEdit || liveRegions ? "allow-same-origin " : "") + "allow-forms allow-top-navigation-by-user-activation";
        if (liveRegions) res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("Referrer-Policy", remoteEdit ? "same-origin" : "no-referrer");
        res.setHeader("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${formDestination}; base-uri 'none'; frame-ancestors 'self'; sandbox ${sandbox}`);
        return response(res, 200, "text/html", html);
      }
      if (pathname === "/api/wechat/health" && req.method === "GET") {
        if (url.search) throw error(400, "微信收件状态不接收查询参数。");
        return json(res, await wechatConversation.health());
      }
      if (pathname === "/api/wechat/tasks" && req.method === "GET") {
        if (url.search) throw error(400, "微信待办不接收查询参数。");
        return json(res, await wechatConversation.tasks());
      }
      if (pathname === "/api/wechat/notifications" && req.method === "GET") {
        const before = url.searchParams.get("before");
        const query = url.searchParams.get("q");
        if (url.searchParams.size !== Number(before !== null) + Number(query !== null) ||
            (before !== null && (!/^[1-9]\d*$/u.test(before) || !Number.isSafeInteger(Number(before)))) || query?.length > 200) {
          throw error(400, "通知记录查询参数无效。");
        }
        return json(res, await wechatConversation.notifications({ before: before ? Number(before) : null, query: query ?? "" }));
      }
      if (pathname === "/api/wechat/notifications/retry" && req.method === "POST") {
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") throw error(415, "请从微信通知记录重试。");
        const body = await jsonBody(req);
        if (url.search || !body || typeof body !== "object" || Object.keys(body).length !== 2 ||
            typeof body.id !== "string" || !body.id || typeof body.version !== "string" || !/^[a-f0-9]{64}$/.test(body.version)) {
          throw error(400, "微信消息编号或版本无效。");
        }
        return json(res, await wechatConversation.retry(body), 202);
      }
      if (pathname === "/api/wechat/capabilities" && ["GET", "PATCH"].includes(req.method)) {
        if (url.search) throw error(400, "微信助手的能力设置不接收查询参数。");
        const settings = req.method === "GET" ? loadWechatCapabilities(dataDirectory)
          : await saveWechatCapabilities(dataDirectory, await jsonBody(req));
        return json(res, settings);
      }
      if (pathname === "/api/wechat/conversation" && req.method === "GET") {
        const summary = url.searchParams.get("summary") === "1";
        if (url.searchParams.size && (!summary || url.searchParams.size !== 1)) {
          throw error(400, "微信会话仅支持 summary=1 查询参数。");
        }
        return json(res, await wechatConversation.read({ summary }));
      }
      if (pathname === "/api/wechat/conversation" && req.method === "POST") {
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请使用工作台的微信会话发送消息。");
        }
        const body = await jsonBody(req);
        if (url.search || !body || typeof body !== "object" || Object.keys(body).length !== 2 ||
            !Object.hasOwn(body, "id") || !Object.hasOwn(body, "text")) {
          throw error(400, "无法读取要发送的微信消息。");
        }
        return json(res, await wechatConversation.send(body), 202);
      }
      if (pathname === "/api/wechat/conversation/attachment" && req.method === "POST") {
        if (req.headers["content-type"] !== "application/octet-stream") {
          throw error(415, "请使用工作台的微信会话发送附件。");
        }
        const id = req.headers["x-wechat-message-id"];
        const source = req.headers["x-wechat-attachment-source"];
        let filename;
        try { filename = decodeURIComponent(req.headers["x-wechat-filename"] ?? ""); }
        catch { throw error(400, "无法读取微信附件名称。"); }
        if (url.search || typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) ||
            !["album", "file", "voice"].includes(source) || !validWechatFilename(filename)) {
          throw error(400, "无法识别要发送的微信附件。");
        }
        if (uploads.draining) throw error(503, "工作台正在更新，请稍后发送附件。");
        if (uploadingWechatAttachment) throw error(429, "已有微信附件正在上传，请稍后重试。");
        uploadingWechatAttachment = true;
        uploads.active++;
        try {
          const bytes = await boundedBody(req, maxMediaBytes);
          return json(res, await wechatConversation.sendAttachment({ id, filename, source, bytes }), 202);
        } finally {
          uploads.active--;
          uploadingWechatAttachment = false;
        }
      }
      if (pathname === "/api/wechat/avatar" && req.method === "GET") {
        const avatar = await wechatConversation.avatar();
        if (!avatar) throw error(404, "尚未设置工作台头像。");
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": avatar.length,
          "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "private, max-age=300" });
        return res.end(avatar);
      }
      if (pathname === "/api/wechat/conversation/seen" && req.method === "POST") {
        const body = await jsonBody(req);
        if (url.search || !body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length !== 1 ||
            !Number.isSafeInteger(body.through) || body.through < 0) {
          throw error(400, "无法识别这次的已读位置。");
        }
        return json(res, await wechatConversation.markSeen(body.through));
      }
      if (pathname === "/api/knowledge/topics" && workbench.topics) {
        const topics = workbench.topics;
        if (req.method === "GET") {
          if (!url.search) return json(res, topics.list());
          if (url.searchParams.size === 1) {
            if (url.searchParams.has("name")) return json(res, topics.read(url.searchParams.get("name")));
            if (url.searchParams.get("view") === "pending") return json(res, topics.pending());
            if (url.searchParams.get("view") === "check") return json(res, topics.check());
          }
          throw error(400, "请选择主题、来源检查或待核实问答。");
        }
        if (req.method === "POST" && !url.search) {
          if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
            throw error(415, "请从工作台整理片段。");
          }
          return json(res, topics.save(await jsonBody(req)));
        }
      }
      if (workbench.library && (pathname === "/api/library/search" || pathname === "/api/library/comparisons")) {
        if (req.method !== "POST" && !(pathname.endsWith("/comparisons") && req.method === "PUT")) {
          throw error(405, "请从本人资料库查询或纠正。");
        }
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") throw error(415, "请使用资料库表单。");
        const input = await jsonBody(req);
        if (pathname.endsWith("/search")) return json(res, workbench.library.search(input));
        if (req.method === "PUT") return json(res, workbench.library.correct(input ?? {}));
        return json(res, workbench.library.comparisons(input?.task_id));
      }
      if (pathname === "/api/goals") {
        if (req.method === "GET") return json(res, { goals: await workbench.listGoals() });
        if (req.method === "POST") return json(res, { goal: await workbench.saveGoal(await jsonBody(req)) }, 201);
      }
      const goalMatch = goalPath.exec(pathname);
      const goalAction = goalMatch?.[2]?.toLowerCase();
      if (goalAction === "progress" && workbench.goalProgress) {
        const id = goalMatch[1].toLowerCase();
        if (req.method === "GET") return json(res, workbench.goalProgress.get(id));
        if (req.method === "POST") return json(res, workbench.goalProgress.update(id, await jsonBody(req)));
      }
      if (goalAction === "clips" && req.method === "GET" && workbench.goalProgress) {
        return json(res, { clips: workbench.goalProgress.clips(goalMatch[1].toLowerCase(), url.searchParams.get("q")) });
      }
      if (goalAction === "evidence" && req.method === "GET" && workbench.getGoalEvidence) {
        return json(res, workbench.getGoalEvidence(goalMatch[1].toLowerCase(), url.searchParams.get("q") ?? ""));
      }
      if (goalAction === "interview" && ["GET", "POST"].includes(req.method)) {
        const result = req.method === "GET" ? await workbench.getGoalInterview(goalMatch[1])
          : await workbench.advanceGoalInterview(goalMatch[1], await jsonBody(req));
        if (!result) throw error(404, "找不到这个目标。");
        return json(res, result);
      }
      if (goalMatch && !goalMatch[2] && req.method === "PUT") {
        const goal = await workbench.saveGoal(await jsonBody(req), goalMatch[1]);
        if (!goal) throw error(404, "找不到这个目标。");
        return json(res, { goal });
      }
      const feedbackMatch = feedbackPath.exec(pathname);
      if (feedbackMatch && workbench.readingFeedback) {
        const id = feedbackMatch[1].toLowerCase();
        if (feedbackMatch[2]) {
          if (req.method === "GET") return json(res, workbench.readingFeedback.getPersonalText(id));
          if (req.method !== "PUT") throw error(405, "请读取或保存个人笔记。");
          if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
            throw error(415, "请在阅读页保存个人笔记。");
          }
          const input = (await jsonBody(req, 512 * 1024)) ?? {};
          return json(res, workbench.readingFeedback.savePersonalText(id, input));
        }
        if (req.method === "GET") return json(res, workbench.readingFeedback.get(id));
        if (req.method === "POST") {
          if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
            throw error(415, "请在阅读页提交反馈。");
          }
          const state = workbench.readingFeedback.submit(id, await jsonBody(req));
          return json(res, state, state.preparing ? 202 : 200);
        }
      }
      const playback = playbackPath.exec(pathname);
      if (playback && workbench.readingPlayback) {
        const id = readingId(playback[1].toLowerCase());
        const annotation = playback[2]?.toLowerCase();
        const service = workbench.readingPlayback;
        if (!annotation && req.method === "GET") return json(res, service.get(id));
        if (annotation && req.method === "DELETE") return json(res, service.removeAnnotation(id, annotation));
        if (req.method !== "PUT") throw error(405, "请使用阅读页保存进度或摘记。");
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请使用阅读页保存进度或摘记。");
        }
        const input = await jsonBody(req);
        return json(res, annotation ? service.saveAnnotation(id, annotation, input) : service.savePosition(id, input));
      }
      const sharing = sharingPath.exec(pathname);
      if (sharing && readingLinks?.revoke && ["POST", "DELETE"].includes(req.method)) {
        const id = readingId(sharing[1].toLowerCase());
        if (!workbench.readArchivedNote(id)) throw error(404, "找不到已生成的阅读笔记。");
        if (req.method === "POST") return json(res, { url: readingLinks.urlFor(id) });
        readingLinks.revoke(id);
        return json(res, { revoked: true });
      }
      const noteTitleMatch = noteTitlePath.exec(pathname);
      if (noteTitleMatch && req.method === "PATCH" && workbench.renameVideoNote) {
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请在阅读页修改笔记标题。");
        }
        const { title } = (await jsonBody(req)) ?? {};
        const renamed = workbench.renameVideoNote(noteTitleMatch[1].toLowerCase(), title);
        if (!renamed) throw error(404, "找不到已生成的阅读笔记。");
        return json(res, renamed);
      }
      const revision = revisionPath.exec(pathname);
      if (revision && workbench.noteRevisions) {
        // A review can expose private Wiki titles, even on a GET of an older revision.
        if (!canUseKnowledge(req)) {
          throw error(403, "请在本机或已登录的工作台修订笔记。");
        }
        const id = revision[1].toLowerCase();
        if (req.method === "GET") {
          const version = url.searchParams.get("version");
          if (version !== null && !/^\d+$/u.test(version)) throw error(400, "请指定有效的笔记版本。");
          return json(res, workbench.noteRevisions.read(id, version === null ? undefined : Number(version)));
        }
        if (req.method !== "PATCH") throw error(405, "请读取或修订笔记。");
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请在阅读页提交修订。");
        }
        const result = workbench.noteRevisions.save(id, await jsonBody(req, 1024 * 1024));
        return json(res, result, result.confirmation ? 409 : 200);
      }
      if (batches && await batches.handle(req, res, url)) return;
      if (req.method === "POST" && pathname === "/api/upload") {
        return await withUpload(res, uploads, () => acceptWebUpload(req, res, {
          name: url.searchParams.get("name"), workbench, dataDirectory, maxBytes, remote: Boolean(remoteWorkspace),
        }));
      }
      if (resumable && req.method === "POST" && pathname === "/api/upload-sessions") {
        if (req.headers["content-type"]?.split(";", 1)[0] !== "application/json") {
          throw error(415, "请从工作台发起续传。");
        }
        return await withUpload(res, uploads, async () => json(res, await resumable.create(await jsonBody(req))));
      }
      if (resumable && uploadSession) {
        const [, id, complete] = uploadSession;
        if (req.method === "GET" && !complete) return json(res, await resumable.status(id));
        if (req.method === "POST") {
          if (complete) return await withUpload(res, uploads, async () => json(res, await resumable.finish(id)));
          if (req.headers["content-type"] !== "application/octet-stream" ||
              (req.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
            throw error(415, "请上传原始视频数据。");
          }
          const offset = url.searchParams.get("offset");
          if (!/^\d{1,10}$/u.test(offset ?? "")) throw error(400, "续传位置无效。");
          return await withUpload(res, uploads, async () =>
            json(res, await resumable.append(id, Number(offset), await boundedBody(req, uploadChunkBytes))));
        }
      }
      if (req.method === "POST" && pathname === "/api/submissions") {
        const input = await jsonBody(req);
        const discovery = workbench.videoDiscovery;
        if (discovery) {
          let publicLink;
          try { publicLink = extractPublicVideoUrl(input?.share_text); } catch { /* A plain-language request can describe the video. */ }
          if (publicLink && videoNoteRequested(input.share_text)) {
            return json(res, { discovery: discovery.submitLink(publicLink) }, 202);
          }
          if (!publicLink && typeof input?.share_text === "string" && input.share_text.trim()) {
            if (discoveryIntent(input.share_text) === "note") return json(res, { discovery: discovery.submit(input.share_text) }, 202);
            const result = await discovery.search(input.share_text);
            return json(res, { lookup: { question: result.question, answer: result.answer,
              sources: [...new Set([...result.events.map(event => event.original), ...result.candidates])] } });
          }
        }
        return json(res, webTask(await workbench.submitVideo(input?.share_text)), 202);
      }
      if (req.method === "GET" && pathname === "/api/task-board" && workbench.taskBoard) {
        return json(res, await taskBoardPage(url.searchParams, workbench, wechatConversation, webTask));
      }
      if (req.method === "GET" && pathname === "/api/tasks") {
        return json(res, { tasks: (await workbench.listTasks({ exportNote: false })).map(webTask),
          ...(workbench.videoDiscovery ? { discoveries: workbench.videoDiscovery.list() } : {}) });
      }
      const discoveryPath = /^\/api\/video-discoveries\/(\d{1,14})(?:\/(answer|retry|upgrade|choose))?$/u.exec(pathname);
      if (discoveryPath && workbench.videoDiscovery) {
        const [, rawId, action] = discoveryPath;
        const id = Number(rawId);
        const discovery = workbench.videoDiscovery;
        const current = discovery.get(id);
        if (!current) throw error(404, "找不到这项视频搜索任务。");
        if (!action && req.method === "GET") return json(res, current);
        if (action && req.method === "POST") {
          let result;
          if (action === "answer") result = discovery.answer(id, (await jsonBody(req))?.answer);
          else if (action === "choose") result = discovery.choose(id, (await jsonBody(req))?.candidate);
          else result = discovery.redo(id, action === "upgrade");
          return json(res, result, 202);
        }
      }
      const task = taskPath.exec(pathname);
      if (task) {
        const [, id, action] = task;
        if (!action && req.method === "DELETE") {
          requireStorageOwner(req, remoteWorkspace);
          if (!await workbench.deleteTask(id.toLowerCase())) throw error(404, "找不到这条投递。");
          return json(res, { deleted: true });
        }
        if (!action && req.method === "GET") {
          const result = await workbench.getVideoTask(id);
          if (result.status === "deleted") throw error(404, "这条视频解析任务已删除。");
          return json(res, webTask(result));
        }
        if (action && req.method === "POST") {
          const operation = action === "retry" ? workbench.retryTask : workbench.summarizeTask;
          const result = await operation(id);
          if (result.status === "deleted") throw error(404, "这条视频解析任务已删除。");
          return json(res, webTask(result), 202);
        }
      }
      const reading = readingPath.exec(pathname);
      if (reading && req.method === "GET") {
        const [, kind, id] = reading;
        if (kind === "transcripts") {
          const transcript = workbench.getTranscript(id);
          if (!transcript) throw error(404, "时间稿尚未生成。");
          const hasUpload = transcript.source.platform === "upload" && Boolean(await workbench.getUpload(transcript.source.id));
          return response(res, 200, "text/html", renderTimedTranscript(transcript, { hasUpload }));
        }
        return await sendReadingPage(res, workbench, readingId(id.toLowerCase()), url,
          { readingLinks, askAgent: Boolean(agentChat), ownerAccess: true, knowledgeAccess: canUseKnowledge(req), refreshPlayback: Boolean(remoteWorkspace) });
      }
      const media = mediaPath.exec(pathname);
      if (media && (head || req.method === "GET")) return await streamVideo(req, res, await workbench.getUpload(media[1], url.searchParams.get("cut") === "1"));
      throw error(404, "找不到此页面。");
    } catch (failure) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (!req.complete) req.resume();
      if (!failure.statusCode && (failure.code || failure instanceof TypeError)) console.error(failure);
      json(res, { error: { message: failure.code || failure instanceof TypeError ? "工作台处理出错，请查看电脑上的日志。" : failure.message } }, failure.statusCode || (failure.code ? 500 : 400));
    }
  });
  if (batches) server.on("close", batches.close);
  server.setTimeout(10 * 60_000);
  return server;
}
