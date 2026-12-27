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
- 仅在 `stage === 'prepared' && status === 'ready' && resumable === 1` 且未被便携运行时冻结时允许 `db:import-run-configure-options` 调整参考书勾选模块；严格校验完整布尔模式、拒绝矛盾选项及从已隔离运行剥离 `referenceIsolated`，完全一致的重复配置作为幂等空操作；开始执行后冻结不可变。
- 参考书已完成来源去重按「已完成模块覆盖集 + 隔离模式」联合判定：完成「只学文风」不再阻塞后续「拆解参考书」执行未覆盖模块，反之亦然；内容变更冲突与稳定章号映射保持不变。
- `beginParsing` 命中尚未开始推理/建库的既有 `parsing` 运行（及 `finalizeParsing` 命中未启动 `prepared` 运行）时，若模块勾选已变化且运行未冻结，同步对账持久化模块账本；`db:import-run-restart` 支持接收新模块选项并携带隔离运行已提交的 `reference-isolated` 收据，防止重启后回落旧 `fill-empty` 模式或丢失已有隔离档案。

### 2. 参考书拆解废除 `fill-empty` 自动写入，改为隔离档案

- 所有新建的「拆解参考书供借鉴或查阅」运行冻结 `referenceIsolated = true`。
- 在 `ImportRunRepository.commitEffectReceipt` 中，当 `purpose === 'reference'` 且 `referenceIsolated === true` 时：
  - `project-global-facts`、`project-writing-style`、`chapter-blueprint-range` 一律不写入 `project_core`、`characters`、`character_identity_proposals` 或 `blueprints`，改为在 `import_run_receipts` 封存 `mode: 'reference-isolated'` 收据。
  - 清空本书蓝图（`prepareImportsForBlueprintClearWithinTransaction` 与 `shouldRetireImportGlobalOnBlueprintClear`）一律跳过隔离参考书运行，不删除其 `prepared` 蓝图收据也不退役其全局推理槽位；蓝图阶段检查点与进度按运行内章节集而非本书 `blueprints` 表核算。
  - 隔离参考书运行的提示词同样与本书隔离：宏观拆解直接使用参考书自身分位采样 5 章（经单槽 `infer_novel_config` 模板，不检索混合项目知识库），逐章蓝图拆解仅注入本运行已提交的隔离宏观设定或中性空上下文，不带入本书 `project_core`。
- 「只学文风与写法」运行（`styleOnly = true`）同样以 `mode: 'reference-isolated'` 收据保存在 `import_run_receipts`，**绝不在作者确认前自动写入 `project_core.writingStyle`**（即使当前文风为空也不写入）；文风结果先经过零额外模型调用的本地确定性专名检测（`src/shared/style-leak-check.ts`，比对来源书名、章节名、参考角色名与样章高频专名），再在统一预览编辑区（`StyleDraftReview`）供作者修改并按替换或追加确认应用；原收据持续保留供后续再次修改或应用。
- 新增常驻「参考书档案」读取与删除通道：`db:import-run-list-reference-archives`、`db:import-run-get-reference-archive`、`db:import-run-delete-reference-archive`（直接复用 `import_runs` 与 `import_run_receipts`，零表迁移、无双份内容存储），并在知识库 `StageKnowledge` 的「拆书参考」书架常驻展示所有已隔离拆解与只学文风档案，不受内存 `workflow-store` 重启或 50 条历史截断影响；写稿与规划检索依然硬排除全部参考书语料。
- 主进程 `captureImportGenerationContext` 对所有参考书宏观拆解运行固定冻结独立字段 `quantileChapters`（5 个分位章）与首尾章，不依赖 `skipKnowledge`；编排器流式扫页仅保留轻量元数据并按需回取至多 7 章正文；0 命中或跳过知识库时直接渲染单槽 `infer_novel_config` 模板，不再二次采样或四槽重复注入。
- 参考书知识库写入继续强制标记 `corpusKind: 'reference'`，`kb:search-writing-context` 与 `GenerationKnowledgeSnapshotV2`（`knowledgeLaneOf`）在写稿与规划阶段硬过滤全部参考书分块。
- 新增只读通道 `db:import-run-list-effect-receipts`，并在 `db:project-core-update` 通道支持可选 `expected` 参数做同事务 JS 归一化原子 CAS 更新：在已完成的 `novel_import` 运行卡片中展示「参考书拆解档案（已隔离，未写入本书设定）」，点击「复制到本书设定」先校验未保存改动再按预览基准值做原子 CAS 更新，若期间已被作者修改则拒绝覆盖并自动刷新预览；参考角色与逐章细纲样本以只读折叠区查阅。

