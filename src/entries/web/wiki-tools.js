import { element } from "./navigation.js";
import {
  button, card, chooser, date, delta, empty, field, fold, form, group, hint, input, line, link, node,
  pages, pathFor, row, submit, tag, title, toggle
} from "./wiki-ui.js";

const statuses = { queued: "排队中", running: "整理中", done: "已整理", failed: "整理失败", skipped: "已跳过" };

function importForm(run) {
  const name = input("资料标题", "", { required: true, maxLength: 200 });
  const text = input("正文", "", { rows: 5, maxLength: 500000, placeholder: "在这里粘贴文章、网页正文或想法…" });
  const url = input("原文链接", "", { type: "url", placeholder: "https://" });
  const file = input("资料文件", "", { type: "file", accept: ".md,.markdown,.txt,.html,.htm,.pdf,.png,.jpg,.jpeg,.webp" });
  const problem = element("p", "error");
  problem.setAttribute("role", "alert");
  file.addEventListener("change", () => {
    if (file.files[0] && !name.value) name.value = file.files[0].name.replace(/\.[^.]+$/, "");
  });
  return form(async () => {
    const upload = file.files[0];
    const data = { title: name.value.trim() };
    if (url.value.trim()) data.url = url.value.trim();
    problem.textContent = "";
    if (Boolean(upload) === Boolean(text.value.trim())) {
      problem.textContent = "请选择一个文件或粘贴一段正文，两种方式任选其一。";
      return;
    }
    if (upload) {
      if (upload.size > 6 * 1024 * 1024) {
        problem.textContent = "文件超过 6 MB。";
        return;
      }
      data.filename = upload.name;
      try {
        data.base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.addEventListener("load", () => resolve(reader.result.split(",")[1]));
          reader.addEventListener("error", reject);
          reader.readAsDataURL(upload);
        });
      } catch { problem.textContent = "无法读取此文件，请重新选择。"; return; }
    } else data.text = text.value.trim();
    await run("import", data, "已导入资料。");
  }, field("资料标题", name), field("正文", text), field("或选择文件", file),
  hint("支持 TXT、Markdown、HTML、PDF、PNG、JPEG、WebP，最大 6 MB。"),
  hint("图片和没有文字层的 PDF 页面会交由已登录的 Codex 识字。知识库只保存提取的文字。"),
  field("原文链接（选填，仅作出处）", url), group(submit("导入并整理"), problem));
}

export function sourceView({ sources, jobs, pages: topics }, run) {
  const limit = chooser("补录数量", [5, 10, 20].map(n => [n, n + " 条"]), 5);
  const search = input("筛选资料", "", { type: "search", placeholder: "搜索资料标题" });
  const state = chooser("整理状态", [["", "所有状态"], ["new", "未整理"], ...Object.entries(statuses)]);
  const list = node("div", "wk-list");
  const taskBySource = new Map(jobs.map(job => [job.id, job]));
  const all = new Map([...jobs, ...sources].map(item => [item.id, item]));
  const bySource = new Map();
  for (const topic of topics) {
    for (const item of [...topic.points, ...topic.questions]) {
      for (const ref of item.refs) {
        if (!bySource.has(ref.task_id)) bySource.set(ref.task_id, new Set());
        bySource.get(ref.task_id).add(topic.name);
      }
    }
  }
  function update() {
    const rows = [];
    for (const item of all.values()) {
      const id = item.id;
      const job = taskBySource.get(id);
      if (!item.title.toLowerCase().includes(search.value.trim().toLowerCase()) ||
          (state.value && state.value !== (job?.status || "new"))) continue;
      const direct = id.startsWith("ext-") ? pathFor(id, "source") : "/notes/" + encodeURIComponent(id) + "/";
      const origin = link(item.title, direct);
      if (!id.startsWith("ext-")) { origin.target = "_blank"; origin.rel = "noopener noreferrer"; }
      const actions = group();
      if (!item.error && !["running", "queued"].includes(job?.status)) {
        const label = job?.status === "failed" ? "重试" : job?.status === "done" ? "重新整理" : "整理";
        actions.append(button(label, () => run("retry", { id }, "已加入整理队列。")));
      }
      if (["running", "queued", "failed"].includes(job?.status) || (!job && !item.error)) {
        actions.append(button("跳过", () => run("skip", { id }, "已跳过此来源。")));
      }
      if (item.personal) actions.append(button("整理我的笔记", () => {
        if (confirm("将这条资料里的个人笔记单独整理到私人知识库？")) run("personal", { id }, "已提交个人笔记。");
      }));
      const linked = bySource.get(id);
      rows.push(line(row(group(origin, tag(statuses[job?.status] || "未整理")), actions),
        item.error ? element("p", "error", item.error) : null,
        linked ? fold("引用此资料的页面 · " + linked.size, pages([...linked])) : null,
        job?.updated_at ? hint(date(job.updated_at)) : null, job?.error ? element("p", "error", job.error) : null));
    }
    list.replaceChildren(...(rows.length ? rows : [empty("没有符合条件的资料。")]));
  }
  search.addEventListener("input", update);
  state.addEventListener("change", update);
  update();
  return [card(row(title("历史补录"), group(limit,
    button("分批补录", () => run("batch", { limit: Number(limit.value) }, "已安排补录，请查看下方整理进度。"), "btn primary"))),
  hint("分批整理未处理的历史笔记。主动选择「整理我的笔记」后才会加入相应的个人文字。"),
  fold("导入文章、网页、文档或图片", importForm(run))),
  card(row(title("来源资料"), group(search, state)), list)];
}

