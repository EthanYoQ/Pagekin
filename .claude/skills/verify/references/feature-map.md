# 当前全功能实机验证地图（含 1.5.6 后全部新增与改版页面）

查书童当前构建（`origin/master`）10 大面向作者的产品功能区分别该跑哪些实机驱动场景时，先看本表。所有命令在工作树根目录用 `fnm exec --using=22.23.1 -- node scripts/redesign/drive.mjs --scenario <场景> [--theme light|dark] --out <目录>` 运行；界面类验收须浅色（`light`）与深色（`dark`）成对出图并用 Read 逐张核对。

## 10 大产品功能区与权威场景表

| 功能区 | 覆盖界面与核心交互 | 推荐实机场景 | 参考说明 |
|---|---|---|---|
| 1. 书房、最近作品概览与三模式作品封面 | 书房书架、最近作品概览阶段进度条、三模式封面（装帧简封 Route B / 本地图片封面 / 意象插画矢量封面 Route A）及「设置封面…」对话框 | `stage-library-preview`、`b19-cover-all` | `rd-stage-scenarios.md`、`issue-scenarios/b19-cover.md` |
| 2. 三路解耦小说拆解导入与运行卡片断点续跑 | 「小说拆解与仿写」三张意图卡（只学文风 / 拆解参考书 / 导入作者原稿）、模块化复选框与工作量预估、失败导入卡「从断点继续」、拆书隔离档案「复制到本书设定」 | `import-3way-dialog`、`runcard-import-resume-and-isolated`、`import-progress` | `issue-scenarios/b19-import3.md`、`issue-scenarios/import-infer.md` |
| 3. 第一步：设定、从样章提取文风、单栏一句话 AI 微调与故事秘密 | 必填项门禁、AI 补全其余设定、文风行「从样章提取文风」及 `FieldDiff` 预览、单栏局部微调浮层、故事秘密与知情角色表单及居中 `DangerConfirm` 删除确认 | `stage-setup-required`、`stage-setup-fill`、`setup-style-extract`、`b19-ripple-all`、`b19-epistemic-all`、`b19-w2fix-all` | `rd-stage-scenarios.md`、`issue-scenarios/b19-import3.md`、`issue-scenarios/b19-ripple.md`、`issue-scenarios/b19-epistemic.md`、`issue-scenarios/b19-w2fix.md` |
| 4. 第二步：故事架构、分批大纲续写/作者手写续接与恢复稿 | 四节架构确认与跳转、分批情节大纲续写、作者在分批尾标后手写章节的无损续接、中途改模型后的恢复稿只读/重写保护 | `arch-done`、`arch-author-appended`、`arch-model-change` | `rd-stage-scenarios.md`、`issue-scenarios/arch.md` |
| 5. 角色名单、别名与出场带入策略、秘密知情视图、定稿人物同名聚合/拆分审批与百章状态保底 | 角色建卡保存与关系图谱、别名标签编辑与别名搜索、三段式出场带入策略、档案底部「角色知情视图」（已知真相 / 视角禁区 / 去设定页管理）、定稿新人物跨章同名聚合审批与「拆分为逐章处理」卡片、百章状态连续性保底 | `arch-cast-save`、`arch-graph`、`b19-state100-aliases-inclusion`、`b19-charprop-grouped-proposals`、`b19-post156-ui` | `rd-stage-scenarios.md`、`issue-scenarios/b19-state100.md`、`issue-scenarios/b19-charprop.md`、`issue-scenarios/b19-post156-ui.md` |
| 6. 第三步：逐章蓝图、零定稿视角越界 AI 检查、多章区间联动微调与缺蓝图定稿章补反推 | 逐章规划对比度与拆分主按钮、0 定稿章下「视角越界」AI 检查（`v1.5.6` 卡内折叠版式）及「带入微调…」、多章区间局部联动微调与「顺延微调下一批」、定稿后状态冲突自动检查、缺蓝图已定稿章补反推 | `blueprint-page`、`b19-epistemic-all`、`b19-ripple-all`、`b19-w2fix-all`、`stchkb-state-check`、`finalized-blueprint-infer` | `rd-stage-scenarios.md`、`issue-scenarios/b19-epistemic.md`、`issue-scenarios/b19-ripple.md`、`issue-scenarios/b19-w2fix.md`、`issue-scenarios/stchkb.md`、`issue-scenarios/finalized-blueprint-infer.md` |
| 7. 第四步：正文写作、空白章「自己起笔」、审稿暂存与漂移修稿、页内查找、持久化批注与后处理单步重算 | 空白待写章「自己起笔」与空稿门禁、审稿意见与总体指导跨页暂存、审后手改正文自动保存与漂移修稿、合并视图展开未改动段、`Ctrl+F` `FindPanel` 页内查找替换、持久化章节批注（`v1.5.6` 卡片栏 + 居中清空弹窗 + 右下角失效副本 Toast）、长文档批注统一修改锚定、已定稿章后处理单步重新生成 | `i1459-author-start`、`b18-chrev`、`i1462-post-review-edit`、`b19-annodisk`、`i1480-arch-long-batch`、`postprocess-single-regen`、`b19-post156-ui` | `issue-scenarios/i1459.md`、`issue-scenarios/b18-chrev.md`、`issue-scenarios/i1462.md`、`issue-scenarios/b19-annodisk.md`、`issue-scenarios/i1480.md`、`issue-scenarios/postprocess-single-regen.md`、`issue-scenarios/b19-post156-ui.md` |
| 8. 运行侧页（进行中 / 历史 / 宽版诊断 / 恢复候选 / 拆书隔离档案复制） | 定速流式实时输出、宽版 AI 调用诊断表与无密钥安全诊断复制、未保存恢复候选、导入断点续跑与拆书隔离档案按需复制 | `run-live`、`run-diagnostics`、`runcard-import-resume-and-isolated` | `rd-stage-scenarios.md`、`issue-scenarios/b19-import3.md` |
| 9. 作品资料：剧情树、伏笔线索水位隔离、三书架知识库、版本历史与回收站 | 剧情树双轨只读快照、伏笔线索推进与水位隔离、三书架知识库（创作资料 / 定稿章节 / 拆书参考）、版本历史只读差异与回退、章节回收站（Windows） | `refs-plot`、`refs-threads`、`refs-kb`、`b19-post156-ui`、`refs-revert`、`trash-ui` | `rd-stage-scenarios.md`、`issue-scenarios/b19-post156-ui.md`、`issue-scenarios/kbshelf.md`、`issue-scenarios/trash.md` |
| 10. 设置：AI 模型连接诊断、外观与多语言、写作 Skills 与匿名统计 `FORMAT_2` | AI 模型连接诊断（401 / 402 / 403 / 404 / 405 / 429 / 502 / 200 HTML 网页 / 200 空回复 / 思考模型）、深色主题冷启动保持、检索索引后台重建、写作 Skills 库（拖拽上传中文包 / `.zip` / 双作用域 / 查看与派生编辑 / `ai-trace-review`）、软件改进计划 `FORMAT_2` 隐私详情 | `connection-advice`、`stage-settings-dark`、`kbrebuild-zh`、`writing-skill-library`、`skills-import-local`、`usage-stats-report` | `issue-scenarios/connection-advice.md`、`rd-stage-scenarios.md`、`issue-scenarios/kbrebuild.md`、`issue-scenarios/writing-skill-library.md`、`rd-review-scenarios.md`、`issue-scenarios/usage-stats.md` |

