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

本机 ES 模块导出 `start({config, workspacePath, signal, notify, notificationScope, readArchivedNote, listArchivedNotes, scoreKnowledgeRelevance, generateStructured, publishReadingPage, registerWechatCommand, registerWechatAgentTool})`。可在其中安排定时任务，并返回可选的清理函数。退出或停用时，主体先触发 `signal`，再等待清理完成。请让启动尽快返回，并让后台请求和等待响应 `signal`。

0.1.0 开发版为 `start` 与 `createWebWorkspace` 增加可选字符串 `notificationScope`，用于区分插件实例和微信绑定。相同插件使用同一机器人和收件人时，重新登录后值不变。更换实例、机器人或收件人后值不同。网页未绑定、读取失败或旧版主体可能没有此属性。仅用于比较相等性，请勿作为访问凭据、写进通知正文或显示在页面上。

需要把待发内容存到次日的插件，可参考[主题晨报](../plugins/topic-brief/brief.mjs)。首次保存待发记录时一并保存作用域。重启后，只有作用域一致才向该绑定补发。若旧记录无法确定原收件人，请暂停并在本人页注明原因。无需跨进程补发的插件可忽略此属性。页面可在显示状态时重新读取参数对象上的 `notificationScope` 以匹配当前绑定。

0.1.0 开发版为明确配置 `"useWiki": true` 的受信插件提供可选的 `await scoreKnowledgeRelevance(["剪辑采访中的停顿"])`。传入至多 2000 段候选文章文本，每段至多 2000 字符。返回同序数字数组。命中活跃目标下待复核的知识点得 2，只有收录、阅读或自述记录得 1，其余得 0。只在本机做词语匹配，不返回个人原文。分数也能反映用户兴趣，仅对可信模块开启。输入无效、插件停用或读取失败时抛错。旧版主体或未开启时服务为空，建议保留原有排序。可参考[主题晨报](../plugins/topic-brief/brief.mjs)。

0.1.0 开发版中，各实例并发启动，每个实例有独立的取消信号和 15 秒启动期限。启动抛错、模块无法加载或异步启动超时会撤销该实例的微信指令和工具，正常实例及微信收件继续运行。重复 ID 的实例都跳过，避免误用同一份事件记录。启动阶段已经入队的通知按原 ID 去重。微信浮窗的「收件状态」记录最近一次成功启动时间和失败环节，页面菜单只代表网页模块可用性。插件仍与主体共用 Node.js 进程，请勿在启动函数中同步阻塞事件循环。

0.1.0 开发版开始向 `start` 提供 `workspacePath`，值与该实例页面的 `render` 收到的路径一致，形如 `/plugins/example-notice`。路径里的实例 ID 已进行 URL 编码。插件发布同站阅读页时，可在该路径后追加自己声明的页面 ID，例如 `${workspacePath}/history`，让读者打开对应的工作台页面。外网工作台的登录要求照常生效。兼容早期主体时，先检查 `workspacePath` 是否存在，再显示此入口。