const reviewKinds = { conflict: "观点分歧", update: "改写", rewrite: "改写", merge: "合并", review: "待核实", add: "新增", stale: "出处变动" };
export function reviewView({ sources, reviews, pages }, run) {
  const rows = reviews.map(item => card(
    row(group(title(item.name), tag(reviewKinds[item.kind] || "待确认")), pages.some(page => page.name === item.name)
      ? link("查看主题", pathFor(item.name)) : null),
    hint(item.reason), delta(item, sources),
    group(button("确认更新", () => run("decide", { id: item.id, accept: true }, "已确认更新。"), "btn primary"),
      button("不采纳", () => run("decide", { id: item.id, accept: false }, "已保留原内容。"), "btn secondary"))));
  return rows.length ? rows : [card(title("待确认更新"), empty("没有待确认的更新。"))];
}

const actionNames = {
  ingest: "整理", add: "新增", edit: "编辑", create: "创建", undo: "撤回", rename: "重命名", merge: "合并",
  split: "拆分", update: "更新", review: "审阅", accept: "确认更新", answer: "保存问答", star: "收藏", "file-answer": "归入主题"
};
export function historyEntries({ history, sources }, run) {
  return history.map(item => line(
    row(group(element("strong", "", item.name), tag(actionNames[item.action] || item.action)), hint(date(item.created_at))),
    item.before || item.after ? fold("查看改动", delta(item, sources)) : null,
    item.canUndo ? button("撤回此次更新", () => {
      if (confirm("撤回「" + item.name + "」的此次更新？")) run("undo", { id: item.id }, "已撤回更新。");
    }) : null));
}

function versionPreview(preview, run) {
  const { result, id, sync } = preview;
  const { added, changed, removed, unchanged, paths, token, status } = result;
  const push = status === "push";
  const allowed = !sync || push || status === "pull";
  const label = sync ? (push ? "上传到同步目录" : "从同步目录恢复") : "恢复此备份";
  return node("div", "wk-preview", title(sync ? "同步预览" : "恢复预览"), hint(result.message || date(result.created_at) || id),
    added != null ? element("p", "", "新增 " + added + " · 修改 " + changed + " · 移除 " + removed + " · 不变 " + unchanged) : null,
    paths?.length ? fold("查看变更文件（最多 20 项）", ...paths.map(path => hint(path))) : null,
    allowed && !push ? hint("恢复会替换本机知识页、外部资料和历史版本，并清空整理任务及待确认更新。原有视频笔记不会被改动。") : null,
    allowed ? button(label, () => {
      if (confirm(label + "？请确认已核对文件差异。")) {
        if (sync) run("sync", { mode: status, token }, "同步完成。");
        else run("restore", { id, token }, "已恢复备份。");
      }
    }, "btn primary") : null);
}

