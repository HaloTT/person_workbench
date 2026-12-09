# 工作台本机发布

主体仓库根目录固定检出运行分支 `codex/run`。网页服务和微信收件器从该目录启动，沿用 `.workbench` 数据目录及其中的 `local.env`。工作台使用 8787 端口并保留局域网访问。微信绑定、会话、笔记及发布日志保存在共享数据目录。

金融插件是独立 Git 仓库，`plugins/finance` 根目录也固定检出 `codex/run`。发布金融功能时，先测试并快进插件运行分支。共享数据目录的 `plugins.json` 指向金融插件根目录里的入口，再走主体发布流程。用户体验使用 8787 的正式入口。开发期间使用的临时预览进程应在完成验收后停止。

仅更新插件时，在确认插件测试通过并快进后，在主体根目录执行以下命令。即使主体提交相同，网页和微信收件器也会在等待上传结束后重新加载插件，并执行健康检查。

```powershell
$run = git rev-parse --show-toplevel
& (Join-Path $run 'scripts/workbench-release.ps1') -Resume -ReloadPlugins -RunWorktree $run -DataDirectory (Join-Path $run '.workbench') -NodePath (Get-Command node.exe).Source
```

## 分支与目录

测试通过的开发变更进入各自根目录的 `codex/run`。用户明确要求创建版本发布分支时，从已验收的运行提交按指定名称创建分支，根目录继续检出 `codex/run`。

两个仓库根目录是固定运行目录。开始开发前按 [AGENTS.md 的工作树与运行分支约定](../../AGENTS.md#工作树与运行分支)核对占用，在任务专用工作树开发和验收。

临时工作树的改动验收合入后，核对分支提交已被目标分支包含、工作树干净且没有进程或会话继续使用。备份只保存在目录里的资料，再用 `git worktree remove` 移除目录。

## 运行版本切换

1. 在以 `codex/run` 为基线的任务工作树提交本次要上线的改动。若开发分支与运行分支已经分叉，在干净的候选工作树中先合入 `codex/run`，解决冲突并检查准备发布的提交。
2. 在发布候选工作树中准备锁定的依赖。核对已提交的变更范围，并等正在处理的投递、助手任务和回复发送结束。
3. 执行下面的发布命令。测试通过后，旧网页会暂缓接收新的上传，并等已有的网页视频上传结束，再停止网页与微信收件器。等待超过约 15 分钟或无法确认上传状态时，脚本会中止发布，保留旧进程并尝试恢复接收；此时页面显示的发布提示消失后可以重试上传。随后脚本会在根目录快进 `codex/run`，在依赖清单变更时按锁文件安装，再启动并验证网页与微信收件器。若启动失败，检查命令报告的回退结果和 `.workbench/runtime` 中的日志。
4. 发布完成后确认命令成功退出，记录运行提交、网页健康检查和微信收件器状态。改动涉及手机端交互时，报告手机实测结果或说明待验场景。

从候选工作树运行以下 PowerShell 命令。

```powershell
$source = git rev-parse --show-toplevel
$repository = Split-Path -Parent (git rev-parse --path-format=absolute --git-common-dir)
$data = Join-Path $repository '.workbench'
$run = $repository
$node = (Get-Command node.exe).Source
& (Join-Path $source 'scripts/workbench-release.ps1') -SourceWorktree $source -RunWorktree $run -DataDirectory $data -NodePath $node
```

首次运行先为仓库根目录安装依赖。有尚未登记的旧网页和收件器在仓库根目录运行时，追加 `-PreviousWebProcessId` 和 `-PreviousWechatProcessId`，填写现场核对的两项旧进程编号。后续发布会读取保存在共享数据目录的运行进程记录。

从尚无上传控制接口的版本首次更新时，脚本等待共享数据目录 `uploads` 中旧网页启动后创建的 `.upload-*.part` 文件收尾。历史临时文件会被忽略。首次切换前请暂停新上传，旧网页仍会接收新请求。此后网页会在等待期间明确提示暂时无法接收新上传。

电脑重新登录时，可以用 `-Resume -RunWorktree $run -DataDirectory $data -NodePath $node` 启动已发布的网页和微信收件器。使用 zrok 时，把固定名称连接到独立的公网转发端口 `http://127.0.0.1:8788`。用匿名请求确认视频目录返回 403、工作台接口需要登录，再用签名链接验证阅读页和原片的区间请求。启用完整工作台时，另核对同一登录链接在发出后 24 小时内可重复登录，备用码只能使用一次，退出后当前浏览器会话随即失效。