- `await notify({id, text, image?, imageFirst?, triggeredAt?, expiresAt?})` 接收非空的事件 ID 和正文。正文可包含完整的 HTTPS 链接。需要配图时传入 `image: {bytes, mimeType: "image/png"}`，其中 `bytes` 是最多 100 MiB 的 PNG 文件内容（`Uint8Array` 或 Node.js `Buffer`）。正文和图片一起入队，默认先发正文。传入 `imageFirst: true` 时，微信确认收到图片后再发正文。`expiresAt` 使用 Unix 毫秒时间戳，到期后丢弃待送达的正文或图片，事件 ID 继续用于去重。依赖图文顺序或到期行为的插件需要同时部署支持相应字段的主体版本。
- 通知返回 `{id, status}`，其中 `queued` 表示已入队，`duplicate` 表示同一插件已使用过该 ID。重复提交保留首次的正文和配图。输入无效或入队失败会抛错，修正后可用原 ID 重试。未取得本人会话时，接收器保留待发内容。服务拒绝请求或同一步骤连续三次失败后，接收器暂停发送。
- 0.1.0 开发版支持在 `notify` 中附加可选的 `triggeredAt`，传入正整数 Unix 毫秒时间戳。如有 `expiresAt`，触发时间须早于它。图卡使用已有的 `imageCard.triggeredAt`。原有调用可保持不变。事件编号会出现在本人通知记录中，请使用不含凭据或临时链接的稳定编号。对时效性消息显式传入 `expiresAt`，避免过期补发。
- 浮窗「通知记录」按插件实例与事件编号显示触发、入队、分步发送确认、暂停、恢复和过期。缺失的历史时间显示未知。可在网页重试有失败记录且仍有效的纯文字提醒，重复操作只恢复一次。图文和合图仍遵循下述会话恢复规则。已确认的步骤不会再次发送。
- 图片卡片提醒可传入 `imageCard: { group, title, detail, triggeredAt }`，同时提供 `image`、`text` 和 `expiresAt`。分组、标题、摘要须非空，长度上限分别为 80、120、600。触发时间是早于到期时间的 Unix 毫秒时间戳。支持该字段的主体使用本机 Chromium 给图加上标题、摘要和北京时间，微信只发送图片。同一插件同一分组中已可发送的提醒立即按触发时间合图，每张最多容纳 16 条，后续到队的提醒进入下一张。旧版主体按原有图文流程发送。
- 微信拒发合图后，该组等待本人发来含有效会话凭证的新消息。恢复时汇总仍有效的待发提醒，到期记录直接丢弃。对微信尚未确认的发送沿用原消息编号，独立重试以免重复发送。
- 微信的会话回复、投递回执和本人手动消息优先发送。已开始发送的插件图片或正文会完成当前步骤，再处理下一条。
- 采用原有图文流程的带图通知从首次暂停起有一小时的恢复期。期间本人向绑定的微信私聊发一条新消息，接收器取得有效会话后，沿用原发送 ID 续发失败的步骤。正文已获确认时只补发图片。重启保留步骤和原截止时间，重复的入站消息不会触发恢复。超过一小时的暂停记录留存待查。升级前已经暂停且未记录失败步骤的通知也保留待查，避免把已确认的正文再发一次。
- `await readArchivedNote(taskId)` 读取现有存档里的任务，返回 `{taskId, title, summary, sourceUrl, highlights}`。每个片段有 `title`、`startSeconds` 和 `endSeconds`，没有原作链接时 `sourceUrl` 为 `null`。找不到任务或任务尚未归档时返回 `null`。
- 0.1.0 开发版新增 `await listArchivedNotes({ tag, after, through, limit, cursor })`。它按一个完整标签、首次归档时间从新到旧查询，`after` 排他、`through` 包含，均为含时区的 ISO 日期时间。返回 `{ notes, nextCursor }`，每条笔记在单笔读取字段上增加 `archivedAt`。同一毫秒按任务 ID 降序；下一页沿用原条件并传入游标，末页游标为 `null`。每页默认 50 条，支持 1–100 条。无匹配返回空列表，参数无效或插件已停止时抛错。旧版主体可用 `typeof listArchivedNotes === "function"` 判断支持情况。升级前的存档没有可靠的首次归档时间，继续通过任务 ID 读取；重新投递或改标题均保留原归档时间。
- `await generateStructured({prompt, schema, signal})` 调用工作台配置的 Codex CLI，使用最长 32,000 字符的提示和 JSON Schema，返回解析后的 JSON。该调用限制工具、文件写入和网页搜索。插件负责筛选提示中的材料、校验结果、保存业务状态和决定重试时机。CLI 失败、超时或任一信号取消会抛出错误。
- `await publishReadingPage({id, html})` 归档一份单文件 HTML，返回工作台 HTTPS 短链接字符串。填写最长 200 个字符的页面 ID 和最多 2 MiB 的 UTF-8 HTML。同一插件使用相同 ID 重试会保留第一次成功归档的正文。可将完整链接交给 `notify`，发送及其重试由通知队列处理。无效输入或归档失败会抛出错误。

