# Issue tracker

主体项目的任务和规格放在 [HaloTT/person_workbench 的 GitHub Issues](https://github.com/HaloTT/person_workbench/issues)。

## Conventions

- 使用已连接的 GitHub 工具。如果当前环境使用 GitHub CLI，命令明确指定 `--repo HaloTT/person_workbench`。
- 查看任务时，读取编号、标题、正文、状态、标签和评论。列出任务时，按工作所需的状态和标签筛选。
- 发布任务时，创建包含标题和完整正文的 Issue。使用 GitHub CLI 时，多行正文通过 `gh issue create --title "..." --body-file <path> --repo HaloTT/person_workbench` 提交。
- 维护任务时，用评论记录讨论，用 [标签映射](triage-labels.md) 更新分流状态。关闭任务前记录结果或原因。
- 子任务和阻塞关系优先用 GitHub 原生功能。工具缺少这些功能时，在子任务正文开头用 `Part of #<父任务>`，在被阻塞的任务正文开头用 `Blocked by: #<阻塞任务>`。所有阻塞任务关闭后，当前任务才可开始。
- 公开任务只记录主体项目的需求。私有金融插件的实现、实盘记录和凭据留在私有环境中。

## Pull requests as a triage surface

**PRs as a request surface: no.**

## When a skill says "publish to the issue tracker"

在 `HaloTT/person_workbench` 创建 GitHub Issue。

## When a skill says "fetch the relevant ticket"

按编号或链接读取 Issue 的正文、标签和讨论。

## Wayfinding operations

- 用 `wayfinder:map` 标记总览 Issue，在正文记录笔记、已定决策和待澄清问题。
- 在总览下创建子任务，用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task` 表示类型。
- 依次查看子任务，选择第一个开放、未分配、没有未关闭阻塞项的任务。开始工作时将任务分配给当前执行者。
- 完成时在子任务写下结果并关闭，然后把决策摘要和子任务链接补入总览。
