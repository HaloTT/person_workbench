# 个人工作台

个人工作台帮你持续获取值得关注的信息，并积累属于自己的知识库。它根据你关心的主题、当前目标和已有知识筛选内容，支持按需回看和通过微信接收更新。

项目目标、进度和下一步的验收方式见[项目计划](docs/project-plan.md)。

## 局域网工作台

启动电脑上的工作台后，在同一局域网的 iPad Safari 打开它打印的局域网地址。电脑端本机使用时可省略 `--lan`，默认端口为 `8787`。

顶部「快捷操作」可搜索投递、任务、目标、微信会话、设置和已启用的插件页面。电脑上按 `Ctrl+K` 或 `⌘K` 打开面板，使用方向键选中、回车打开。按住 Alt（Mac 上是 Option）可查看当前所有的直达组合键。

```powershell
node scripts/workbench-web.mjs --lan
```

选择录播后，文件直接从浏览器流式写入电脑。页面显示上传进度和速度，也支持粘贴抖音分享链接。录播支持 MOV、MP4、WebM 等常见格式，单次最多 4 GiB。相同文件重复投递时共用本机存档。

时间稿通过本机 FFmpeg 和转录模型生成。上传录播转录后会自动整理成阅读笔记，在「最近任务」可查看进度和结果。网页投递抖音链接后可点击「生成笔记」。工作台优先使用本机已登录的 Codex CLI 生成摘要、精华片段和带原片时间码的清理逐字稿。可以在 `.workbench/local.env` 通过 `WORKBENCH_CODEX` 指定 Codex 可执行文件路径。