只有配置 `WORKBENCH_WECHAT_PUBLIC_BASE_URL` 和 `WORKBENCH_WECHAT_PUBLIC_PORT` 的主体才提供 `publishReadingPage`。在合成示例的 `config` 中启用 `"readingPage": true` 可验证发布和通知。持有完整链接即可查看对应页面。链接沿用工作台已有的有效期配置，默认三天。升级前生成的签名长链接在原有效期内仍可打开。插件应原样使用返回的 URL。页面允许内联样式和用户点击跳转，浏览器禁用脚本、表单和外部资源加载。已有仅调用 `notify` 的插件沿用原接口。

例如，下面的查询返回指定日期范围内首次归档且带「示例主题」标签的笔记。

```js
const window = { tag: "示例主题", after: "2026-12-01T08:00:00+08:00", through: "2026-12-02T08:00:00+08:00" };
const { notes, nextCursor } = await listArchivedNotes({ ...window, limit: 10 });
```

图片参数在包含图片通知扩展的 0.1.0 开发版中可用。原有 `notify({id, text})` 调用和升级前已入队的文字通知可继续使用。在合成示例同时设置 `"readingPage": true` 和 `"image": true`，即可用独立的示例 ID 验证带链接的正文与 PNG 图片。

### 本人微信指令

0.1.0 开发版中，本人直接发送的「记录实践｜」或「记录实践|」开头的文字由主体处理，不参与插件指令匹配。支持的视频链接和附件仍按原有投递流程处理。详见[目标进度和实践记录](goal.md)。

本版微信接收器提供 `registerWechatCommand({ match, handle })`。每个插件可在启动时注册一个处理函数。`match` 使用不带 `g`、`y` 的正则，可覆盖多种自然语句。无效或重复注册会抛出错误。支持旧版主体时用可选调用 `registerWechatCommand?.(...)`。原有插件可以继续只使用通知等服务。

接收器只匹配绑定人私聊中单独发送的纯文本，去除首尾空白，最多 6,000 个 UTF-16 代码单元。包含引用、转发、附件、支持的视频链接，或已被主体识别为进度查询、工作台登录、显式开发指令的消息均沿既有流程处理。多个插件同时匹配时，主体回复请用户澄清。匹配唯一时，接收器调用 `await handle({ id, text, signal })`，传入当前消息的稳定 ID、原文和取消信号。插件负责从原文区分请求执行、讨论和否定，并校验、保存自己的业务数据。

处理函数可返回非空字符串，或返回 `{ images?, files?, text? }`。正文取去除首尾空白后的前 3,000 个 UTF-16 代码单元。图片项是 `{ filename, mimeType: "image/png", bytes }`，文件项是 `{ filename, bytes }`。附件合计 1 到 5 项，每项最多 100 MiB。先发图片，再发文件和可选正文，分别按数组顺序发送。使用附件回复的插件需要部署支持相应返回值的主体版本。同一条微信重复到达会复用收件记录。接收器中断后可能用同一个 `id` 再次调用处理函数，涉及写入时应将该 ID、操作结果和回执一同持久化，重放时返回原回执。抛出错误时，主体记录失败并发送未取得结果的回执。插件停用时撤销注册。

### 微信会话工具

使用 `registerWechatAgentTool({ name, description, inputSchema, effect, confirmation, handle })` 提供可由 Agent 组合调用的业务函数。工具名在插件内唯一，以小写字母开头，其余可用小写字母、数字、下划线或连接号，最多 40 个字符。描述最多 600 个字符，说明用途、参数语义、能自动查询的值和业务限制。绑定人直接发送的纯文本在开启微信对话和「插件工具」时可使用这些工具。「插件工具」默认沿用启用状态，关闭后微信不调用插件，网页仍按本端独立授权。