### 3. 五章分位采样、专有名词剥离与设定页独立文风提取

- 新增共享纯函数 `selectStyleSampleChapters` / `selectStyleSampleChaptersWithEndpoints` / `selectStyleSampleChaptersReport` / `estimateStyleAnalysisTokens`（`src/shared/style-sample-selection.ts`）：过滤 `< 1000` 计字单位的短章与序章/楔子/感言/后记/番外及独立请假/通知类前后置非正文标题（避免误伤《通知书》等普通章节标题），按 `[0.10, 0.25, 0.45, 0.65, 0.85]` 五分位选取最多 5 章（不足 1 章符合时回退全部非空章）；解析完成后在导入弹窗与设定页样章提取中动态报告实际有效样章数、跳过的短章数、短样章回退提示，并按真实样章长度与提示词模板长度动态估算文风提取 Tokens（废除固定 `4,000` 硬编码）。
- `AnalyzeWritingStyleCommand`、主进程 `captureImportGenerationContext` 与编排器统一改用该分位采样，并在中英文 `analyze_writing_style` 模板强化禁止照抄来源书角色名、地点名、势力/功法技能名与剧情事件。
- 在设定页 `StageSetup` 的「文风」行提供独立入口「从样章提取…」（模型可用性对齐任意生成模型），支持直接粘贴或通过主进程安全通道 `dialog:select-style-sample-file` 读取 `.txt` / `.md` / `.docx`（经 `yauzl` 严格文件名/尺寸校验、拒绝加密条目并在 `finally` 释放句柄，配合线性 $O(N)$ 本地名 XML 扫描器解析 `word/document.xml`），跨 IPC 保留完整 5 段分位样章数组 `sampleTexts` 供模型完整读取；预览生成结束或关闭弹窗时均立即取消并释放主进程生成运行与模型租约，先以红删绿增 `FieldDiff` 预览，仅在作者点击「应用到文风」时写入。

### 4. 三意图导入弹窗与失败运行卡断点续跑

- `ImportNovelDialog` 重构为三张纸墨意图卡：「只学文风与写法（推荐）」「拆解参考书供借鉴或查阅」「导入我自己的原稿继续写」，配合模块化复选框与逐项 AI 调用估算；切换意图或关闭弹窗时作废在途选文件响应，启动前无条件比对并同步已准备运行的模块选项。
- `WorkflowRun` 持久化 `importRunId`；当同会话的 `novel_import` 运行卡片处于 `failed` 或 `cancelled` 时，`useResumeImportRun` 通过 `db:import-run-list-resumable` 与后端可续跑及冻结门禁完全对齐，在每次异步等待后复查会话与活跃导入状态；非解析态与全源已解析运行直接续跑，未完成选源的 `parsing` 运行引导打开导入弹窗重新选源。

## 后果

- 零数据库迁移，旧在途导入运行与便携项目导入导出无需升级格式即可继续兼容。
- 隔离参考书拆解结果完整保留在 `import_run_receipts`，便于作者随时回看与按需复制，同时彻底杜绝参考书污染本书设定、角色与蓝图。
- 作者在设定页即可独立提取样章文风，不必走完整导入流程。
