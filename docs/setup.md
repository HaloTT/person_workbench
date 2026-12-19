# 安装与换机

## 新电脑启动

如果想使用旧电脑里的资料，先看[换机迁移](#换机迁移)。首次打开网页会创建数据库，之后程序会拒绝把备份覆盖到这个目录。

在 Windows 10/11 上用 Git 克隆主体后，双击根目录的 `workbench.cmd`。也可以在 PowerShell 运行以下命令。

```powershell
git clone https://github.com/HaloTT/person_workbench.git
cd person_workbench
.\workbench.cmd
```

首次安装需要访问 npm、GitHub 和 PyPI。完整安装建议预留至少 4 GB，视频和迁移包另计。启动器使用现有的 Node.js 24 或更新版本与 pnpm。缺少时，启动器校验下载的便携包，保存到项目内的 `.workbench/runtime-tools/`。无需修改系统 PATH。Windows 需要系统自带的 tar。双击会打开浏览器，关闭终端或按 Ctrl+C 可结束这次运行。

已安装 Node.js 24、pnpm 和 tar 的 Windows、macOS、Linux 用户也可在仓库目录执行下列命令。项目脚本请使用 `pnpm run setup`，省略 `run` 会调用 pnpm 自身的初始化命令。

```sh
pnpm run setup
pnpm start
```

第一次运行 `pnpm start` 会自动初始化。默认只监听 [本机 8787 端口](http://127.0.0.1:8787/)。`pnpm start --open` 自动打开浏览器。`pnpm start --lan` 允许同一受信局域网的设备访问，个人数据管理仍有权限限制。

## 安装选项

| 需求 | Windows 命令 | 安装了 pnpm 的电脑 |
| --- | --- | --- |
| 仅准备基础网页与内置主题晨报 | `.\workbench.cmd setup --minimal` | `pnpm run setup --minimal` |
| 补装可选功能、重新检测环境 | `.\workbench.cmd setup` | `pnpm run setup` |
| 交互式登录与扫码 | `.\workbench.cmd setup --login` | `pnpm run setup --login` |
| 只绑定微信 | `.\workbench.cmd wechat login` | `pnpm wechat login` |
| 启动网页，跳过微信 | `.\workbench.cmd start --no-wechat` | `pnpm start --no-wechat` |

初始化时可单独追加 `--no-media`、`--no-finance`、`--no-codex`、`--no-browser`，跳过相应检查和安装。跳过安装不会移除已配置的功能。未启用微信时也能使用本机网页。已绑定时网页成功监听后再启动微信收件器。收件器已在其他终端运行或绑定过期时，网页仍可用。

- **金融插件**在首次安装时由 Git 从私有仓库的 `codex/run` 拉到 `plugins/finance/`。需要在 Git 中登录有读取权限的 GitHub 账号。程序不会替换已有插件目录。已有旧版时，先保存自己的修改，确认在正确分支，再执行 `git -C plugins/finance pull --ff-only`。插件配置保存在 `.workbench/plugins.json`。已有配置和自定义插件会保留。定时复盘、外部行情源和个性化配置见私有仓库 README。
- **模型和转录**优先复用现有配置。缺少工具时会在 `.workbench/tools/` 准备 Codex CLI、uv 管理的 Python 3.12、Sherpa-ONNX、NumPy、FFmpeg、ffprobe、SenseVoice 和 Silero VAD。Codex 的登录需要本人完成。浏览器优先复用 Chrome 或 Edge，找不到时尝试通过 Playwright 安装 Chromium。Windows ARM64 上自动安装的 FFmpeg 需要支持 x64 模拟。其他平台有问题时可按 README 在 `.workbench/local.env` 指定路径。
- **可选功能安装失败**时先看终端给出的下载或路径提示。网络恢复后重跑初始化即可。已设置的环境变量优先于自动写入的路径。Git 克隆不会带上旧电脑的模型、Cookie、API 密钥或公网转发设置。

## 换机迁移

1. 等旧电脑的上传、转录、知识整理和金融采集结束，暂停网页、微信收件器及其他写入。用已经更新的主体和金融插件导出，选择仓库外的**新目录**。各数据库分别创建快照。
2. 用受保护的移动硬盘等方式复制整个文件夹，保留 `migration.json` 与各子目录。**迁移包未加密**，包含私人对话、资料和金融记录，切勿提交到 Git 或放在公开网盘。只恢复本人生成且保管可信的包。
3. 在新电脑克隆主体，先确保 Git 能读取金融私有仓库。Windows 用户可以把整个文件夹拖到 `workbench.cmd` 上，自动安装、恢复并打开首页。也可以按下表操作。
4. 检查笔记、Wiki、视频播放和金融自选。登录 Codex，按需重新扫码绑定微信，重设公网访问、插件权限、个性化数据源与定时任务。启用微信和定时任务前，确认旧电脑不再接收或执行同一任务。

| 在哪台电脑执行 | Windows | 使用 pnpm |
| --- | --- | --- |
| 旧电脑导出 | `.\workbench.cmd migrate export "D:\迁移\工作台"` | `pnpm migrate export "D:\迁移\工作台"` |
| 新电脑恢复 | `.\workbench.cmd setup --restore "D:\迁移\工作台"` | `pnpm run setup --restore "D:\迁移\工作台"` |
| 新电脑日常启动 | 双击 `workbench.cmd` | `pnpm start` |

请将示例路径换成实际位置。也可以把网页创建的[工作台备份](storage.md)作为恢复源，内容以当时所选项目为准。启动器会检查文件校验值、数据库完整性及资料引用，在临时目录中恢复，所有部分通过后再启用。旧资料的引用警告会在结果中保留。

默认导出主体数据库、目标与阅读记录、Wiki 和已导入的资料、全部已归档成片及对应精剪版、网页 Agent 对话和记忆、默认路径的主题晨报订阅与历史，以及私有插件支持的金融存档。可在**导出时**加 `--no-videos` 或 `--no-finance` 减小范围。含金融资料的包需要新版金融插件才能恢复。其他插件、自定义数据目录和单独存放的源文件需另行迁移。

临时上传原片、浏览器缓存、网页 Agent 的待执行操作、旧设备的登录链接、微信绑定和收件记录、本机配置及插件代码不会随包恢复。Agent 的长期记忆需重新选择是否共享给微信。新电脑与旧电脑的数据独立，后续 `git pull` 只更新代码。

若已经打开过空白工作台，请先停止服务，在新的终端中给 `WORKBENCH_DATA_DIR` 指定独立的全新目录，再执行恢复和启动。后续启动也需选择同一目录。不要删除原数据库来绕过保护。

```powershell
$env:WORKBENCH_DATA_DIR = "D:\个人工作台数据"
.\workbench.cmd setup --restore "D:\迁移\工作台"
.\workbench.cmd start
```