- `inputSchema` 是 JSON Schema 对象。使用 `type: "object"`、`properties`、`required` 和 `additionalProperties: false`。把声明的字段都列入 `required`，可省略值用可空类型并传 `null`。无参数工具使用空对象。主体按所选工具的 schema 校验参数，然后调用 `handle({ id, args, signal })`。例如行情查询可接受 `{ target: "合成科技", code: null }`。
- 默认 `effect: "read"`。查询可返回字符串，或返回 `{ ok, text, data? }`。可查询的参数由 Agent 先调用读取工具，再用 `data` 或可核对的文字结果组合下一次调用。用户需要图片或附件时，把生成附件的工具作为最终调用，返回 `{ images?, files?, text? }`。
- `effect: "write"` 用于用户已明确委托的操作。插件核验字段和业务约束，并返回 `{ ok, text, operationKey? }`。同一意图下的 `operationKey` 最多 200 个字符，成功回执可以取代同工具的早期失败。需要整体提交时，请提供一个具备整体提交语义的工具。
- 0.1.0 开发版新增可选布尔字段 `confirmation`，默认 `false`。需要二次确认的写入（如删除、授权、覆盖）应声明 `confirmation: true`。微信展示操作、影响和参数，必须先送达，再由本人在 30 分钟内回复「确认操作 #编号」或「取消操作 #编号」。主体还会拦下可识别的敏感动作或不明确的委托。确认时复核插件声明与配置。业务条件有变时，插件必须拒绝旧参数并说明变化。旧版主体会忽略该字段，需要此保护的插件须随主体升级。
- 每个调用步骤有独立且可重放的 ID。把变更、步骤 ID 和回执一同保存，同一 ID 重放时返回原回执。主体在当轮结束后发送已完成的写入回执。写入仅由主模型发起。

在有此接口的 0.1.0 开发版中，原来通过 `text` 传自然语言或 JSON 字符串的工具应迁为 `inputSchema` 和 `args`，主体和插件需一起部署。供关闭对话时使用的固定指令可设 `conversationFallback: true`，由收件器在对话关闭时直接匹配。已有独立固定指令可继续使用 `registerWechatCommand`。旧版指令的 `description` 由新工具的描述和参数 schema 取代。

保留固定指令的兼容插件可以用 `followUp` 注册无 `g`、`y` 标记的补充参数正则。原指令处理函数在收到 `canClarify: true` 时可返回 `{ clarification }`。开启会话记忆且接收器已发出问题后，匹配的下一条本人消息会带 `previousText` 交还给该指令处理函数。新工具通过 Agent 的近期会话和结构化参数处理追问。

支持旧收件器时可用可选调用 `registerWechatAgentTool?.(...)`。插件停用时撤销所有工具注册。

启用上面的合成示例后，在本人私聊发送“查看合成示例状态”，会收到“合成示例已启用。”。

### 网页 Agent 对话工具

含网页 Agent 的 0.1.0 开发版复用 `registerWechatAgentTool`。微信收件器在启动插件时登记工具。网页进程使用同一份插件配置和工作台数据目录，调用已经运行的实例，不重复启动通知或监控。仅在收件器中注册结构化工具的插件可用，固定微信指令不进入网页。未配置插件、收件器离线或两端配置不一致时，相关工具不可用。网页对话的提问和回执不会被桥接服务发到微信，插件原有通知仍按自身业务规则处理。

