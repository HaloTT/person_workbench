# 个人工作台

个人工作台帮你持续获取值得关注的信息，并积累属于自己的知识库。它根据你关心的主题、当前目标和已有知识筛选内容，支持按需回看和通过微信接收更新。

项目目标、进度和下一步的验收方式见[项目计划](docs/project-plan.md)。

## 当前原型

把结构化视频笔记生成一份可分享的 HTML。笔记保留摘要、原作链接、精炼文字稿和按原片秒数标记的重点。提供视频地址后，可以点击任意片段，也可以从第一段连续播放到最后一段。

## 本地使用

需要 Node.js 20 或更新版本。运行以下命令，再用浏览器打开 `dist/index.html`。

```sh
node scripts/build-note.mjs examples/note.json dist/index.html
```

示例 JSON 展示笔记的结构。用自己的 JSON 文件和有权使用的视频地址生成播放器页面。

```sh
node scripts/build-note.mjs my-note.json dist/index.html --video "https://media.example.com/video.mp4"
```

`--video` 也接受本地视频文件路径。可加 `--poster` 指定封面。省略视频参数时，HTML 仍可以阅读摘要、时间码和精炼稿。提供有效的 HTTPS 视频源时，浏览器直接访问该地址。公开视频源如有时效，生成 HTML 时应传入当前可用的地址。

## 文件结构

| 路径 | 内容 |
| --- | --- |
| `examples/note.json` | Agent 可以读取和编辑的视频笔记示例 |
| `scripts/build-note.mjs` | 从 JSON 生成单文件 HTML |
| `src/note.html` | 移动端和桌面端阅读模板 |
| `src/player.js` | 精华跳播、原片模式和播放进度 |

长期存档保留 `source.id`、`source.url`、摘要、标签和 `highlights`。片段起止位置使用原片的秒数，按播放顺序排列。HTML 内嵌样式和脚本，挂到 HTTPS 网站后，可以把页面链接发到微信。

目前视频地址由生成命令传入。分享链接解析和地址失效后的自动刷新还未接入。私人笔记、视频素材、生成的 HTML 和临时部署凭据由 `.gitignore` 排除。
