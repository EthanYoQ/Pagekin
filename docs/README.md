# 项目文档导航

本目录保存用户说明、领域规则、架构决定和开发证据。桌面版的当前版本和安装包见[最新发行页](https://github.com/EthanYoQ/Pagekin/releases/latest)。插件独立发布，使用自己的版本号。

## 现行入口（v1.6.2）

### 用户文档与示例

- [中文使用说明](../README.md)是默认中文入口，介绍安装、写作、模型配置、旧项目导入和备份；[English user guide](../README_en.md) 与[日本語 README](../README_ja.md) 覆盖相同的桌面端能力范围。[README_zh.md](../README_zh.md) 为历史链接兼容跳转存根。

- [使用指南](guide/)分四篇中英文配对维护：功能（[中文](guide/features.zh.md)、[English](guide/features.en.md)）、安装（[中文](guide/install.zh.md)、[English](guide/install.en.md)）、模型（[中文](guide/models.zh.md)、[English](guide/models.en.md)）、数据与常见问题（[中文](guide/faq.zh.md)、[English](guide/faq.en.md)）。

- [长篇小说作者练习室](examples/fiction-workbench/README.md)与[原稿分章导入示例](examples/grayglass-import/README.md)提供本地示例素材；[长篇写作实战指南](long-form-fiction-workflow.zh.md)介绍人物、伏笔与跨章矛盾排查方法。

- [DeepSeek Harness 插件说明](../plugins/dsh-ai-novel-writer/)介绍独立冻结维护插件的安装和使用，不定义桌面版行为。

### 产品领域、设计与架构权威

- [产品领域词汇](product-domain.md)定义项目事实、草稿、定稿、恢复候选和更新行为。

- [设计规则](../DESIGN.md)说明书童的界面该长什么样、为什么。改界面、样式、文案或动效之前先读它，改动要遵守它。

- [品牌包](brand/README.md)列出书童的名称、Logo、图标文件、完整令牌表和设计稿索引。[设计资料目录](design/)保存重做阶段的视觉基准与存活细则；其中 `docs/design/2026-10-11-frontend-redesign/ia.md` 记录的旧版 1280px 口径仅作历史布局参考，现行最小窗口宽度以当前实现与有效设计合同为准。

- [架构决定记录](adr/)保存难以逆转的设计决定。新决定必须说明取代范围。

- [质量与门禁协议](quality/)记录产品行为契约与结构化门禁映射。

- [实现说明](agents/implementation-notes.md)按子系统记录代码为什么这么写、改了会出什么事，并收录内部脚本的用法。代码里不写说明性注释，原因写在这里或 ADR。

- Agent 协作规则（[agents/](agents/)）：[领域文档约定](agents/domain.md)、[Issue 追踪约定](agents/issue-tracker.md)与[分流标签表](agents/triage-labels.md)。

## 历史规格与仍在生效的冻结合同

下列资料按权威层级区分使用，开发和审查时先核对现行权威，再按适用范围查阅冻结条款，不把历史进度当成当前状态：

- **现行权威**：[现行规格索引](research/novel-quality-modernization/current-spec-index.md)（连接 34 项原规格及其替代条款）、[总实施计划](research/novel-quality-modernization/frontend-transition-plan.md)与[现行变更规格](research/novel-quality-modernization/frontend-transition-specs.md)、[交付变更范围](research/novel-quality-modernization/delivery-contract-delta-2026-09-21.md)、[开发执行规则](agents/delivery.md)、[`DESIGN.md`](../DESIGN.md)、有效 [ADR](adr/) 与[质量协议](research/novel-quality-modernization/quality-protocol.md)。

- **冻结但部分生效**：[冻结 Program v3 合同](plans/novel-quality-program-v3-2026-09-13/00-START-HERE.md)（未被替代的要求仍适用，旧任务状态不代表当前调度）、[线程 10 交付计划](research/novel-quality-modernization/thread10-delivery-plan.md)（记录材料补齐、写前细纲和模型实验要求）、[S07 通用模型兼容要求](plans/novel-quality-modernization/specs/S07.md#generic-model-compatibility)、[正文篇幅要求 S06B](plans/novel-quality-modernization/specs/S06B.md#prose-length-overrun) 以及旧设计系统存活细则。

- **历史追溯与证据档案**：[实施计划目录](plans/)、[调研与实施证据目录](research/)（含[实施证据索引](research/novel-quality-modernization/evidence-index.md)）、[任务交接目录](handoffs/)与历史版本说明（如 [1.2.0 预览版更新说明](../.release/notes/v1.2.0-Preview.md)）。其中 [2026-09-05 审查交接](handoffs/2026-09-05-astra-code-review.md)固定于 `7ea4d96`，仅供历史快照查询；目录中保留的暂停交接包含未关闭故障记录，原件保留，不得标为已解决。

历史测试通过不代表新提交或新安装包已通过。规格生效也不等于实现完成。实际进度应读取当前任务的唯一检查点。

## 核对被替代的要求

- [ADR 0006](adr/0006-unified-cross-platform-github-release.md)记录最初的 Windows 和 macOS ARM64 发布方案。

- [ADR 0016](adr/0016-three-target-release-and-platform-update-actions.md)取代上述平台方案，规定三个发布目标及各平台更新动作。

- [ADR 0019](adr/0019-remove-real-call-hard-cap.md)取消全局 80 次模型调用硬限制。80 次保留为计划分配额，逐请求记账和产品安全限额继续适用。

- [ADR 0020](adr/0020-legacy-project-copy-import.md)规定旧项目以完整副本导入。旧目录保留，转换不调用 AI，导入后的两份项目独立保存。

- [现行 F05](research/novel-quality-modernization/frontend-transition-specs.md#f05--最终-v3-功能及桌面体验资格)负责 V3 操作、旧项目资料保全和桌面体验验证。

- [正文篇幅要求](plans/novel-quality-modernization/specs/S06B.md#prose-length-overrun)保留一次超长压缩。完整正文仍超长时提示并继续，偏短处理不变。

- [历史字数规则与实验](research/novel-quality-modernization/quality-protocol.md#现行字数标准)保留原标准和原结果，不能按后来的标准改判。

- [AI 自主审稿与成稿验证](research/novel-quality-modernization/quality-protocol.md#ai-review-final-manuscript)区分 AI 自行发现的问题和作者补充的问题。机器一致性不证明审稿语义正确。

线程 10 计划调整了实验和采样要求。旧 CLI、历史 PASS 和冻结文件都不能单独证明现行资格已满足。

## 保持文档与源码对应

文档只代表所在工作树及其提交。引用未提交的授权规格时，记录来源、内容 hash 和未提交状态。不要把其他工作树的资料称为当前提交已包含的内容。

[2026-09-05 审查交接](handoffs/2026-09-05-astra-code-review.md)固定于 `7ea4d96`，仅供历史查询。当前行为应核对当前分支的代码和测试。

本机 `AGENTS.md` 和 `CONTEXT.md` 是可选的 Agent 上下文。两者不属于公共文档，不能覆盖产品领域词汇或已接受的架构决定。

包含本机路径或未公开证据的交接默认只供本地使用。公开前先脱敏并核对链接，不将私有交接设为公共导航的必需入口。

## 放置新文档

- 用户可见行为同步到中文、英文和日文 README。三种语言保持相同能力范围。详细使用指南按现有中英文配对规则维护。

- 正式发布资产合同由[发布配置](../.release/release-profile.json)维护。README 不复制资产校验值清单。

- 稳定术语写入[产品领域词汇](product-domain.md)。本机 `CONTEXT.md` 只补充当前工作树说明。

- 难以逆转的设计决定写入连续编号的 ADR。待办、实现进度和测试记录不写入 ADR。

- 调研保留来源、日期和适用范围。实现完成不会自动把调研变成产品合同。

- 临时计划和交接使用日期化文件。记录分支、基准 SHA、未提交修改和未验证事项。

不要复制 API Key、模型凭据、私人小说内容、本机用户目录或可重建的构建输出。

## 核对工作树

接手任务时，先查看工作树清单。进入目标工作树后，再记录该工作树的分支、提交和未提交修改。

```sh
git worktree list --porcelain
git branch --show-current
git rev-parse HEAD
git status --short
```

移动、合并或删除工作树属于单独操作。文档维护不包含这些操作的授权。