1. 网页端按插件单独授权，默认关闭。插件 ID 不超过 100 个字符，不能含斜杠和控制字符。工具完整 ID 使用 `插件 ID/工具名`。插件配置、模块路径或已注册的工具声明变更后，需复核新权限。可选字段 `title` 用于展示，最多取 40 字，省略时取描述首句。旧版主体会忽略这个字段。
2. 激活的工具名称、用途和参数定义可用于模型选择。只有 `effect: "read"` 可直接查询。改变业务数据、创建提醒等工具必须声明 `effect: "write"`。网页会先展示工具及参数，用户确认后再次核对授权、工具版本与参数。停用插件、撤回授权或取消待确认操作时，不再执行该操作。取消已开始的请求会传递中止信号，已提交的变更不会自动撤销。
3. 注册时使用上节的 `inputSchema`，参数序列化后最多 2,000 字。处理函数仍接收 `{ id, args, signal }`。网页可以接收只读查询的文字，或 `{ ok, text, data? }`。写入必须返回带 `ok` 和非空 `text` 的明确回执。文字保留前 2,800 字符，结构化对象 `data` 最多 4,000 个 JSON 字符。纯附件结果会提示用户回到原插件查看。工具描述、声明、参数和结果可能进入模型或对话存档，请勿在其中包含凭据、本机路径或临时播放地址。
4. 工作台在受保护的 `wechat/agent-plugins.sqlite` 交换请求和回执。插件收到的 `id` 是与微信消息分开的稳定标识。网页等待一次调用最多 90 秒。超时或中断后没有可靠回执时，先核对实际结果。完成后清除中转参数，收件器运行时每分钟清理超过 10 分钟的回执。到期读请求会删除，写请求仅留下防止重放的摘要。该清理不影响对话记录和插件自己的业务存档。

例如，合成示例插件在启动时注册以下工具。网页中授权 `example-notice` 后，可以提问“查看合成示例状态”。本地合成测试 `node --test test/agent-plugins.test.mjs` 会通过独立进程验证该入口，不需要真实微信登录。

```js
registerWechatAgentTool?.({
  name: "example",
  title: "合成示例状态与图片",
  description: "查看合成示例的状态，或发送合成示例图。",
  inputSchema: {
    type: "object",
    properties: { view: { type: "string", enum: ["status", "image"] } },
    required: ["view"],
    additionalProperties: false
  },
  handle: request => request.args.view === "image" ? exampleImage(request) : "合成示例已启用。"
});
```

### 首页小组件

0.1.0 开发版支持在 `createWebWorkspace(api)` 的返回值里增加可选的 `widgets` 数组。旧插件继续显示页面，旧主体忽略新增字段。重启网页进程后，新组件进入组件库，已有布局和固定导航保持原样。仅本机或已登录的本人能读取布局和组件内容。示例插件 [local-notice-plugin.mjs](../examples/local-notice-plugin.mjs) 提供「示例通知」，可运行 `node --test test/home-api.test.mjs` 验证。

```js
export function createWebWorkspace() {
  return {
    title: "合成日历",
    pages: [{ id: "history", title: "日程", render: () => "<h1>合成日程</h1>" }],
    widgets: [{
      id: "events", title: "最近日程", page: "history", filterLabel: "标题关键词",
      minWidth: 1, defaultWidth: 2, maxWidth: 4, defaultHeight: 2,
      async load({ filter, limit, signal }) {
        signal.throwIfAborted();
        const rows = [{ title: "示例研讨会", detail: "12 月 8 日", query: { date: "2026-12-08" } }];
        return { items: rows.filter(row => row.title.includes(filter)).slice(0, limit) };
      },
    }],
  };
}
```