微信文字回复和视频笔记可以使用豆包作为备用模型。在 `.workbench/local.env` 设置 `ARK_API_KEY` 和 `WORKBENCH_DOUBAO_MODEL`（已开通通用推理的豆包模型 ID 或端点 ID），然后重启网页和微信收件器。Codex 调用失败或超时时，工作台把该次生成所需的文字发给火山方舟的豆包接口，沿用原任务编号。微信浮窗会记录切换。联网搜索和开发任务继续使用各自的 Codex 调用。方舟配置和用量见[火山方舟模型调用](https://docs.volcengine.com/docs/ark/chat-api?lang=zh)。

阅读页会用黄色标记逐字稿中的重要原话。视频播放时，当前段落仍用独立底色和自动滚动来提示。旧笔记重新生成阅读页时，也会根据已保存的精华和逐字稿标出可匹配的重点。

电脑和同一局域网的 iPad 可以直接打开终端显示的地址。录播笔记采用纯文字版式，包含摘要、精华片段及时间码和逐字稿。原片保存在 `.workbench/uploads/`，可以从工作台的「查看时间稿」回看。

在「新建投递 → 视频解析」可以输入一句话，例如「找某位嘉宾近期的公开发言，整理成阅读笔记给我」。默认按首次公开日期查看最近 30 天，先比较相关性，再比较可核实的公开关注度，默认整理一篇。只要求查找时回来源链接。笔记优先用同一场发言的国内完整版，同场的官方原作和国内转载链接会随笔记保留。已有笔记会复用，可在任务结果中确认用完整版重做。外文逐字稿在同一时间码下交替展示原文和中文译文。

抖音沿用现有解析。B 站和 YouTube 的字幕和音轨读取可使用 [yt-dlp](https://github.com/yt-dlp/yt-dlp)。把可执行文件加入 PATH，或在 `.workbench/local.env` 中设置 `WORKBENCH_YTDLP` 的绝对路径。能取得主办方的可靠带时间码字幕时，工作台也可直接用该字幕整理。国内切片可以单独回看，时间码对应实际用于生成笔记的版本。海外视频在点击来源后加载。

## 微信投递

按下一节安装依赖并准备转录环境后，在准备常驻的电脑上绑定微信 ClawBot。用工作台所有者本人的微信扫描终端提示的本地二维码，在手机上确认。绑定后启动收件进程。

```powershell
pnpm wechat login
pnpm wechat status
pnpm wechat run
```

在同一个 ClawBot 会话粘贴抖音分享文案，或发送录屏视频和视频文件。收件进程自动转录并生成笔记。会话先收到受理回执，完成后收到阅读链接或 HTML。可发「查结果」或「查结果 2」查看进度或再次获取笔记。微信附件接收上限为 100 MiB，较长录播也可以通过工作台网页上传。

同时开启「联网搜索」和「微信视频投递」时，可以在本人微信私聊发送同样的一句话请求。网页和微信共用正在运行的任务。微信会发带编号的回执和最终结果，可发「查进度 #搜2」。等待澄清时在原会话回复，有多项待确认时在回复开头加 `#搜2`。用「用完整版重做 #搜2」为已有的切片笔记生成新的阅读链接，之前的链接仍能打开原笔记。

可以直接在微信里追问最近的对话、视频笔记、工作台目标或助手任务进度。询问今天的节目单等时效信息时，微信助手会搜索公开网页，并在答复里附上来源。联网搜索只使用为这次查询整理的公开关键词。

在工作台首页和插件页，点击右边缘的微信悬浮球打开会话，拖动悬浮球可调整入口位置。底部可以输入文字、插入表情或录制语音。浏览器支持听写时，输入框内的麦克风可以把语音填入草稿。桌面可按 Enter 发送、Shift+Enter 换行。会话右上角的齿轮用于设置微信助手能力。

点击「＋」可以从相册选照片或视频、拍照或选择文件。选好附件后点「发送」，收件器将消息送到已绑定的本人微信，会话显示发送状态。相册和拍摄入口选中的 JPEG、PNG 以图片发送，视频、其他文件和语音录音以附件发送，单个最大 100 MiB。录音可在发送前试听。

点击工作台左下角的齿轮，在「设置 → 界面」调整主题和 0% 至 100% 的面板透明度。

会话按日期显示时间，超过五分钟的间隔会显示新的时间标记。早期记录会标明时间未记录。打开浮窗时，已读状态按实际显示的通知更新。

可以在本机数据目录的 `wechat/appearance.json` 设置 `ownerName` 和 `avatarCredit`，分别显示自己的名称和头像署名。自定义头像存为同目录的 `avatar.png`。

这些能力默认开启，已有联网搜索设置会保留。保存后对新的微信请求生效，已受理的任务会继续完成。关闭近期对话记忆后，助手只使用当前消息理解请求，浮窗仍可查看已记录的会话。网页和微信收件进程使用同一个工作台数据目录。

在本人绑定的私聊可以发「助手：把这三个想法整理成行动清单」或「开发：让微信任务回执显示任务类型，请让另一个 Agent 检查受影响的测试」。也可以直接描述要改的工作台功能。微信会把请求交给后台开发 Agent，由它或受委派的独立 Agent 自己搜索、阅读已提交的工作台主体源码，再起草和审查改动。任务受理和完成时会收到微信回复，可发「查助手任务」或加任务号查询进度。模型接收开发请求和只读源码工具的查询结果。改动保存在本机独立的源码副本里，并回报改动文件、语法检查和文件位置。

抖音视频在微信预览未执行页面脚本时，每个精华时段都有独立的原生播放器。完整的跨段连播在可执行脚本的浏览器里使用。回放卡住时可试「重试播放」。录屏的 HTML 附件可直接阅读摘要、精华和带时间码的逐字稿。

需要从手机打开阅读链接时，在 `.workbench/local.env` 配置 `WORKBENCH_WECHAT_PUBLIC_BASE_URL=https://notes.example.com` 和 `WORKBENCH_WECHAT_PUBLIC_PORT=8788`，把 HTTPS 隧道指向本机的专用阅读端口 `127.0.0.1:8788`。配置后，抖音和录屏的解析结果发一条阅读链接，格式为 `精简视频名解析#任务编号 URL`。「查结果」沿用原投递编号。工作台同域短链的映射保存在本机，默认有效期为三天。旧链接沿用原有效期。打开抖音笔记时，工作台会重新取得播放地址。没有配置 HTTPS 阅读入口时，微信发送独立 HTML 附件。

设置 `WORKBENCH_WECHAT_VIDEO_SHORTLINK_PROVIDER=suol` 后，微信的视频解析结果优先发送缩连网的 HTTPS 短链。免费接口无需令牌。缩连网接收的是单篇笔记的工作台短链，并可能在连续 30 天无人访问后清除这条跳转。可以通过「查结果」再次获取。缩连网不可用时直接发工作台短链。插件阅读页和登录走工作台同域地址。

个人长期使用可设置 `WORKBENCH_WECHAT_PERMANENT_READING_LINKS=1`，启用长期有效的私人视频目录和新生成的单条阅读链接。将目录链接保存在自己的微信里。目录和每条笔记分别验证签名，持有完整目录链接的访客可以阅读该目录里的视频。关闭长期阅读配置会停用这类链接。从同一 zrok 保留名称重新启动隧道可继续使用原地址。

设置 `WORKBENCH_WECHAT_REMOTE_WORKSPACE=1` 后，也可以从同一 HTTPS 域名访问完整工作台。在本人绑定的微信助手私聊发送「工作台登录」，点开回复里的同域短链接即可登录。链接发出后 24 小时内可重复使用，请留在本人私聊中。也可以在入口页输入回复里的 8 位备用码，备用码 10 分钟内有效且只能使用一次。当前浏览器登录保留 30 天，可以在页面右上角退出。桌面和手机使用同一份视频记录、目标、微信设置和已启用的插件。

工作台主机还可以为本人生成一条永久登录链接。打开完整链接并输入六位固定登录码即可登录。连续输错七次后需等待十分钟。永久链接可在主机上撤销或重新生成。

在任务列表中可点击「删除」并确认。未完成的解析会停止，再次投递可开启新任务。已生成的笔记和原视频会保留，已有阅读链接仍可打开。

需要通过本机插件读取指定笔记或向绑定的本人会话发送提醒时，见[本机插件接入](docs/plugins.md)。

## Codex 本地投递

在 Codex 里粘贴公开抖音分享文案，要求用 `person_workbench` 生成视频笔记。工作台识别原作、获取时间稿，Codex 根据时间稿整理内容，工作台将结果保存为 JSON 和可跳播的本地 HTML。同一原作的不同分享链接共用一个任务和笔记。

需要 Node.js 24 或更新版本、pnpm 和 Chrome 或 Edge。在 PowerShell 打开仓库目录运行：

```powershell
pnpm install
codex mcp add person_workbench -- node (Resolve-Path scripts/mcp-server.mjs).Path
```

重新连接 Codex 后，可以输入「用个人工作台处理这条抖音分享，生成摘要、带时间码的清理逐字稿和可回看的片段」。MCP 提供 `submit_video`、`get_video_task` 和 `save_video_note`。任务已完成时直接返回笔记，失败时再次提交可重试。

公开原作没有可用字幕时，从视频音轨本机转录。准备 FFmpeg、装有 `sherpa-onnx` 和 `numpy` 的 Python、SenseVoice 模型目录（含 `model.int8.onnx` 和 `tokens.txt`）以及 Silero VAD 模型。在本机的 `.workbench/local.env` 设置路径：

```dotenv
WORKBENCH_FFMPEG=C:/tools/ffmpeg/bin/ffmpeg.exe
WORKBENCH_ASR_PYTHON=C:/tools/asr/Scripts/python.exe
WORKBENCH_SENSEVOICE_DIR=C:/models/sensevoice
WORKBENCH_VAD_MODEL=C:/models/silero_vad.onnx
```

可选的 `WORKBENCH_BROWSER_PATH` 指定其他 Chromium 浏览器，`WORKBENCH_DATA_DIR` 改变本地存放位置。在线阅读页用 SQLite 存档及当前工作台样式生成，页顶提供「下载 HTML」。独立 HTML 可离线阅读，阅读反馈和自测在在线阅读页使用。抖音原片由来源平台提供，临时播放地址失效后仍可查看摘要、时间码和文字稿，并打开原作链接。

## 本地知识库

在「我的目标」写下初步想法，本机 Codex 会逐轮提问。谈到足够具体时会给出草案，列出大目标、阶段性目标、各阶段的做法和完成条件。可以回来继续回答，也可以向 Agent 提出修改，确认后才将方案写进目标。目标可编辑或暂停。

网页和微信为新视频生成笔记时，会请本机 Codex 参考活跃目标、已确认的方案、相关自测记录及少量相关的旧笔记和 Wiki 片段。有合适的内容时，阅读页会在「对你值得看」里标出理由和原片时间码。

「资料库已有相关内容」和「对已有资料有新补充」都带参照资料。缺少参照时显示「待和已有资料对照」。目标保存在本机 SQLite。重复投递已完成的原作会复用已有笔记。

在线笔记的「阅读反馈」可以标记或撤销已读，也可以按需生成最多三道自测题。答题后可查看解释、原文和时间码。系统保存每道题的首次作答以及相关知识点；与目标直接相关的记录出现在「我的目标 → 掌握证据」。已读记录只表示读过，作答结果是一项可复核的观察。用外网分享链接打开笔记时，需先登录工作台才能查看或提交个人反馈。

在本项目的 Codex 会话中使用 `$person-workbench-knowledge`。提供已完成的视频任务 ID，就可以把相关知识点整理到本地 Wiki。之后可以按主题查询、保存带出处的问答，或检查引用和链接。

```powershell
pnpm knowledge --help
pnpm knowledge sources
pnpm knowledge list
pnpm knowledge evidence
pnpm knowledge check
```

主题页和问答保存在 `.workbench/wiki/`。SQLite 提供已存档的视频笔记和原始时间稿，Wiki 引用任务 ID 和原片时间范围。运行 `pnpm knowledge evidence <关键词>` 可按知识点、目标名称、视频标题或引文查找作答记录。Codex 使用已有的会话来归纳和问答。

## 生成的文件

每份笔记默认导出到 `.workbench/notes/<任务 ID>/`，两份文件由同一条记录生成。

| 文件 | 用途 |
| --- | --- |
| `note.json` | 结构化笔记，供 Agent 读取、迁移或重新生成阅读页。包括原作标识、摘要、精华区间和带时间码的 `cleaned_transcript`。有个人重点时，还会记录对应目标、推荐理由和参照资料。 |
| `index.html` | 给人看的单文件阅读页。浏览器打开即可阅读，也能在媒体地址有效时点击时间码跳转或连播精华。样式和播放器都嵌在页面里，原片由浏览器从来源平台加载。 |

工作台以 `.workbench/workbench.sqlite` 中的投递、完整时间稿和笔记记录为准。手动修改 `note.json` 只影响导出副本，可以用下一节的命令把改动生成新的 HTML。向 MCP 重复保存已完成的笔记时，仍会返回数据库里的版本。

## 本地使用

需要 Node.js 20 或更新版本。运行以下命令，再用浏览器打开 `dist/index.html`。

```sh
node scripts/build-note.mjs examples/note.json dist/index.html
```

示例 JSON 展示笔记的结构。用自己的 JSON 文件和有权使用的视频地址生成播放器页面。

```sh
node scripts/build-note.mjs my-note.json dist/index.html --video "https://media.example.com/video.mp4"
```

`--video` 也接受本地视频文件路径。可加 `--poster` 指定封面。省略视频参数时，HTML 仍可以阅读摘要、时间码和文字稿。提供有效的 HTTPS 视频源时，浏览器直接访问该地址。公开视频源如有时效，生成 HTML 时应传入当前可用的地址。

## 项目目录

### 代码和文档

```text
person_workbench/
├── README.md                      使用方式与目录说明
├── AGENTS.md                      Agent 的开发入口与验收规则
├── GLOSSARY.md                    项目术语表
├── LICENSE                        MIT 许可证
├── .gitignore                     本地数据和生成物的排除规则
├── package.json / pnpm-lock.yaml   运行命令、依赖和锁定版本
├── docs/
│   ├── project-plan.md            产品目标、进度和后续计划
│   └── agents/                    工程规范、任务跟踪和领域文档约定
├── examples/note.json             合成笔记示例
├── scripts/
│   ├── build-note.mjs             JSON → HTML 命令
│   ├── mcp-server.mjs             本机 MCP 启动入口
│   ├── workbench-wechat.mjs       微信绑定与投递入口
│   ├── workbench-knowledge.mjs    本地 Wiki 读取、写入和校验
│   └── workbench-web.mjs          网页与局域网服务启动入口
├── src/
│   ├── local-workbench.mjs        网页与 MCP 共用的本机配置
│   ├── entries/                  MCP、网页、微信和上传入口
│   ├── knowledge/                知识页存储、查询和引用校验
│   ├── submissions/
│   │   ├── workbench.mjs          串联投递、转录、存档和导出
│   │   ├── douyin.mjs             解析抖音原作和公开播放来源
│   │   ├── transcription.mjs      读取字幕或本机语音转录
│   │   └── store.mjs              SQLite 读写、查重和任务状态
│   ├── video-notes/               视频笔记校验、HTML 生成和 Codex 摘要
│   ├── note.html                 阅读页模板
│   └── player.js                 跳播和进度控制
└── test/                          MCP、存档、重试和本地上传回归测试
```

模块职责和依赖约定见[工程设计与编码规范](docs/agents/engineering.md)。运行 `pnpm test` 可验证投递、查重、重试和阅读页生成。

### 本机文件与生成目录

以下路径由 `.gitignore` 排除，按当前使用方式可能只出现在本机。

| 路径 | 用途 |
| --- | --- |
| `.workbench/workbench.sqlite` | 当前工作台的持久化数据，备份时优先保留。 |
| `.workbench/notes/` | 结构化笔记的 JSON 副本，以及本地 MCP 请求生成的独立 HTML。 |
| `.workbench/uploads/` | 录播原片的本地存储，共用内容哈希去重。 |
| `.workbench/reading-link-key` | 签发单条结果链接的凭据。 |
| `.workbench/wechat/` | 微信绑定凭据和收件进度。 |
| `.workbench/wiki/` | 私人的 Markdown 知识页和问答。 |
| `.workbench/local.env`、`.codex/config.toml` | 本机转录路径和 Codex 项目配置。 |
| `node_modules/`、`.workbench/pnpm-store/` | 安装好的依赖与下载缓存。 |
| `dist/` | 运行 CLI 演示命令后生成的页面。 |
