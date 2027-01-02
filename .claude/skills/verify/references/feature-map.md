# 当前全功能实机验证地图（含 1.5.6 至 1.6.2 全部新增与改版页面）

查书童当前构建（`origin/master`）10 大面向作者的产品功能区分别该跑哪些实机驱动场景时，先看本表。所有命令在工作树根目录用 `fnm exec --using=22.23.1 -- node scripts/redesign/drive.mjs --scenario <名称> [--theme light|dark] --out <目录>` 运行；界面类验收须浅色（`light`）与深色（`dark`）成对出图并用 Read 逐张核对。

## 10 大产品功能区与权威场景表

| 功能区 | 覆盖界面与核心交互 | 推荐实机场景 | 参考说明 |
|---|---|---|---|
| 1. 书房、最近作品概览、三模式作品封面与作品导出 | 书房书架、最近作品概览阶段进度条、三模式封面（「纸墨」Route B /「上传图片」/「AI 插画」Route A）及「设置封面…」对话框；作品菜单「导出…」三种格式统一支持「包含故事大纲」与零覆盖保护（`#1636`）、只读目录权限拒绝细化提示（`#1610`） | `stage-library-preview`、`b19-cover-all`、`i1636-export-outline`、`i1610-export-readonly-dir`（仅 Windows） | `rd-stage-scenarios.md`、`issue-scenarios/b19-cover.md`、`issue-scenarios/i1636.md`、`issue-scenarios/i1610.md` |
| 2. 三路解耦小说拆解导入与断点续跑 | 「小说拆解与仿写」三张意图卡（只学文风 / 拆解参考书 / 导入我的原稿）、只学文风预览与专名泄露检查及 1280px 底栏预估（`#1515`、`#1568`）、书童导出 TXT/合并 MD 与标准 EPUB 无损回导（`#1593`、`#1673`、`#1681`）、模型感知分批预估/截断自动拆批/安全批边界暂停/动态剩余调用与换模型续跑（`#1622`、`#1651`）、作者原稿后处理连续 3 章失败触发熔断（`#1642`，由单测 `src/services/workflows/__tests__/import-author-character-repairs.test.ts` 覆盖）与持久待修清单 UI 及补修链路（`i1642-character-repairs` 直接植入 `circuit-broken` 记录验证） | `import-3way-dialog`、`runcard-import-resume-and-isolated`、`import-progress`、`i1568-skills-and-style-footer`、`i1593-reference-export-roundtrip`、`i1622-blueprint-length-autosplit`、`i1651-import-blueprint-loop`、`i1642-character-repairs`（直接植入 `circuit-broken` 记录验待修 UI 与补修链路；在线：`real-i1622-import-blueprints`） | `issue-scenarios/b19-import3.md`、`issue-scenarios/import-infer.md`、`issue-scenarios/i1568.md`、`issue-scenarios/i1593.md`、`issue-scenarios/i1622.md`、`issue-scenarios/i1651.md`、`issue-scenarios/i1642.md` |
| 3. 第一步：设定、从样章提取文风、单栏一句话 AI 微调与故事秘密 | 必填项门禁、AI 补全其余设定、文风行「从样章提取…」弹窗（可编辑草稿、专名泄露提示、已有文风时 `FieldDiff` 替换/追加预览与动态采样预估）、单栏局部微调浮层、常驻展开「故事秘密」区与模态编辑弹窗（角色知情起始章、「更多揭晓时间」及居中 `DangerConfirm` 删除确认）；修改核心设定保存后提醒核对已有架构/蓝图（`#1571`，当前由浏览器单测覆盖） | `stage-setup-required`、`stage-setup-fill`、`setup-style-extract`、`b19-ripple-all`、`b19-epistemic-all`、`b19-w2fix-all` | `rd-stage-scenarios.md`、`issue-scenarios/b19-import3.md`、`issue-scenarios/b19-ripple.md`、`issue-scenarios/b19-epistemic.md`、`issue-scenarios/b19-w2fix.md` |
| 4. 第二步：故事架构、分批大纲续写/作者手写续接、恢复稿与单次换模型 | 四节架构确认与跳转、「生成架构」弹窗单次临时换模型（默认规划分工模型，不改全局配置，`#1635`）、分批情节大纲续写、作者在分批尾标后手写章节的无损续接、大纲恢复稿编辑/续写与停止原因展示（`#1569`）、中途改模型后的恢复稿只读/重写保护 | `arch-done`、`arch-author-appended`、`arch-model-change`、`orui-outline-recovery`、`i1635-planning-model-override` | `rd-stage-scenarios.md`、`issue-scenarios/arch.md`、`issue-scenarios/i1635.md` |
| 5. 角色名单、别名与出场带入策略、秘密知情视图、人物聚合/批量审批、改名同步与待修提醒 | 角色建卡保存与关系图谱、别名标签编辑与别名搜索、三段式出场带入策略、「当前状态」页签「知道的秘密」（`data-known` 状态与「在设定页管理」）、定稿新人物跨章同名聚合弹窗（「处理定稿角色」，含逐章下拉覆盖）、创作资料同分片/跨分片同名角色聚合与来源标识（`#1592`）及多组顶部快捷批量审批「其余全部合并」（`#1637`）、角色改名同步蓝图引用与无框影响 `Notice`（`#1570`）、角色页顶部无框待补修 `Notice`（`#1642`）、百章状态保底 | `arch-cast-save`、`arch-graph`、`arch-cards`、`b19-state100-aliases-inclusion`、`b19-charprop-grouped-proposals`、`b19-post156-ui`、`i1592-single-chunk-same-name`、`i1592-cross-chunk-same-name`、`i1637-batch-same-name`、`i1570-character-rename-blueprint-sync`、`i1642-character-repairs`（在线：`real-i1592-material-extract`） | `rd-stage-scenarios.md`、`issue-scenarios/b19-state100.md`、`issue-scenarios/b19-charprop.md`、`issue-scenarios/b19-post156-ui.md`、`issue-scenarios/i1592.md`、`issue-scenarios/i1637.md`、`issue-scenarios/i1570.md`、`issue-scenarios/i1642.md` |
| 6. 第三步：逐章蓝图、零定稿视角越界 AI 检查、多章区间联动微调、单次换模型与缺蓝图补反推 | 逐章规划对比度与拆分主按钮、「AI 生成蓝图」弹窗单次临时换模型（`#1635`）、角色改名后蓝图出场人物/视角人物即时刷新（`#1570`）、0 定稿章下「视角越界」AI 检查（`v1.5.6` 卡内折叠版式）及「带入微调…」、多章区间局部联动微调与「顺延微调下一批」、定稿后与批量收尾状态冲突检查及直跳冲突章（`stchkb`/`stchkc`）、缺蓝图已定稿章模型感知分批补反推（`#1421`、`#1678`） | `blueprint-page`、`b19-epistemic-all`、`b19-ripple-all`、`b19-w2fix-all`、`stchkb-state-check`、`stchkc-batch-and-jump`、`finalized-blueprint-infer`、`i1635-planning-model-override`、`i1570-character-rename-blueprint-sync`（在线：`real-post156-blueprint-ripple`、`real-stchkb-check`） | `rd-stage-scenarios.md`、`issue-scenarios/b19-epistemic.md`、`issue-scenarios/b19-ripple.md`、`issue-scenarios/b19-w2fix.md`、`issue-scenarios/stchkb.md`、`issue-scenarios/stchkc.md`、`issue-scenarios/finalized-blueprint-infer.md`、`issue-scenarios/i1635.md`、`issue-scenarios/i1570.md` |
| 7. 第四步：正文写作、空白章「自己起笔」、审稿暂存与漂移修稿、页内查找、持久化批注、草稿恢复与后处理 | 空白待写章「自己起笔」与空稿禁用守卫、草稿恢复续写流程（`ru702-unchanged-continue` 验恢复后继续发请求且无报错提示，不直接检查 `modelReasoning` 标记；`#1652` 冻结思考能力标记保留由单测 `src/services/workflows/commands/__tests__/generate-draft.command.test.ts` 覆盖）、审稿意见与总体指导跨页暂存、审后手改正文自动保存与漂移修稿、合并视图展开未改动段、`Ctrl+F` `FindPanel` 页内查找替换、持久化章节批注（右侧批注栏顶部失效 `Notice` + 居中清空弹窗；批注栏不可见时退回右下角 Toast）、长文档批注统一修改钉住锚定与合并写回、已定稿章后处理单步重算与并发切章 `aria-busy` 边界（`#1667`）、角色状态部分完成/警示态诊断与标记已处理后可重抽（`#1642`） | `chapter-draft`、`chapter-review`、`chapter-merge`、`chapter-finalize`、`i1459-author-start`、`b18-chrev`、`i1462-post-review-edit`、`b19-annodisk`、`i1480-arch-long-batch`、`postprocess-single-regen`、`b19-post156-ui`、`ru702-unchanged-continue`、`i1642-character-repairs`（在线：`real-post156-story-secrets-chapter`） | `rd-stage-scenarios.md`、`issue-scenarios/i1459.md`、`issue-scenarios/b18-chrev.md`、`issue-scenarios/i1462.md`、`issue-scenarios/b19-annodisk.md`、`issue-scenarios/i1480.md`、`issue-scenarios/postprocess-single-regen.md`、`issue-scenarios/b19-post156-ui.md`、`issue-scenarios/ru702.md`、`issue-scenarios/i1642.md` |
| 8. 运行侧页与顶栏运行胶囊（进行中 / 历史 / 诊断 / 恢复 / 待确认 / 待补修 / 拆书续跑） | 定速流式实时输出、宽版 AI 调用诊断表与 `llm_calls` 细分错误码落库及无密钥安全诊断复制（`#1561`）、未保存恢复候选、批量自动定稿偏短草稿「待确认」非失败态与不再恢复/撤销（`#1611`）、顶栏 `RunCapsule`「N 章角色待补修」与运行侧页持久待补修卡（临时换模型补修 + 无框 `InlineConfirm` 标记已处理，`#1642`）、拆书运行卡安全批边界暂停/动态剩余调用/换模型续跑（`#1651`）与隔离档案应用文风/复制设定、同名角色批量快捷审批条（`#1637`） | `run-live`、`run-diagnostics`、`runcard-import-resume-and-isolated`、`i1611-short-draft-awaiting-confirm`、`i1642-character-repairs`、`i1651-import-blueprint-loop`、`i1561-llm-call-errors`、`i1637-batch-same-name` | `rd-stage-scenarios.md`、`issue-scenarios/b19-import3.md`、`issue-scenarios/i1611.md`、`issue-scenarios/i1642.md`、`issue-scenarios/i1651.md`、`issue-scenarios/i1561.md`、`issue-scenarios/i1637.md` |
| 9. 作品资料：剧情树、伏笔线索水位隔离、三书架知识库与定稿恢复闭环、版本历史与回收站 | 剧情树双轨只读快照、伏笔线索推进与水位隔离、三书架知识库（创作资料 / 定稿章节 / 拆书参考含持久参考书档案）、定稿恢复失败单章重试/一键补语义索引/清空创作资料正向保留定稿数回执（`#1653`、`#1668`）、冲突旧副本只读预览弹窗与「另存为创作资料并覆盖同步」消警（`#1653`、`#1671`）、版本历史只读差异与回退、章节回收站（跨平台 + Windows 独占锁恢复） | `refs-plot`、`refs-threads`、`refs-kb`、`kbshelf-three-shelves`、`b19-post156-ui`、`i1653-kb1-restore-closure`、`i1653-kb2-conflict-resolve`、`refs-revert`、`trash-roundtrip`、`trash-ui`（仅 Windows） | `rd-stage-scenarios.md`、`issue-scenarios/kbshelf.md`、`issue-scenarios/b19-post156-ui.md`、`issue-scenarios/i1653-kb1.md`、`issue-scenarios/i1653-kb2.md`、`issue-scenarios/trash.md` |
| 10. 设置：AI 模型连接诊断与自动思考探测、分工模型、外观与多语言、检索重建、写作 Skills 与匿名统计 `FORMAT_2` | AI 模型连接诊断（401 / 402 / 403 / 404 / 405 / 429 / 502 / 200 HTML 网页 / 200 空回复 / 思考模型；测试表单内不嵌 Star 条）、自动思考探测 v2 缓存/首次使用门禁与慢响应 504 跨重启退避（`#1536`、`#1538`、`#1539`、`#1561`）、分工模型配置与说明对齐（`#1635`）、深色主题冷启动保持与死字段 `autoSaveInterval` 清理（`#1568`）、检索索引后台重建、写作 Skills 库（拖入中文单文件/导入文件夹/双作用域/查看与派生编辑/`ai-trace-review`/内置多阶段标签 `#1568`）、软件改进计划 `FORMAT_2` 隐私详情 | `stage-settings-groups`、`connection-advice`、`i1561-llm-call-errors`、`i1561-auto-probe-restart-backoff`、`i1635-planning-model-override`、`stage-settings-dark`、`kbrebuild-zh`、`writing-skill-library`、`skills-import-local`、`i1568-skills-and-style-footer`、`usage-stats-report`（在线：`real-auto-reasoning`、`real-i1561-reasoning-write`、`real-post156-cover-and-skills`） | `rd-stage-scenarios.md`、`issue-scenarios/connection-advice.md`、`issue-scenarios/i1561.md`、`issue-scenarios/i1635.md`、`issue-scenarios/kbrebuild.md`、`issue-scenarios/writing-skill-library.md`、`rd-review-scenarios.md`、`issue-scenarios/i1568.md`、`issue-scenarios/usage-stats.md`、`issue-scenarios/real-post156.md` |

