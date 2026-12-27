# ADR-0068 视角信息差隔离与防剧透守卫

日期：2026-12-26，关联 `#1486`、`#279`。

## 背景

长篇小说创作中，作者常提前在伏笔线索或全局设定里写明后期反转真相。过去存在三处剧透风险。

1. `NarrativeThreadRepository.listRelevantActive` 在召回相关线索时，会把 `authorIntent` 并入人物提及匹配文本，同时允许尚未进入正文窗口且无任何定稿事件的远期线索被提前召回。
2. 写作与续写提示词里，线索的 `authorIntent` 与已定稿正文事实混写，没有隔离“作者导演视角”与“当前章人物视角”。
3. 蓝图页的 `AI 检查` 依赖已定稿章节产出的人物时间线节点，作品尚未定稿任何章节时无法检查蓝图里的视角越界与提前剧透，发现问题后也缺少直接带入局部微调的闭环。

## 决定

### 1. 叙事线索视角隔离

- `NarrativeThreadRepository.listRelevantActive` 不再检索 `authorIntent` 字段，也不再召回 `schedule.kind === 'later'` 且前置定稿事件数为 0 的远期线索。
- 在写稿上下文（`activeNarrativeThreadBlock`、`GenerateDraftCommand`）、行内续写（`prepareEditorChapterContext`）与蓝图局部微调（`runBlueprintRipplePatch`）中，将已发生的正文事实与导演暗线意图拆开，并把 `authorIntent` 放入 `<director_foreshadowing_only>` 约束块中，明确禁止未揭晓前由不知情人物说破。

### 2. `M14` 故事秘密存储与视角拆分

- 在 `project_core` 新增 `story_secrets` JSON 列（schema 版本 14 升至 15，详见 ADR-0055），由 `src/shared/story-secrets.ts` 统一定义 `StorySecret` 契约与纯函数 `partitionStorySecretsForChapter`。
- 按章节号与视角人物（兼容人物 ID、主名与别名）将秘密拆分为 `knownFacts` 与 `forbiddenSecrets`。已公开、已在更早定稿章揭晓、已到达计划揭晓章或当前视角人物在知情名单内的秘密进入 `knownFacts`，其余未公开秘密进入 `<epistemic_forbidden_knowledge>` 禁区块，注入蓝图生成、蓝图局部微调、章节起草与行内续写。
- 设定页提供默认折叠的可选区块 `StorySecretsSection`，无数据时零干扰。角色档案页仅在作品存在秘密时展示只读知情视图 `CharacterSecretsSummary`。

### 3. 零定稿可用蓝图 AI 检查与微调闭环

- 扩展 `ContinuityCheckChapter` 纳入 `startState`、`endState`、`mustAvoid`、`povCharacter`，并在 `blueprint-continuity-check` 作用域中合成 `secret:<id>`、`thread:<planId>` 与 `bp:<chapterNumber>` 三类只读依据节点。
- 新增 `epistemic_leak`（视角越界）分类与提醒徽章，使 `AI 检查` 在定稿章节数为 0、只要存在至少 1 章未定稿蓝图时即可运行。
- 每条 AI 检查结论卡片新增 `带入微调…` 按钮，点击后打开 `BlueprintRippleDialog` 并预填起始章号、合理联动范围与纠偏指令，形成检查到修复的一步闭环。

## 后果

- 零秘密、零远期暗线的旧作品打开后自动无感升级至 schema 15，界面与既有提示词行为不增加噪声。
- 跨章节连续性与防剧透规则完全基于纯函数与冻结上下文校验，保留既有生成账本的确定性与可回放边界。
