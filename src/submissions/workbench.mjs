import { randomUUID } from "node:crypto";
import { access, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { renderVideoNote, validatePersonalPoints, validateVideoNote } from "../video-notes/render.mjs";

const transcriptPageSize = 60;

async function hasUploadReadingLayout(path) {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(256) });
    return buffer.toString("utf8", 0, bytesRead).includes('<html lang="zh-CN" class="reading-only">');
  } finally {
    await file.close();
  }
}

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
  autoSummarizeUploads = false, personalizationContext, recommend, goalInterviews, readingFeedback }) {
  const activeJobs = new Map();
  const playbackSources = new Map();
  let closing = false;
  let uploadSummaryTimer;

  async function materialize(task, refreshPlayback) {
    const directory = join(dataDirectory, "notes", task.id);
    const notePath = join(directory, "note.json");
    const pagePath = join(directory, "index.html");
    let freshVideo = playbackSources.get(task.id);
    const uploaded = task.source.platform === "upload";
    const validPage = uploaded ? hasUploadReadingLayout(pagePath) : access(pagePath).then(() => true);
    const filesExist = await Promise.all([access(notePath), validPage]).then(([, valid]) => valid, () => false);
    const refreshRemote = Boolean(refreshPlayback && !uploaded && task.source.url);
    if (!uploaded && (refreshRemote || (!filesExist && !freshVideo))) {
      const playback = await resolveSource(task.source.url, { playbackOnly: true }).catch(() => null);
      freshVideo = playback?.id === task.source.id && playback.platform === task.source.platform
        ? playback.mediaUrl : undefined;
    }
    if (freshVideo || !filesExist || refreshRemote) {
      const html = await renderVideoNote(task.note, { output: pagePath, video: freshVideo });
      await mkdir(directory, { recursive: true });
      await writeArtifact(notePath, JSON.stringify(task.note, null, 2) + "\n");
      await writeArtifact(pagePath, html);
      if (freshVideo === playbackSources.get(task.id)) playbackSources.delete(task.id);
    }
    return { note_id: task.id, note_path: notePath, reading_path: pagePath, reading_url: pathToFileURL(pagePath).href };
  }

  async function taskView(task, transcriptOffset, refreshPlayback) {
    const result = { task_id: task.id, status: task.status, source: task.source, label: task.label,
      error: task.error, has_transcript: task.hasTranscript ?? Boolean(task.transcript?.length) };
    if (task.status === "complete") return { ...result, ...await materialize(task, refreshPlayback) };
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

  async function submitUpload(source) {
    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");
    const task = store.registerSource("upload:" + source.id, source);
    startTranscription(task, { ...task.source, localPath: localVideo(task.source) });
    return taskView(store.findById(task.id));
  }

  async function submitVideo(shareText) {
    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");
    const shareUrl = extractShareUrl(shareText);
    const known = store.findByShareUrl(shareUrl);
    if (known && (["ready", "summarizing", "complete"].includes(known.status) || activeJobs.has(known.id))) {
      return taskView(known);
    }

    let source;
    try {
      source = await resolveSource(shareUrl);
    } catch (error) {
      if (closing) throw error;
      if (known?.source) return { ...await taskView(known), retry_error: failure("resolution", error) };
      return taskView(store.recordResolutionFailure(shareUrl, failure("resolution", error)));
    }

    if (closing) throw new Error("工作台正在关闭，请重新连接后投递。");

    const task = store.registerSource(shareUrl, source);
    if (source.mediaUrl) playbackSources.set(task.id, source.mediaUrl);
    if (task.status !== "ready" && task.status !== "complete") startTranscription(task, source);
    return taskView(store.findById(task.id));
  }

  async function getVideoTask(taskId, transcriptOffset = 0, { refreshPlayback = false } = {}) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递，请检查任务 ID。");
    return taskView(task, transcriptOffset, refreshPlayback);
  }

  async function saveVideoNote(taskId, content, token) {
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
      duration_seconds,
      tags: content.tags,
      highlights: content.highlights,
      transcript: content.transcript,
      cleaned_transcript: content.cleaned_transcript,
      personal_points: content.personal_points
    }, task.transcript);
    if (platform === "upload" && duration_seconds === undefined) {
      const transcriptEnd = task.transcript.reduce((end, segment) => Math.max(end, segment.end), 0);
      if (note.highlights.some((segment) => segment.end > transcriptEnd + 0.25)) {
        throw new Error("精华片段超过了本机转录的时间范围。");
      }
    }
    return taskView(store.saveNote(taskId, note, token));
  }

  function readArchivedNote(taskId) {
    if (typeof taskId !== "string" || !taskId.trim()) throw new Error("读取视频笔记需要任务 ID。");
    const task = store.findById(taskId);
    if (task?.status !== "complete" || !task.note) return null;
    const { title, summary, source, highlights = [] } = task.note;
    return {
      taskId: task.id, title, summary, sourceUrl: source?.url ?? null,
      highlights: highlights.map(({ title, start, end }) => ({
        title, startSeconds: start, endSeconds: end,
      })),
    };
  }

  async function listTasks() {
    return Promise.all(store.listRecent().map((task) => taskView(task)));
  }

  function listReadingNotes(limit, offset) {
    return store.listArchivedSources("", limit, offset);
  }

  async function retryTask(taskId) {
    const task = store.findById(taskId);
    if (!task) throw new Error("找不到这条投递。");
    if (task.source?.platform === "upload") {
      startTranscription(task, { ...task.source, localPath: localVideo(task.source) });
      return taskView(store.findById(task.id));
    }
    return submitVideo(task.shareUrl);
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
        await saveVideoNote(task.id, result, token);
      } catch (error) {
        if (closing && task.source.platform === "upload") return; // The web worker can reclaim the expired lease.
        if (store.findById(task.id)?.status !== "complete") {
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

  function getUpload(id) {
    const task = store.findBySource("upload", id);
    return task ? { path: localVideo(task.source), type: task.source.media_type } : null;
  }

  async function close() {
    closing = true;
    clearTimeout(uploadSummaryTimer);
    const active = [...activeJobs.values()];
    for (const { controller } of active) controller.abort(new Error("工作台已关闭，重新投递可继续处理。"));
    await Promise.all(active.map(({ promise }) => promise));
    store.close();
  }

  if (autoSummarizeUploads && summarize) void processUploadNotes();

  return { submitVideo, submitUpload, getVideoTask, saveVideoNote, readArchivedNote, listTasks, listReadingNotes, retryTask, summarizeTask,
    getTranscript, getUpload, listGoals: store.goals.list, saveGoal: store.goals.save,
    getGoalInterview: goalInterviews?.get, advanceGoalInterview: goalInterviews?.advance, readingFeedback, close };
}
