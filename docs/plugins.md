# 本机插件接入

微信接收器加载插件后，可以为插件提供已归档视频笔记读取和微信通知。网页工作台使用同一份配置显示已安装的插件，并加载插件提供的子页面。配置在进程启动时读取，请使用你信任的本机模块。

## 启用插件

在本机的 `.workbench/plugins.json` 写入插件列表。每个插件使用一个稳定、唯一的 `id`。模块路径可以是绝对路径，也可以相对于配置文件。

```json
{
  "plugins": [
    {
      "id": "example-notice",
      "module": "../examples/local-notice-plugin.mjs",
      "config": {}
    }
  ]
}
```

在工作台根目录设置 `WORKBENCH_PLUGINS_FILE=.workbench/plugins.json` 到本机 `.workbench/local.env`，再运行 `pnpm wechat run`。这份示例启动后会在本人会话产生一条带「插件合成示例」标记的提醒。首次成功发送后，重复启动会沿用同一个出队记录。运行 `pnpm web` 查看网页菜单。未设置路径时，网页会读取工作台数据目录内的 `plugins.json`。空插件数组也可以独立启动主体。

## 插件模块

本机 ES 模块导出 `start({config, signal, notify, readArchivedNote, generateStructured, publishReadingPage})`。可在其中安排定时任务，并返回可选的清理函数。退出或停用时，主体先触发 `signal`，再等待清理完成。请让启动尽快返回，并让后台请求和等待响应 `signal`。

- `await notify({id, text})` 接收非空的事件 ID 和文本。成功返回 `{id, status}`，`queued` 表示新增入队，`duplicate` 表示同一插件的事件已存在。重复提交保留首次正文；提交失败时可用原 ID 重试。发送和重试由微信接收器异步执行，未取得本人会话时继续保留待发记录。
- `await readArchivedNote(taskId)` 读取现有存档里的任务，返回 `{taskId, title, summary, sourceUrl, highlights}`。每个片段有 `title`、`startSeconds` 和 `endSeconds`，没有原作链接时 `sourceUrl` 为 `null`。找不到任务或任务尚未归档时返回 `null`。
- `await generateStructured({prompt, schema, signal})` 调用工作台配置的 Codex CLI，使用最长 32,000 字符的提示和 JSON Schema，返回解析后的 JSON。该调用限制工具、文件写入和网页搜索。插件负责筛选提示中的材料、校验结果、保存业务状态和决定重试时机。CLI 失败、超时或任一信号取消会抛出错误。
- `await publishReadingPage({id, html})` 归档一份单文件 HTML，返回 HTTPS 签名链接字符串。填写最长 200 个字符的页面 ID 和最多 2 MiB 的 UTF-8 HTML。同一插件使用相同 ID 重试会保留第一次成功归档的正文。归档后可将链接交给 `notify`，发送及其重试由通知队列处理。无效输入或归档失败会抛出错误。

只有配置 `WORKBENCH_WECHAT_PUBLIC_BASE_URL` 和 `WORKBENCH_WECHAT_PUBLIC_PORT` 的主体才提供 `publishReadingPage`。在合成示例的 `config` 中启用 `"readingPage": true` 可验证发布和通知。读取不需要工作台会话，持有完整链接即可查看对应页面。链接沿用工作台已有的有效期配置，默认三天。页面允许内联样式和用户点击跳转，浏览器禁用脚本、表单和外部资源加载。已有仅调用 `notify` 的插件沿用原接口。

### 网页菜单与子页面

插件可以额外导出 `createWebWorkspace({ config, dataDirectory })`，返回 `{ title, pages }`。标题是一级菜单名称。子页面按声明的顺序排列，点击一级菜单会打开第一个子页面。

每个页面声明 `{ id, title, render }`。页面 ID 只用小写英文字母、数字和连接号。调用 `render({ searchParams, workspacePath })` 返回单文件 HTML，可异步。日期等筛选参数通过 `URLSearchParams` 读取。插件可使用 GET 表单以及指向 `workspacePath` 下其他页面的链接。页面在受限框架里显示，可使用内联 CSS，站点结构、导航与访问限制由主体管理。历史数据和业务查询由插件负责。没有提供子页面的已安装插件仍出现在菜单中。

有本机表单的页面可声明 `submit({ form })`。主体在通过本机或局域网工作台打开页面时，为 `render` 提供 `formAction: { path, token }`。使用 `method="post"`、`action=path` 及名为 `_workbench_form` 的隐藏字段提交该 token。校验通过后，`submit` 收到移除 token 的 `URLSearchParams`，并返回用于重定向到同一页面的 `URLSearchParams`。主体验证来源、页面凭据和请求体大小，插件验证输入并执行保存。外网插件页继续使用只读视图，此时 `formAction` 为空。

插件页面在桌面和手机使用同一个地址。页面声明视口，筛选和菜单支持触摸操作，宽表格使用自己的横向滚动区。开发和发布时按[桌面与手机验收](agents/engineering.md#桌面与手机验收)检查受影响的流程。

网页加载可选的页面接口。微信接收器继续调用原有的 `start` 接口。可运行的合成示例见 [local-notice-plugin.mjs](../examples/local-notice-plugin.mjs)。
