import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readGoalEvidence } from "../knowledge/goals.mjs";
import { renderVideoNote, validatePersonalPoints, validateVideoNote } from "../video-notes/render.mjs";
import { createVideoDiscovery } from "./video-discoveries.mjs";
import { verifyDuration, subtitleSource } from "./video-recovery.mjs";
import { archivedNoteView } from "./archived-notes.mjs";
import { createNoteRevisions } from "./note-revisions.mjs";
import { cutRanges } from "./upload-cuts.mjs";
import { createUploadArchive } from "./upload-archive.mjs";
import { dayMs, defaultRetentionDays } from "./upload-media-store.mjs";

const transcriptPageSize = 60;
const uploadRetentionMs = defaultRetentionDays * dayMs;
const uploadIdPattern = /^[a-f0-9]{64}$/u;
export const maxNoteTitleLength = 200;

function failure(stage, error) {
  const message = error instanceof Error ? error.message : String(error);
  return { stage, message: message.replace(/https?:\/\/[^\s]+/g, "[地址]").slice(0, 450) };
}

async function writeArtifact(path, content) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
    // A second instance may be replacing or reading the same artifact on Windows.
    for (const wait of [20, 60, 140]) {
      try {
        await rename(temporary, path);
        return;
      } catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        await delay(wait);
      }
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function createWorkbench({ store, dataDirectory, extractShareUrl, resolveSource, transcribe, summarize,
  library,
  autoSummarizeUploads = false, personalizationContext, recommend, goalInterviews, readingFeedback, searchKnowledge,
  rememberKnowledgeAnswer, forgetKnowledgeAnswer, discoverySearch,
  enableDiscovery = false, makeUploadRendition, wiki, now = Date.now }) {
  const activeJobs = new Map();
  const playbackSources = new Map();
  let closing = false;
  let uploadSummaryTimer;
  let uploadArchiveTimer;
  let archiveInitialization;
  const archive = makeUploadRendition && createUploadArchive({
    index: store.uploadMedia, dataDirectory, makeRendition: makeUploadRendition, now
  });

  function noteDirectory(task) { return join(dataDirectory, "notes", task.id); }

  async function saveNoteJson(task) {
    const directory = noteDirectory(task);
    const notePath = join(directory, "note.json");
    let existing;
    try {
      existing = await readFile(notePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const latest = store.findById(task.id).note;
    const noteJson = JSON.stringify(latest, null, 2) + "\n";
    if (existing !== noteJson) {
      await mkdir(directory, { recursive: true });
      await writeArtifact(notePath, noteJson);
    }
    return notePath;
  }

  async function renderReadingPage(taskId, { online = false, ownerAccess = false, refreshPlayback = false, signedUploadUrl } = {}) {
    const task = store.findById(taskId);
    if (task?.status !== "complete" || !task.note) return null;
    let freshVideo = playbackSources.get(task.id);
    playbackSources.delete(task.id);
    if (task.source.platform !== "upload" && task.source.platform !== "youtube" && task.source.url && (refreshPlayback || !freshVideo)) {
      const playback = await resolveSource(task.source.url, { playbackOnly: true }).catch(() => null);
      freshVideo = playback?.id === task.source.id && playback.platform === task.source.platform
        ? playback.mediaUrl : undefined;
    }
    const upload = online && task.source.platform === "upload" && await getUpload(task.source.id);
    const uploadVideoUrl = upload ? signedUploadUrl ?? "/uploads/" + task.source.id : undefined;
    const fullSize = upload && (await uploadFileInfo(upload.path))?.size;
    const fineCut = uploadVideoUrl && await archive?.getCut(task.source.id, task.note.fine_cut)
      ? task.note.fine_cut : undefined;
    // Project before rendering. Even transcript emphasis can depend on personal recommendations.
    const { title, summary, source, duration_seconds, published_at, discovery, highlights, transcript, cleaned_transcript } = task.note;
    const note = online && ownerAccess ? task.note :
      { title, summary, source, duration_seconds, published_at, discovery, highlights, transcript, cleaned_transcript };
    return renderVideoNote(note, { output: join(noteDirectory(task), "index.html"), video: freshVideo,
      fineCut, fullSize, cacheId: task.id, uploadVideoUrl, online, originalRows: online && ownerAccess ? task.transcript : undefined });
  }

  async function exportReadingPage(result, { refreshPlayback = false } = {}) {
    if (result.status !== "complete") return result;
    const directory = join(dataDirectory, "notes", result.task_id);
    const pagePath = join(directory, "index.html");
    const html = await renderReadingPage(result.task_id, { refreshPlayback });
    await mkdir(directory, { recursive: true });
    await writeArtifact(pagePath, html);
    return { ...result, reading_path: pagePath, reading_url: pathToFileURL(pagePath).href };
  }

  async function taskView(task, transcriptOffset, { exportNote = true } = {}) {
    const result = { task_id: task.id, status: task.status, source: task.source, label: task.label,
      error: task.error, has_transcript: task.hasTranscript ?? Boolean(task.transcript?.length) };
    if (archive && task.source?.platform === "upload") result.video_archive = archive.view(task.source.id);
    if (task.status === "complete") return { ...result, note_id: task.id, note_title: task.note.title,
      ...(exportNote ? { note_path: await saveNoteJson(task) } : {}) };
    if (task.status !== "ready" || transcriptOffset === undefined) return result;
    const transcript = task.transcript.slice(transcriptOffset, transcriptOffset + transcriptPageSize);
    const next = transcriptOffset + transcript.length;
    return { ...result, transcript, next_transcript_offset: next < task.transcript.length ? next : null };
  }

  async function runTranscription(id, token, source, signal) {
    try {
      const transcript = await transcribe(source, { signal });
      store.markTranscriptReady(id, token, transcript);
    } catch (error) {
      if (store.findById(id)?.status === "deleted") return;
      store.markTranscriptionFailed(id, token, failure("transcription", error));
    }
  }

  function localVideo(source) { return join(dataDirectory, "uploads", source.id); }

  function startJob(task, claim, renew, operation) {
    if (closing || activeJobs.has(task.id)) return;
    const token = claim(task.id);
    if (!token) return;
    const controller = new AbortController();
    // A killed local host stops renewing, so a later submission can take over.
    const heartbeat = setInterval(() => {
      try {
        if (!renew(task.id, token)) {
          controller.abort(new Error("此任务已由另一个会话接管。"));
        }
      } catch (error) {
        console.error("延长任务租约失败", failure("background", error).message);
      }
    }, 20_000);
    heartbeat.unref();
    const promise = Promise.resolve().then(() => operation(token, controller.signal))
      .catch((error) => console.error("后台任务失败", failure("background", error).message))
      .finally(() => {
        clearInterval(heartbeat);
        activeJobs.delete(task.id);
      });
    activeJobs.set(task.id, { controller, promise });
    return promise;
  }

  function startTranscription(task, source) {
    startJob(task, store.claimTranscription, store.renewTranscription,
      (token, signal) => runTranscription(task.id, token, source, signal));
  }

  async function submitUpload(source, options) {
    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");
    const task = store.registerSource("upload:" + source.id, source, options);
    store.restoreArchivedTask(task.id);
    archive?.register(task.source.id, true);
    startTranscription(task, { ...task.source, localPath: localVideo(task.source) });
    return taskView(store.findById(task.id));
  }

  async function submitVideo(shareText, options) { return submitSharedVideo(shareText, undefined, options); }

  async function submitRecovery(recovery, discovery) {
    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");
    const { original, title } = discovery;
    const fallback = subtitleSource(original);
    const known = store.findByShareUrl(fallback.url);
    if (known?.status === "complete") return taskView(known);
    const source = known?.source ?? fallback;
    verifyDuration(source.duration_seconds, recovery.duration_seconds);
    if (recovery.recording) {
      const prior = store.findBySource("upload", recovery.recording.id)?.source.discovery?.original;
      if (prior && prior !== original) throw new Error("这份录播已关联另一条原作，请重新核对。");
      return submitUpload({ ...recovery.recording, discovery });
    }
    const task = store.registerSource(fallback.url, { ...source, discovery, title: source.title || title,
      duration_seconds: recovery.duration_seconds });
    const token = store.claimTranscription(task.id, { replaceFailedSummary: true });
    if (token) store.markTranscriptReady(task.id, token, recovery.transcript);
    return taskView(store.findById(task.id));
  }

  async function submitSharedVideo(shareText, retryId, { signal, evidenceUrl, discovery } = {}) {
    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");
    const shareUrl = extractShareUrl(shareText);
    const known = store.findByShareUrl(shareUrl);
    if (known && (["transcribing", "ready", "summarizing", "complete"].includes(known.status) || activeJobs.has(known.id))) {
      if (!retryId && known.status === "complete") store.restoreArchivedTask(known.id);
      return taskView(known);
    }

    let source;
    try {
      source = await resolveSource(shareUrl, { signal, evidenceUrl });
    } catch (error) {
      if (closing || signal?.aborted) throw error;
      const retry = retryId && store.findById(retryId);
      if (retry?.status === "deleted") return taskView(retry);
      if (known?.source) return { ...await taskView(known), retry_error: failure("resolution", error) };
      return taskView(store.recordResolutionFailure(shareUrl, failure("resolution", error)));
    }

    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");

    const retry = retryId && store.findById(retryId);
    if (retry?.status === "deleted") return taskView(retry);
    const task = store.registerSource(shareUrl, { ...source, ...(discovery ? { discovery, title: source.title || discovery.title } : {}) });
    if (!retryId) store.restoreArchivedTask(task.id);
    if (source.mediaUrl) playbackSources.set(task.id, source.mediaUrl);
    if (task.status !== "ready" && task.status !== "complete") startTranscription(task, source);
    return taskView(store.findById(task.id));
  }

  async function getVideoTask(taskId, transcriptOffset = 0, options) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递，请检查任务 ID。");
    return taskView(task, transcriptOffset, options);
  }

  async function saveVideoNote(taskId, content, token, fineCut) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递，请检查任务 ID。");
    if (task.status === "complete") return taskView(task);
    if (task.status !== "ready" && !(token && task.status === "summarizing")) {
      throw new Error("转录就绪后才能保存笔记，请先查询投递状态。");
    }

    const { platform, id, url, author, duration_seconds } = task.source;
    const note = validateVideoNote({
      title: content.title ?? task.source.title ?? "视频 " + id,
      summary: content.summary,
      source: { platform, id, url, author },
      published_at: task.source.discovery?.published,
      discovery: task.source.discovery,
      duration_seconds,
      tags: content.tags,
      highlights: content.highlights,
      transcript: content.transcript,
      cleaned_transcript: content.cleaned_transcript,
      ...(fineCut && { fine_cut: fineCut }),
      personal_points: content.personal_points
    }, task.transcript);
    if (platform === "upload" && duration_seconds === undefined) {
      const transcriptEnd = task.transcript.reduce((end, segment) => Math.max(end, segment.end), 0);
      if (note.highlights.some((segment) => segment.end > transcriptEnd + 0.25)) {
        throw new Error("精华片段超过了本机转录的时间范围。");
      }
    }
    const saved = store.saveNote(taskId, note, token);
    try { wiki?.archived(saved); }
    catch (error) { console.warn("Wiki 入队失败，可在知识库补录。", error.code); }
    return taskView(saved);
  }

  function renameVideoNote(taskId, value) {
    const title = typeof value === "string" ? value.trim() : "";
    if (!title || title.length > maxNoteTitleLength || /[\r\n\u0000]/u.test(title)) {
      throw new Error(`请输入 1 到 ${maxNoteTitleLength} 个字符的单行标题。`);
    }
    return store.renameNote(taskId, title) ? { title } : null;
  }

  function readArchivedNote(taskId) {
    if (typeof taskId !== "string" || !taskId.trim()) throw new Error("读取视频笔记需要任务 ID。");
    const task = store.findById(taskId);
    if (task?.status !== "complete" || !task.note) return null;
    return archivedNoteView(task.id, task.note);
  }

  async function listTasks({ exportNote = true } = {}) {
    return Promise.all(store.listRecent().map((task) => taskView(task, undefined, { exportNote })));
  }

  function taskBoard() {
    return {
      submissions: store.taskBoard.heads(),
      discoveries: videoDiscovery ? store.taskBoard.searches() : undefined,
      activity: store.taskBoard.recent(now()),
      details: ids => Promise.all(store.taskBoard.details(ids).map(task => taskView(task, undefined, { exportNote: false }))),
    };
  }

  function listReadingNotes(limit, offset) {
    return store.listArchivedSources("", limit, offset);
  }

  async function retryTask(taskId) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递。");
    if (task.status === "deleted") return taskView(task);
    if (task.source?.platform === "upload") {
      archive?.retry(task.source.id);
      const playback = await archive?.getPlayback(task.source);
      startTranscription(task, { ...task.source, localPath: playback?.path ?? localVideo(task.source) });
      return taskView(store.findById(task.id));
    }
    return submitSharedVideo(task.shareUrl, taskId);
  }

  function deleteTask(taskId) {
    const previous = archive && store.findById(taskId);
    const id = store.deleteTask(taskId);
    if (!id) return false;
    if (previous?.source?.platform === "upload" && previous.status !== "complete") archive.cancel(previous.source.id);
    activeJobs.get(id)?.controller.abort(new Error("视频解析任务已删除。"));
    playbackSources.delete(id);
    return true;
  }

  async function personalize(task, note, signal) {
    if (!personalizationContext || !recommend) return note;
    try {
      const context = personalizationContext({ taskId: task.id, source: task.source, note });
      if (!context.goals.length) return note;
      const points = await recommend({ source: task.source, note, context }, { signal });
      validatePersonalPoints(points, { ...note, duration_seconds: task.source.duration_seconds });
      return points.length ? { ...note, personal_points: points } : note;
    } catch {
      signal.throwIfAborted();
      console.warn("个人重点整理失败，已保留普通视频笔记。");
      return note;
    }
  }

  function startSummary(task) {
    return startJob(task, store.claimSummary, store.renewSummary, async (token, signal) => {
      try {
        const note = await summarize({ source: task.source, transcript: task.transcript }, { signal });
        const result = await personalize(task, note, signal);
        signal.throwIfAborted();
        let fineCut;
        if (archive && task.source.platform === "upload" && note.cut_rows?.length) {
          const ranges = cutRanges(task.transcript, note.cut_rows, note.cleaned_transcript);
          try {
            fineCut = await archive.makeCut(task.source, ranges, signal);
          } catch (error) {
            signal.throwIfAborted();
            console.warn("自动精剪失败，已保留完整录播。", error.code);
          }
        }
        signal.throwIfAborted();
        await saveVideoNote(task.id, result, token, fineCut);
      } catch (error) {
        if (closing && task.source.platform === "upload") return; // The web worker can reclaim the expired lease.
        const status = store.findById(task.id)?.status;
        if (status === "deleted") return;
        if (status !== "complete") {
          store.markSummaryFailed(task.id, token, failure("summary", error));
        } else {
          throw error;
        }
      }
    });
  }

  async function summarizeTask(taskId) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递。");
    if (task.status === "deleted") return taskView(task);
    if (task.status === "complete" || task.status === "summarizing") return taskView(task);
    if (!summarize || task.status !== "ready") throw new Error("请等本机转录完成后再生成笔记。");
    startSummary(task);
    return taskView(store.findById(task.id));
  }

  // The shared store keeps waiting transcripts available after a restart or migration.
  async function processUploadNotes() {
    try {
      const task = store.findPendingUploadSummary();
      if (task) await startSummary(task);
    } catch (error) {
      console.error("检查待整理的上传视频失败", failure("summary", error).message);
    } finally {
      if (!closing) uploadSummaryTimer = setTimeout(processUploadNotes, 2000).unref();
    }
  }

  function getTranscript(taskId) {
    const task = store.findById(taskId);
    if (!task?.transcript?.length) return null;
    return { source: task.source, transcript: task.transcript };
  }

  async function uploadFileInfo(path) {
    try { return await stat(path); }
    catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
  }

  async function getUpload(id, cut = false) {
    const task = store.findBySource("upload", id);
    if (!task) return null;
    if (cut) return await archive?.getCut(id, task.note?.fine_cut) ?? null;
    if (archive) return archive.getPlayback(task.source);
    const path = localVideo(task.source);
    const info = await uploadFileInfo(path).catch(() => null);
    if (!info?.isFile() || info.size === 0 || info.mtimeMs <= Date.now() - uploadRetentionMs) return null;
    return { path, type: task.source.media_type };
  }

  async function pruneExpiredUploads() {
    if (archive) {
      await archive.prune();
      // An interrupted receipt or a deleted unfinished task can leave a file with no source record.
      const cutoff = now() - store.uploadMedia.settings().retention_days * dayMs;
      for (const id of await archive.listOriginals()) {
        if (store.findBySource("upload", id) || archive.view(id)) continue;
        const path = localVideo({ id });
        const info = await uploadFileInfo(path);
        if (info?.mtimeMs <= cutoff) await rm(path, { force: true });
      }
      return;
    }
    const directory = join(dataDirectory, "uploads");
    const cutoff = Date.now() - uploadRetentionMs;
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !uploadIdPattern.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const info = await uploadFileInfo(path);
      if (info?.isFile() && info.mtimeMs <= cutoff) {
        try { await rm(path, { force: true }); }
        catch (error) { console.warn("清理到期录播失败", error.code); }
      }
    }
  }

  async function close() {
    closing = true;
    clearTimeout(uploadSummaryTimer);
    clearTimeout(uploadArchiveTimer);
    await videoDiscovery?.close();
    await archiveInitialization;
    await archive?.close();
    const active = [...activeJobs.values()];
    for (const { controller } of active) controller.abort(new Error("工作台已关闭，重新投递可继续处理。"));
    await Promise.all(active.map(({ promise }) => promise));
    await wiki?.close();
    store.close();
  }

  if (autoSummarizeUploads && summarize) void processUploadNotes();
  if (autoSummarizeUploads && archive) {
    async function processArchives() {
      try { await archive.processNext(); }
      catch (error) { console.warn("录播归档队列失败", failure("archive", error).message); }
      if (!closing) uploadArchiveTimer = setTimeout(processArchives, 1500).unref();
    }
    archiveInitialization = archive.listOriginals().then(ids => {
      for (const id of ids) {
        if (store.findBySource("upload", id)) archive.register(id);
      }
    }).catch(error => console.warn("检查旧录播失败", failure("archive", error).message));
    void archiveInitialization.then(() => { if (!closing) void processArchives(); });
  }
  const videoDiscovery = enableDiscovery && summarize ? createVideoDiscovery({ store: store.discovery,
    submitVideo, submitRecovery, linkRecoveredRecording: store.linkRecoveredRecording,
    getVideoTask, summarizeTask, resolveSource, search: discoverySearch }) : null;

  return { wiki, submitVideo, submitUpload, getVideoTask, saveVideoNote, renameVideoNote, renderReadingPage, exportReadingPage, taskBoard,
    nextWechatUploadResult: store.nextWechatUploadResult, markWechatUploadResultQueued: store.markWechatUploadResultQueued,
    noteRevisions: createNoteRevisions({ store, dataDirectory }),
    readArchivedNote, listArchivedNotes: store.listArchivedNotes, searchKnowledge, rememberKnowledgeAnswer, forgetKnowledgeAnswer,
    findAgentNotes: store.findAgentNotes, listTasks, listReadingNotes, retryTask, summarizeTask, deleteTask,
    getTranscript, getUpload, pruneExpiredUploads, videoStorage: store.uploadMedia.settings,
    saveVideoStorage: store.uploadMedia.saveSettings, listGoals: store.goals.list, saveGoal: store.goals.save,
    getGoalEvidence: (goalId, query) => readGoalEvidence(store, goalId, query),
    homeLayouts: store.homeLayouts,
    goalProgress: store.goalProgress,
    library,
    readingPlayback: store.readingPlayback,
    resolveReadingId: store.resolveReadingId,
    getGoalInterview: goalInterviews?.get, advanceGoalInterview: goalInterviews?.advance, readingFeedback, videoDiscovery, close };
}