## 常用验证组合（Recipes）

- **全链路快速冒烟（冷启动 + 8 步核心基线）**：先跑 `startup-timing`，再跑 `baseline-all`（覆盖设置、新建、打开样例、写章、运行侧页、审稿、修稿合并、定稿后处理）。
- **规划与设定微调回归（1.5.6 后新增规划链路）**：依次跑 `b19-cover-all`、`import-3way-dialog`、`setup-style-extract`、`b19-epistemic-all`、`b19-ripple-all`、`b19-w2fix-all`、`finalized-blueprint-infer`。
- **角色连续性与三书架知识库回归**：依次跑 `b19-state100-aliases-inclusion`、`b19-charprop-grouped-proposals`、`b19-post156-ui`、`stchkb-state-check`、`runcard-import-resume-and-isolated`。
- **编辑器、审修、批注与后处理回归**：依次跑 `i1459-author-start`、`b18-chrev`、`i1462-post-review-edit`、`b19-annodisk`、`i1480-arch-long-batch`、`postprocess-single-regen`。

## 1.5.6 之后新增/改版界面双主题截图清单（21 个场景）

做全站视觉走查、`DESIGN.md` / `v1.5.6` 版式连续性审计或大版本发版前截图验收时，对以下 **21 个场景**分别传 `--theme light` 与 `--theme dark` 出图（含场景内 `shoot(...)` 中途截图）：

