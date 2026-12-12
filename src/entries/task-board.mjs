import { buildTaskHistory } from "./web/task-history.js";

const pageSize = 25;
const previewSize = 3;
const states = ["all", "pending", "running", "complete"];
const activityTitles = {
  video: { received: "已接收视频", transcribing: "开始转写", ready: "时间稿已就绪", complete: "笔记已完成", failed: "投递处理失败" },
  search: { received: "已接收搜索", running: "继续搜索", clarification: "等待确认", complete: "搜索处理结束",
    failed: "搜索处理失败", no_match: "未找到匹配视频" },
};

function queueFor(row) {
  if (row.wechat) return "pending";
  if (row.discovery) {
    const { status, candidates, notes } = row.discovery;
    if (status === "running") return "running";
    if (status === "complete" && !notes?.some(note => !note.note_id)) return null;
    if (status === "no_match" && !candidates?.length && !notes?.length) return null;
    return "pending";
  }
  if (row.state === "pending" || row.rendition === "failed") return "pending";
  if (row.state === "running" || ["processing", "pending"].includes(row.rendition)) return "running";
  return null;
}

// Counts on the chart describe submissions. The actionable queues additionally
// include searches, WeChat requests and incomplete work on archived videos.
function countSubmissions(submissions) {
  const stats = { total: submissions.length, pending: 0, running: 0, complete: 0,
    archiveRunning: 0, archiveFailed: 0, douyin: 0, upload: 0, other: 0 };
  for (const task of submissions) {
    stats[task.state]++;
    stats[["douyin", "upload"].includes(task.platform) ? task.platform : "other"]++;
    if (task.rendition === "failed") stats.archiveFailed++;
    if (["processing", "pending"].includes(task.rendition)) stats.archiveRunning++;
  }
  return stats;
}

function received(row) {
  return row.created_at || row.discovery?.created_at || row.wechat?.time || 0;
}

export async function taskBoardPage(params, workbench, wechatConversation, webTask) {
  let filter = params.get("filter") ?? "all";
  const number = params.get("page") ?? "1";
  const focus = params.get("search");
  const currentId = Number(params.get("current"));
  if (!states.includes(filter) || !/^[1-9]\d{0,8}$/.test(number) || (focus !== null && !/^[1-9]\d{0,13}$/.test(focus))) {
    throw Object.assign(new Error("任务筛选或页码无效。"), { statusCode: 400 });
  }
  let wechat;
  let wechatError = false;
  try { wechat = await wechatConversation?.tasks?.(); }
  catch { wechatError = true; }
  const { submissions, discoveries, activity, details } = workbench.taskBoard();
  const { rows, upgrades } = buildTaskHistory(submissions, discoveries ?? []);
  for (const item of wechat?.items ?? []) rows.push({ wechat: item });
  rows.sort((a, b) => received(b) - received(a));
  const pending = rows.filter(row => queueFor(row) === "pending");
  const running = rows.filter(row => queueFor(row) === "running");
  const focused = focus && discoveries?.find(item => item.id === Number(focus));
  // A search can change queues between the preview click and this request.
  // A single successful result is already represented by its note.
  const focusRow = focused && (rows.find(row => row.discovery === focused)
    ?? (focused.notes?.length === 1 && focused.notes[0].note_id
      ? rows.find(row => row.task_id === focused.notes[0].note_id) : null));
  if (focused && filter !== "all" && (!focusRow || queueFor(focusRow) !== filter)) filter = "all";
  const filtered = filter === "all" ? rows : filter === "complete" ? submissions.filter(row => row.state === "complete")
    : filter === "pending" ? pending : running;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const target = focusRow ? filtered.indexOf(focusRow) : -1;
  const page = target >= 0 ? 1 + Math.floor(target / pageSize) : Math.min(Number(number), pages);
  const history = filtered.slice((page - 1) * pageSize, page * pageSize);
  const preview = { pending: pending.slice(0, previewSize), running: running.slice(0, previewSize) };
  const visible = [...history, ...preview.pending, ...preview.running];
  const ids = new Set(visible.flatMap(row => row.task_id ? [row.task_id] : []));
  const videos = new Map((await details([...ids])).map(task => [task.task_id, webTask(task)]));
  function present(list) {
    return list.flatMap(row => {
      if (!row.task_id) return [row];
      const task = videos.get(row.task_id);
      return task ? [{ ...task, created_at: row.created_at, upgradeId: upgrades.get(row.task_id) }] : [];
    });
  }
  return {
    filter, page, pages, total: filtered.length, history: present(history),
    pending: present(preview.pending), running: present(preview.running),
    pendingCount: pending.length, runningCount: running.length, stats: countSubmissions(submissions),
    searchEnabled: Boolean(discoveries), wechatError,
    current: focused || (currentId ? discoveries?.find(item => item.id === currentId) : undefined),
    activity: activity.map(({ kind, event, time, detail }) => ({
      time, detail, title: activityTitles[kind]?.[event] ?? "任务有更新"
    })),
  };
}