## 常用验证组合（Recipes）

- **全链路快速冒烟（冷启动 + 8 步核心基线）**：先跑 `startup-timing`，再跑 `baseline-all`（覆盖设置、新建、打开样例、写章、运行侧页、审稿、修稿合并、定稿后处理）。
- **v1.6.1–v1.6.2 重点新能力离线回归**：依次跑 `i1642-character-repairs`、`i1651-import-blueprint-loop`、`i1653-kb1-restore-closure`、`i1653-kb2-conflict-resolve`、`i1635-planning-model-override`、`i1636-export-outline`、`i1637-batch-same-name`、`i1611-short-draft-awaiting-confirm`、`i1570-character-rename-blueprint-sync`、`i1568-skills-and-style-footer`、`i1593-reference-export-roundtrip`、`i1561-llm-call-errors`、`i1561-auto-probe-restart-backoff`（Windows 下另补 `i1610-export-readonly-dir`）。
- **规划与设定微调回归（1.5.6 后新增规划链路）**：依次跑 `b19-cover-all`、`import-3way-dialog`、`setup-style-extract`、`b19-epistemic-all`、`b19-ripple-all`、`b19-w2fix-all`、`finalized-blueprint-infer`、`i1635-planning-model-override`。
- **角色连续性与三书架知识库回归**：依次跑 `b19-state100-aliases-inclusion`、`b19-charprop-grouped-proposals`、`b19-post156-ui`、`i1592-single-chunk-same-name`、`i1637-batch-same-name`、`i1570-character-rename-blueprint-sync`、`stchkb-state-check`、`stchkc-batch-and-jump`、`kbshelf-three-shelves`、`i1653-kb1-restore-closure`、`i1653-kb2-conflict-resolve`、`runcard-import-resume-and-isolated`。
- **编辑器、审修、批注与后处理回归**：依次跑 `i1459-author-start`、`b18-chrev`、`i1462-post-review-edit`、`b19-annodisk`、`i1480-arch-long-batch`、`postprocess-single-regen`、`ru702-unchanged-continue`、`i1642-character-repairs`。
- **在线真实模型重负载验收（需 `--real-model` 及对应服务商密钥）**：按变动域精选 `real-auto-reasoning`、`real-i1561-reasoning-write`、`real-i1622-import-blueprints`、`real-i1592-material-extract`、`real-post156-blueprint-ripple`、`real-post156-cover-and-skills`、`real-post156-story-secrets-chapter`。