1. `b19-cover-all` — 书房三模式混合封面架 + 封面设置对话框（装帧简封 / 意象插画预览）
2. `import-3way-dialog` — 小说拆解与仿写三路意图卡与参考书模块勾选
3. `setup-style-extract` — 设定页「从样章提取文风」弹窗与红删绿增 `FieldDiff`
4. `runcard-import-resume-and-isolated` — 运行侧页失败导入「从断点继续」与隔离拆解档案复制卡
5. `import-progress` — 导入作者原稿三模块反推勾选、AI 工作量框与子步骤进度行
6. `b19-epistemic-all` — 设定页故事秘密折叠卡 + 零定稿蓝图「视角越界」AI 检查卡内折叠 + 带入微调
7. `b19-ripple-all` — 设定单栏微调浮层 + 角色单栏补全浮层 + 蓝图多章区间联动微调预览弹窗
8. `b19-w2fix-all` — 故事秘密删除居中 `DangerConfirm` 弹窗 + 蓝图微调「顺延微调下一批」底栏
9. `b19-state100-aliases-inclusion` — 角色档案别名标签组、三段式出场带入策略与名册别名检索
10. `b19-charprop-grouped-proposals` — 定稿人物同名跨章聚合决策面板与合并后多章时间线展开
11. `b19-post156-ui` — 角色档案「秘密知情视图」+ 定稿人物逐章拆分卡 + 知识库「拆书参考」书架 + 正文 `FindPanel`
12. `finalized-blueprint-infer` — 蓝图页缺蓝图定稿章提示条与反推补齐结果
13. `stchkb-state-check` — 定稿后自动蓝图状态冲突提示、写作前预检冲突弹层与外观页开关
14. `i1459-author-start` — 待写空白章「自己起笔」进入正文编辑与空稿操作门禁
15. `b18-chrev` — 审稿侧页人工意见与指导跨页保留 + 批注栏保留 + 合并视图展开未改动段
16. `i1462-post-review-edit` — 已审稿章节手改正文自动保存与审后漂移修稿流程
17. `b19-annodisk` — 持久化批注恢复、外部改稿失效副本提示 Toast（「查看副本」）与清空批注确认弹窗
18. `i1480-arch-long-batch` — 长文档多处批注统一修改滚动锚定与活动修改浮窗可见性
19. `postprocess-single-regen` — 定稿章节后处理单步「重新生成」与运行侧页状态联动
20. `writing-skill-library` — 设置页写作 Skills 库导入中文包 / `.zip`、作用域切换、查看与派生编辑
21. `connection-advice` — 设置页 AI 模型连接诊断提示（含 401 / 402 / 403 / 404 / 405 / 429 / 502 / HTML 网页 / 空回复 / 思考模型）
