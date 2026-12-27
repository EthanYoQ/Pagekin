# 解耦导入三意图、参考书隔离归档与分位文风采样

2026-12-27（#1494，Refs #279）。

## 背景

原有「小说拆解与仿写」把参考书导入固定绑定为知识库建库、全局设定与角色反推、文风提取、全书逐章蓝图反推四步捆绑执行，并通过 `fill-empty` 自动补进 `project_core`、`character_identity_proposals` 与 `blueprints`：

1. 许多作者只想从样章提取文风，却被迫消耗几十上百次模型调用，还把参考书的世界观、人物和蓝图写进了正在创作的空字段。
2. 文风分析固定取前 3 章加后 2 章，容易采到序章、上架感言或后记，且提示词对专有名词剥离的硬约束仍可加强。
3. 导入任务中途失败或取消后，运行卡片上没有直接续跑入口，需要重新打开导入弹窗找回断点（#279 A16）。

## 决定

### 1. 零 SQLite 迁移的模块化阶段账本

- 保持 `LATEST_SCHEMA_VERSION = 15` 与 `import_runs.purpose IN ('reference', 'author-manuscript')` 不变。
- 在 `import_effect_ledger`（`stage = 'prepared'`）的 `RUN_OPTION_LEDGERS` 中新增 6 个布尔选项：`styleOnly`、`referenceIsolated`、`skipKnowledge`、`skipStyle`、`skipGlobal`、`skipBlueprints`。
- 升级前既有在途运行不含这 6 行，默认全为 `false`，阶段计划与写入行为保持 100% 向后兼容。
- `importStagesFor` 按意图与勾选模块动态拼装阶段：`reference + styleOnly` 仅执行 `['style', 'refresh', 'completed']`；`reference` 模块化拆解按勾选子集生成并在准备边界强制至少勾选 1 个模块；`author-manuscript` 始终执行定稿提交/发布/后处理，勾选的反推子模块按需追加。
- 仅在 `stage === 'prepared' && status === 'ready'` 时允许 `db:import-run-configure-options` 调整参考书勾选模块，开始执行后冻结不可变。

### 2. 参考书拆解废除 `fill-empty` 自动写入，改为隔离档案

- 所有新建的「拆解参考书供借鉴或查阅」运行冻结 `referenceIsolated = true`。
- 在 `ImportRunRepository.commitEffectReceipt` 中，当 `purpose === 'reference'` 且 `referenceIsolated === true` 时：
  - `project-global-facts`、`project-writing-style`、`chapter-blueprint-range` 一律不写入 `project_core`、`characters`、`character_identity_proposals` 或 `blueprints`，改为在 `import_run_receipts` 封存 `mode: 'reference-isolated'` 收据。
  - 清空本书蓝图（`prepareImportsForBlueprintClearWithinTransaction`）不再回退隔离参考书运行；蓝图阶段检查点与进度按运行内章节集而非本书 `blueprints` 表核算。
- 「只学文风与写法」运行（`styleOnly = true`）保持只触碰 `writingStyle` 单字段的 `fill-empty` 语义（为空写入，已有作者内容则记入 1 条建议），不触碰其余字段与任何表。
- 参考书宏观拆解在跳过知识库阶段或检索 0 命中时，自动降级为注入分位采样 5 章片段，不再强依赖向量建库。
- 参考书知识库写入继续强制标记 `corpusKind: 'reference'`，`kb:search-writing-context` 与 `GenerationKnowledgeSnapshotV2`（`knowledgeLaneOf`）在写稿与规划阶段硬过滤全部参考书分块。
- 新增只读通道 `db:import-run-list-effect-receipts`，在已完成的 `novel_import` 运行卡片中展示「参考书拆解档案（已隔离，未写入本书设定）」：各设定项支持显式点击「复制到本书设定」按需写入 `project_core`，参考角色与逐章细纲样本以只读折叠区查阅。

### 3. 五章分位采样、专有名词剥离与设定页独立文风提取

- 新增共享纯函数 `selectStyleSampleChapters`（`src/shared/style-sample-selection.ts`）：过滤 `< 1000` 计字单位的短章与序章/楔子/感言/后记/番外等前后置非正文标题，按 `[0.10, 0.25, 0.45, 0.65, 0.85]` 五分位选取最多 5 章（不足 1 章符合时回退全部非空章）。
- `AnalyzeWritingStyleCommand`、主进程 `captureImportGenerationContext` 与编排器统一改用该分位采样，并在中英文 `analyze_writing_style` 模板强化禁止照抄来源书角色名、地点名、势力/功法技能名与剧情事件。
- 在设定页 `StageSetup` 的「文风」行提供独立入口「从样章提取…」，支持直接粘贴或通过主进程安全通道 `dialog:select-style-sample-file` 读取 `.txt` / `.md` / `.docx`（经 `yauzl` 有界解析 `word/document.xml`，路径与文件授权不离开主进程），先以红删绿增 `FieldDiff` 预览，仅在作者点击「应用到文风」时写入。

### 4. 三意图导入弹窗与失败运行卡断点续跑

- `ImportNovelDialog` 重构为三张纸墨意图卡：「只学文风与写法（推荐）」「拆解参考书供借鉴或查阅」「导入我自己的原稿继续写」，配合模块化复选框与逐项 AI 调用估算。
- `WorkflowRun` 持久化 `importRunId`；当同会话的 `novel_import` 运行卡片处于 `failed` 或 `cancelled` 且后端快照仍 `resumable`、当前无活跃导入时，通过 `useResumeImportRun` 直接展示「从断点继续」按钮，一键从持久检查点续跑。

## 后果

- 零数据库迁移，旧在途导入运行与便携项目导入导出无需升级格式即可继续兼容。
- 隔离参考书拆解结果完整保留在 `import_run_receipts`，便于作者随时回看与按需复制，同时彻底杜绝参考书污染本书设定、角色与蓝图。
- 作者在设定页即可独立提取样章文风，不必走完整导入流程。
