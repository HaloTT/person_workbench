## 开发规范

新增入口、提取共享逻辑、调整存档格式、接入外部服务或插件时，先读 [工程设计与编码规范](docs/agents/engineering.md)。

改动工作台、插件页面或阅读笔记的布局、样式、主题和动效前，先读[工作台界面设计](docs/agents/ui-design.md)。

1. **定范围。** 从当前需求或 GitHub Issue 提取可观察的验收结果，再定位入口和受影响的调用方。涉及新流程、跨模块边界或存档格式时，查阅 [项目计划](docs/project-plan.md) 和 [术语表](GLOSSARY.md)。
2. **改代码。** 沿现有入口复用校验与业务逻辑，按实际调用需求引入模块和依赖。改动视频笔记时，生成器负责校验和渲染，模板负责页面结构，播放器负责时间码和播放状态。改模板字段或 DOM 选择器时同步调用方。改存档字段时用旧笔记验证兼容性。
3. **同步插件接入文档。** 新增、变更或弃用插件可用的事件和服务时，在同一改动更新公开接入文档。按[插件接口规范](docs/agents/engineering.md#插件接口与接入文档)核对文档、示例与实际行为。
4. **跑验收。** 改生成器、模板或播放器时，运行 `node --check scripts/build-note.mjs` 和 `node --check src/player.js`，再用 [README 的示例命令](README.md#本地使用) 生成 HTML，核对摘要、片段标题和时间码。改播放行为时，另用有声音的测试视频在浏览器验证点选跳转、跨片段连播、末段停住和切回原片。交付时记录已验证的行为和仍待验证的场景。
5. **查差异。** 交付前用 `git diff --check` 和 `git status --short` 检查差异与新增文件。公开示例使用合成数据。私人笔记、原片、临时播放地址和凭据保存在 Git 跟踪范围外。
6. **双端验收。** 改动网页或插件页面时，按[桌面与手机验收](docs/agents/engineering.md#桌面与手机验收)走完同一业务操作。

## 本机上线

收到工作台主体上线指令时，执行[本机发布流程](docs/agents/release.md)，在仓库根目录切换运行分支上的版本并核对网页和微信收件器。

## Agent skills

### Issue tracker

主体项目使用 `HaloTT/person_workbench` 的 GitHub Issues。见 [任务跟踪配置](docs/agents/issue-tracker.md)。

### Triage labels

使用 Matt Pocock 工程技能的五个默认分流标签。见 [标签映射](docs/agents/triage-labels.md)。

### Domain docs

主体项目采用单一上下文。术语表在根目录，架构决策在 `docs/adr/`。见 [领域文档](docs/agents/domain.md)。