- 用于首页的插件实例 ID 和组件 `id` 可用英文字母、数字、下划线和连接号，各最多 100 和 64 字符。组件在实例内有唯一、稳定的 ID。布局通过 `实例ID/组件ID` 引用它，插件停用期间保留原位置。改名时保留这两个 ID。
- 声明非空的 `title`（最多 60 字符）和本插件已声明的目标页面 `page`。可选 `description`（最多 160 字符）及筛选输入提示 `filterLabel`（最多 40 字符）。宽度范围由 `minWidth` 和 `maxWidth` 指定，默认为 1 至 4 格。高度由 `minHeight` 和 `maxHeight` 指定，默认为 1 至 6 格。`defaultWidth` 和 `defaultHeight` 默认各取最接近 2 的允许值。尺寸均为整数，手机按两列显示。
- 工作台按组件副本调用只读的 `await load({ filter, limit, signal })`。筛选字串默认空，最多 160 字符。条数默认 5，范围 1 至 20。每份组件可独立筛选，可能重复或并发读取。请使用本机摘要，避免在读取时发送通知、写入业务数据或同步阻塞主进程。
- 返回 `{ items: [{ title, detail?, page?, query?, anchor? }] }`，无结果时返回空数组。每条标题必填、最多 160 字符，详情最多 600 字符，均作为纯文本。条目可指定本插件的另一个页面，默认使用组件的 `page`。`query` 是字符串键值对象，工作台用 `URLSearchParams` 编码，最多 2048 字符。可用 `anchor` 定位到页面内的元素 ID，最多 64 个英文字母、数字、下划线或连接号。工作台构建同实例内的链接，最多显示 `limit` 条。不要传入凭据、本机路径、临时链接或完整原文。
- 无效声明会被跳过。读取抛错、结果无效或异步等待超过 8 秒时仅该组件显示失败，可单独重试。超时会触发 `signal`，请让异步操作响应中止。服务端只保存布局和配置，刷新时重新读取内容。

### 网页菜单与子页面

插件可以额外导出 `createWebWorkspace(api)`，返回 `{ title, pages, widgets? }`。标题是一级菜单名称。子页面按声明的顺序排列，点击一级菜单会打开第一个子页面。可以从 `api` 取得 `config`、`dataDirectory`、`notificationStatus`、`notificationScope`、`readPublishedPage` 和 `scoreKnowledgeRelevance`。在 `render` 中读取 `api.notificationScope` 可反映最新的微信绑定。在入口解构这个值只会拿到启动时的绑定。

0.1.0 开发版仅向配置文件中明确开启 `"useWiki": true` 的插件页面提供可选的 `scoreKnowledgeRelevance`，参数、权限和降级方式与上文后台服务相同。可用它让页面试跑与后台出刊使用相同排序。表单提交不能授予这项权限。

0.1.0 开发版增加两个只读服务，均按插件实例隔离。旧版主体上用可选调用兼容，原有插件不需要修改。请在页面渲染时读取最新状态。

- `notificationStatus(id)` 同步查询本插件传给 `notify` 的事件编号，返回 `{ status, queuedAt, sentAt }`。状态为 `queued`、`paused`、`sent`、`expired` 或 `unknown`。时间使用 Unix 毫秒，无记录时为 `null`。绑定不可用、编号无效、找不到事件或查询失败时状态为 `unknown`。`sent` 表示微信已确认全部发送步骤，无法据此判断本人是否阅读。
- `await readPublishedPage(id)` 按本插件传给 `publishReadingPage` 的原页面 ID 读取首次成功归档的 HTML。文件不存在返回 `null`，无效 ID 或其他读取错误会抛错。它不签发或延长公开链接。请在原有本人工作台访问限制内显示旧刊。归档与通知分别判定，同一 ID 的页面存在也不能推断微信发送成功。

合成示例的「通知状态」页面演示如何在同一实例中分别检查原稿与通知。

每个页面声明 `{ id, title, render }`。页面 ID 只用小写英文字母、数字和连接号。调用 `render({ searchParams, workspacePath })` 返回单文件 HTML，可异步。日期等筛选参数通过 `URLSearchParams` 读取。插件可使用 GET 表单以及指向 `workspacePath` 下其他页面的链接。页面在受限框架里显示，可使用内联 CSS，站点结构、导航与访问限制由主体管理。历史数据和业务查询由插件负责。没有提供子页面的已安装插件仍出现在菜单中。