export function toolsView({ settings, report, backups, configured }, run, preview) {
  const auto = toggle("自动整理新归档的视频笔记", settings.auto);
  const weekly = toggle("每周检查知识库", settings.weekly);
  const issues = [...(report?.errors || []), ...(report?.warnings || [])];
  return [node("div", "wk-columns",
    card(title("整理设置"), form(() => run("settings", {
      auto: auto.querySelector("input").checked, weekly: weekly.querySelector("input").checked
    }, "已保存整理设置。"), auto, weekly, group(submit("保存设置", "btn secondary")))),
    card(row(title("知识检查"), button("立即检查", () => run("check", {}, "知识检查完成。"), "btn secondary")),
      hint(report?.checked_at ? "上次检查 · " + date(report.checked_at) : "检查引用、重复主题和孤立页。"),
      issues.length ? node("ul", "wk-issues", issues.map(text => element("li", "", text)))
        : report?.checked_at ? empty("未发现需要处理的问题。") : null)),
    card(row(title("备份与恢复"), button("创建备份", () => run("backup", {}, "已创建备份。"), "btn primary")),
      hint("备份和同步包含私人知识页、导入的资料及版本记录。原片、视频笔记、目标和自测保留在本机。"),
      preview && !preview.sync ? versionPreview(preview, run) : null,
      backups.length ? backups.map(item => line(row(hint(date(item.created_at) + " · " + item.files + " 个文件 · " + Math.ceil(item.bytes / 1024) + " KB"),
        button("预览恢复", () => run("preview", { id: item.id }, "请核对恢复范围。"))))) : empty("还没有备份。")),
    card(row(title("跨设备同步"), configured ? button("预览同步", () => run("sync", { mode: "preview" }, "已读取同步差异。"), "btn secondary") : null),
      configured ? hint("先比较本机和同步目录的内容。双方同时有改动时，请先处理冲突。") :
        hint("尚未连接同步目录。在本机设置 WORKBENCH_WIKI_SYNC_DIR 后重启工作台，可使用自己的云盘同步文件夹。"),
      preview?.sync ? versionPreview(preview, run) : null)];
}

export function editor(page, data, run) {
  const { name, revision } = page;
  const description = input("摘要", page.summary || "", { rows: 3 });
  const type = chooser("页面类型", "领域 主题 概念 实体 方法 对比 问答".split(" ").map(t => [t, t]),
    page.type || (page.kind === "qa" ? "问答" : "主题"));
  const aliases = input("其他称呼", (page.aliases || []).join("，"));
  const related = input("相关主题", page.related.join("，"));
  const goals = data.insights.goals.map(goal => ({ id: goal.id, choice: toggle(goal.title, page.goals?.includes(goal.id)) }));
  const points = page.points.map((point, i) => input("知识点 " + (i + 1), point.text, { rows: 3, required: true }));
  const questions = page.questions.map((entry, i) => ({
    question: input("问题 " + (i + 1), entry.question, { required: true }),
    answer: input("回答 " + (i + 1), entry.answer, { rows: 3, required: true })
  }));
  const terms = el => el.value.split(/[,，]/u).map(word => word.trim()).filter(Boolean);
  const edit = form(() => run("edit", { page: {
    ...page, summary: description.value.trim(), type: type.value, aliases: terms(aliases), related: terms(related),
    goals: goals.filter(goal => goal.choice.querySelector("input").checked).map(goal => goal.id),
    points: page.points.map((item, i) => ({ ...item, text: points[i].value.trim() })),
    questions: page.questions.map((item, i) => ({ ...item, question: questions[i].question.value.trim(), answer: questions[i].answer.value.trim() }))
  } }, "已保存主题。"), field("类型", type), field("摘要", description), field("其他称呼，用逗号分隔", aliases),
  field("相关主题，用逗号分隔", related), goals.length ? node("div", "", hint("关联目标"), group(...goals.map(goal => goal.choice))) : null,
  hint("修改知识点和回答时，请确保原出处仍然支持新的表述。"),
  points.map((p, i) => field("知识点 " + (i + 1), p)),
  questions.flatMap((q, i) => [field("问题 " + (i + 1), q.question), field("回答 " + (i + 1), q.answer)]), group(submit("保存主题")));
  const newName = () => input("新主题名称", "", { required: true, maxLength: 90 });
  const rename = newName(), split = newName();
  const merge = chooser("并入已有主题", data.pages.filter(p => p.name !== name && p.kind === page.kind).map(p => [p.name, p.name]));
  const point = chooser("要拆分的知识点", page.points.map((p, i) => [i, p.text.slice(0, 48)]));
  function move(action, target, more) {
    const to = target.value.trim();
    if (action === "merge" && !confirm("将「" + name + "」合并到「" + to + "」？")) return;
    run(action, { name, revision, to, ...more }, "主题已更新。", pathFor(to));
  }
  return card(fold("编辑主题", edit), fold("管理主题",
    form(() => move("rename", rename), field("新名称", rename), group(submit("重命名", "btn secondary"))),
    merge.options.length ? form(() => move("merge", merge), field("并入已有主题", merge), group(submit("确认合并", "btn secondary"))) : null,
    page.points.length > 1 ? form(() => move("split", split, { index: Number(point.value) }),
      field("移出知识点", point), field("拆分后的新主题", split), group(submit("拆分", "btn secondary"))) : null));
}