## 1.5.6 之后新增/改版界面双主题截图清单（34 个跨平台场景 + 1 个 Windows 场景）

做全站视觉走查、`DESIGN.md` / `v1.5.6` 版式连续性审计或大版本发版前截图验收时，对以下 **34 个跨平台场景**分别传 `--theme light` 与 `--theme dark` 出图（含场景内 `shoot(...)` 中途截图；Windows 平台另加跑第 35 项）：

1. `b19-cover-all` — 书房三模式混合封面架 + 封面设置对话框（「纸墨」/「AI 插画」预览）
2. `import-3way-dialog` — 小说拆解与仿写三路意图卡与参考书模块勾选
3. `setup-style-extract` — 设定页「从样章提取…」弹窗与无既有文风时的纯文本提取结果预览
4. `runcard-import-resume-and-isolated` — 运行侧页失败导入「从断点继续」与隔离拆解档案「应用到本书文风」卡
5. `import-progress` — 「导入我的原稿」三模块补全勾选、工作量说明与子步骤进度行
6. `b19-epistemic-all` — 设定页故事秘密弹窗保存 + 零定稿蓝图「视角越界」AI 检查卡内折叠 + 带入微调
7. `b19-ripple-all` — 设定单栏微调浮层 + 角色单栏补全浮层 + 蓝图多章区间联动微调预览弹窗
8. `b19-w2fix-all` — 故事秘密删除居中 `DangerConfirm` 弹窗 + 蓝图微调「顺延微调下一批」底栏
9. `b19-state100-aliases-inclusion` — 角色档案别名标签组、三段式出场带入策略与名册别名检索
10. `b19-charprop-grouped-proposals` — 定稿人物同名跨章聚合决策面板与合并后多章时间线展开
11. `b19-post156-ui` — 角色「当前状态」页签「知道的秘密」+ 定稿人物逐章覆盖弹窗 + 知识库「拆书参考」书架 + 正文 `FindPanel`
12. `finalized-blueprint-infer` — 蓝图页「为缺蓝图的定稿章反推蓝图…」模型感知分批确认弹窗与补齐结果
13. `stchkb-state-check` — 定稿后自动蓝图状态冲突提示、写作前预检冲突弹层与外观页开关
14. `i1459-author-start` — 待写空白章「自己起笔」进入正文编辑与空稿禁用守卫
15. `b18-chrev` — 审稿侧页人工意见与指导跨页保留 + 批注栏保留 + 合并视图展开未改动段
16. `i1462-post-review-edit` — 已审稿章节手改正文自动保存与审后漂移修稿流程
17. `b19-annodisk` — 持久化批注恢复、批注栏顶部外部改稿失效 `Notice`（「查看副本」）与清空批注确认弹窗
18. `i1480-arch-long-batch` — 长文档多处批注统一修改滚动钉住锚定与合并写回预览
19. `postprocess-single-regen` — 定稿章节后处理单步「重新生成」叠加态、失败折叠原因与运行侧页联动
20. `writing-skill-library` — 设置页写作 Skills 库导入中文单文件 Skill、作用域切换、查看与派生编辑
21. `connection-advice` — 设置页 AI 模型连接诊断提示（含 401 / 402 / 403 / 404 / 405 / 429 / 502 / HTML 网页 / 空回复 / 思考模型）
22. `i1568-skills-and-style-footer` — 1280px 写作 Skills 多阶段适用标签弹窗与「只学文风」底栏 Token 预估排版
23. `i1570-character-rename-blueprint-sync` — 角色改名保存后 1440/1280 无框影响 `Notice` 与蓝图出场/视角人物即时刷新
24. `i1592-single-chunk-same-name` — 创作资料单分片同名角色分组序号、多资料来源标识与 1280px 审批布局
25. `i1593-reference-export-roundtrip` — 书童导出 TXT/合并 MD 与标准 EPUB 回导拆解参考书与只学文风的零伪章校验
26. `i1611-short-draft-awaiting-confirm` — 批量自动定稿偏短草稿「待确认」非失败态运行胶囊/运行卡/历史分页与不再恢复/撤销
27. `i1622-blueprint-length-autosplit` — 拆书/导入多章蓝图长度截断自动拆批续跑与完整落库
28. `i1635-planning-model-override` — 1440/1280「生成架构」与「AI 生成蓝图」弹窗单次临时换模型及设置页分工模型说明
29. `i1636-export-outline` — 1440/1280 导出项目弹窗三格式「包含故事大纲」勾选与落盘零覆盖闭环
30. `i1637-batch-same-name` — 1440/1280 创作资料多组同名角色顶部快捷批量处理条与「其余全部合并」审批流
31. `i1642-character-repairs` — 顶栏「N 章角色待补修」胶囊、单章后处理警示态诊断、角色页无框 `Notice`、1440/1280 运行侧页待修卡与无框 `InlineConfirm`
32. `i1651-import-blueprint-loop` — 1440/1280 拆书弹窗每批调用预估、运行中安全批边界暂停、输出超限报错与换模型断点续跑
33. `i1653-kb1-restore-closure` — 1440/1280 知识库定稿恢复部分失败单章重试无框 `Notice`、一键补语义索引与清空创作资料保留定稿数回执
34. `i1653-kb2-conflict-resolve` — 1440/1280 冲突旧副本只读预览弹窗与「另存为创作资料并覆盖同步」消警闭环
35. `i1610-export-readonly-dir`（仅 Windows）— 导出项目对话框纯文本 TXT 与分章 Markdown 只读目录权限拒绝细化提示