有表单的页面可声明 `submit({ form })`。主体在通过本机或局域网工作台打开页面时，为 `render` 提供 `formAction: { path, token }`。使用 `method="post"`、`action=path` 及名为 `_workbench_form` 的隐藏字段提交该 token。校验通过后，`submit` 收到移除 token 的 `URLSearchParams`，并返回用于重定向到同一页面的 `URLSearchParams`。普通表单以 URL 编码后的字节数计算大小，上限为 128 KiB，超限返回 413。主体验证来源和页面凭据，插件验证输入并执行保存。

需要接收文件的页面可在支持文件表单的 0.1.0 开发版中声明 `multipartForm: true`。使用 `enctype="multipart/form-data"` 提交时，`submit` 收到移除 token 的 `FormData`，可从中读取 `File`。请求体上限为 8 MiB 加 64,000 字节表单开销，超限返回 413。插件应校验文件个数、类型、大小与内容。该页面仍可接收普通表单，普通提交继续使用 `URLSearchParams`。在插件配置中把单独的文件表单示例添加为一个条目，即可运行网页测试。 [local-file-form-plugin.mjs](../examples/local-file-form-plugin.mjs)

外网插件页默认只读，`formAction` 为空。有 `submit` 的页面可单独声明 `remoteForm: true`，允许已登录的本人通过工作台菜单提交该页表单。主体将凭据绑定到当前登录会话和页面，每次提交都校验会话。此时页面使用允许同源表单的无脚本框架，表单只能提交到该页的 `formAction.path`。只读框架链接和微信分享的阅读页沿用原有权限。

0.1.0 开发版在本机网页和已登录的本人表单中为 `render` 和 `submit` 提供可选的 `await listGoals()`。按工作台顺序取得本人目标的 `{ id, title, active }` 数组，含暂停的目标。该服务只读，查询失败会抛错。外网只读框架和旧主体不提供此服务。先检查函数是否存在，缺失或失败时停用依赖目标的操作。插件保存关联前应在提交时重新核对目标编号和可用状态。[主题晨报](../plugins/topic-brief/workspace.mjs) 使用该服务按目标收藏原文，关联记录保留在插件内。

例如，一个插件可以只为设置页声明远程编辑。渲染函数收到 `formAction` 时显示表单，其他情况下显示已保存的设置。

```js
const pages = [
  { id: "summary", title: "摘要", render: renderSummary },
  { id: "settings", title: "设置", remoteForm: true, render: renderSettings, submit: saveSettings },
];
```

插件页面在桌面和手机使用同一个地址。页面声明视口，筛选和菜单支持触摸操作，宽表格使用自己的横向滚动区。开发和发布时按[桌面与手机验收](agents/engineering.md#桌面与手机验收)检查受影响的流程。

页面可声明 `liveRegions: true`，让新版主体在页面可见时用 GET 重新请求该页面并局部更新。渲染结果应有一个带 `data-workbench-refresh-after` 的元素，值为距离下次请求的毫秒数，填 0 可停止。如果此元素是链接，可用同源、同路径的 `href` 固定筛选条件。主体依据响应重新安排下次请求，最短间隔一秒。用唯一且稳定的 `data-workbench-live="区域名"` 标记要更新的非交互区域。当响应的同名区域带有 `data-workbench-live-unavailable` 时，主体保留当前内容。可用 `data-workbench-live-status` 标记显示请求错误的区域。该能力适用于本机、局域网及启用了 `remoteForm` 的本人登录页面，框架允许主体访问文档，插件脚本仍禁用。公开分享页沿用原来的权限。

网页加载可选的页面接口。微信接收器继续调用原有的 `start` 接口。可运行的合成示例见 [local-notice-plugin.mjs](../examples/local-notice-plugin.mjs)。
