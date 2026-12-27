# 设定与角色单栏 AI 微调及多章蓝图区间联动微调

2026-12-26，#1485（Refs #1398，Refs #279 A25 & C09）。

状态：已接受。

## 背景

长篇创作中，作者经常只需要修改某一栏设定或角色资料中的一两句话，或者在十余章的蓝图里把某个情节点向后挪动几章并同步微调中间铺垫。此前只有整栏生成或整批重生成蓝图，容易冲掉作者手工打磨的其余文字，且长文输出管道的最小字数过滤会让短字段与小模型回复被误判。同时，既有 `blueprint_continuity_suggestions` 表绑定 `finalization_outbox` 定稿外键，不能被作者主动发起的区间微调复用。

## 决定

### 1. 共用红绿差异组件（`FieldDiff`）

- 将原本内嵌在 `LaterBlueprintSuggestions.tsx` 的红绿段落对比抽出为 `src/components/stage/shared/FieldDiff.tsx` 与 `field-diff.css`，统一使用 `DESIGN.md` 的纸墨 diff 令牌（`--ok`、`--ok-soft`、`--danger`、`--danger-soft`）。
- 后续蓝图连续性建议、设定/角色单栏微调弹层与多章蓝图区间联动微调对话框共用同一份渲染实现。

### 2. 设定页与角色资料单栏一句话 AI 微调 / 补全

- 新增 `src/services/workflows/commands/patch-field.command.ts`，使用 `'generate-field:patch-config'` 与 `'generate-field:patch-character'`（归属 `'planning'` 阶段），并通过 `output: 'structured-data'` 与 `responseFormat: { type: 'json_object' }` 返回 `{"patchedText":"...","summary":"..."}`，绕过长文最小字数过滤，保证短字段稳定解析。
- 新增 `SingleFieldPatchPopover.tsx`：提供一句话指令、本次模型选择、红绿 `FieldDiff` 预览与「采用修改」/「放弃」。生成或预览期间若作者改动了原字段，比对基线原文后阻断静默覆盖并提示重新生成预览。
- 接入 `StageSetup.tsx`（6 项可生成设定在非空时显示「AI 微调…」；采用后调用 `form.update` 并更新 `aiSources`，保持表单未保存）与 `CharacterProfile.tsx`（编辑视图下 6 项静态栏空栏显示「AI 补全…」，非空显示「AI 微调…」；采用后仅更新草稿并标脏）。

### 3. 多章蓝图区间联动微调（`<= 8` 章/批）与接缝锚点

- 在 `src/shared/model-stage-routing.ts` 登记 `'blueprint-ripple-patch': 'planning'`，在 `src/shared/blueprint-ripple-patch.ts` 固定 `MAX_BLUEPRINT_RIPPLE_CHAPTERS = 8` 与 10 个允许字段（`title`、`role`、`purpose`、`keyEvents`、`suspenseHook`、`startState`、`endState`、`mustAvoid`、`povCharacter`、`characters`）。
- `StageBlueprint.tsx` 工具栏「按指令局部微调…」与可编辑 `BlueprintCard.tsx`「按指令微调本章…」（`S === E` 单章特例）共用同一提示词构造与解析引擎：自动带入 `S - 1` 与 `E + 1` 作为只读接缝锚点，区间内已定稿章与作者锁定章/字段全部标为只读并在解析阶段硬裁剪，未改动字段原样剥离，并透出可选 `downstreamImpactWarning` 及「顺延微调下一批」入口。
- 区间内存在未保存蓝图草稿或全部已定稿时，在弹窗内提前阻断生成并给出明确原因。

### 4. 独立单卡原子 `base_blueprint_hash` CAS 落库（零数据库迁移）

- 不修改 `blueprint_continuity_suggestions` 表结构，不新增 SQLite 迁移（PR #1490 合并时 `LATEST_SCHEMA_VERSION` 保持 `14`，后续由 PR #1491 / ADR-0068 升至 `15`）。
- 在 `electron/repositories/blueprint-repository.ts` 新增 `BlueprintRepository.applyRipplePatches`（通道 `db:blueprint-apply-ripple-patch`，纳入 `MUTATING_DATABASE_CHANNELS`），在 `.immediate()` 事务内逐章核验：蓝图存在、该章不存在 `status = 'finalized'` 定稿（含已重开但仍保留定稿记录的章节，与 `BlueprintSuggestionRepository` 保持一致，一律视为只读）、且当前规范化 SHA-256 哈希严格等于 `baseBlueprintHash`。
- 校验通过的卡片一次性合并多字段调用 `BlueprintRepository.upsert`，完整保留 `notes`、`notesUpdatedAt`、`userGuidance` 与未改动字段；失配或已定稿的卡片记入 `staleChapters` 而不中断其他健康卡片写入。

## 后果

- 设定与角色单栏修改从整栏覆盖转为“先预览差异、再写入草稿”，不绕过作者保存。
- 多章蓝图联动微调以单次受控结构化调用解决跨章节奏调整，且通过 8 章上限、接缝锚点、只读裁剪与单卡 CAS 防止静默覆盖与定稿污染。
- 零 schema 迁移，存量作品与定稿连续性建议表完全不受影响。

## 补充决定（2026-12-27，Refs #1516）

### 5. 蓝图局部微调的历史截面上下文（阻断未来状态倒灌）

- 在 `src/shared/blueprint-ripple-patch.ts` 新增 `buildBlueprintRippleHistoricalContext`，取代此前直接读取名册前 24 人 `character.currentState` 与粗粒度截断时间线的做法。
- 按目标区间 `[startChapter..endChapter]`、前后接缝锚点与指令先召回相关人物（复用 `selectActiveCast`），并优先纳入活跃故事秘密知情者；角色状态严格锚定在 `startChapter` 之前（复用 `characterTimelinePromptLines` 与 `summarizeLostKeyItemsBeforeChapter`），无时间线节点时仅在 `currentState` 溯源与 `updatedAtChapter` 均严格早于 `startChapter`（或为第 1 章前作者初始基线）时才作回退，禁止把后期章节的事件、道具或状态倒灌进早期章节。
- 时间线高亮按 `firstVisibleChapter` 分为区间前历史与显式标注生效章号的区间内变化（单章微调不注入区间后变化），严格排除 `firstVisibleChapter > endChapter` 的未来节点；叙事线索按 `startChapter` 之前的历史事件重算活跃状态，防止后期完结或未来事件影响早期微调。

### 6. 单章蓝图真正单栏微调与逐字段勾选接受

- `BlueprintRippleTaskInput`、`BlueprintRippleParseOptions` 与 `BlueprintRipplePatchCommand` 新增可选 `targetField`，在提示词和解析层双端锁定其余 9 栏，确保未目标字段绝不被改动。
- `BlueprintCard` 为未定稿章节的各叙事栏与出场人物提供原位 `SingleFieldPatchPopover`（经 `runBlueprintSingleFieldPatch` 走同一历史截面、接缝锚点与故事秘密门禁，采用后仅更新当前卡草稿并保留基线漂移保护）；`BlueprintRippleConfig` 同步提供覆盖全部 10 栏的「目标字段」选择器。
- `BlueprintRipplePreview` 将勾选粒度细化到单章内的逐个改动字段，章级勾选框通过原生 `indeterminate` 状态与字段勾选实时联动；接受时经 `pickRippleProposalPatch` 仅提交已勾选字段并沿用单卡 `baseBlueprintHash` CAS，未勾选字段、未保存草稿卡与并发改动均保持受保护。

### 7. 未接受蓝图微调提案的跨页保留（项目会话级隔离）

- 新增 `src/stores/blueprint-ripple-draft-store.ts`，以 `ProjectSessionContext`（`projectId` + `leaseId` + `projectPath`）为边界保存待确认的蓝图微调提案、区间/指令、逐章逐字段勾选与当前聚焦字段；切换作品、关闭作品或租约变更时自动清空，绝不跨书串味。
- 关闭微调弹窗或切换至正文、角色、设定页核对后，回到蓝图页可通过信息提示或工具栏重新恢复待确认提案，并经 `InlineConfirm` 轻量放弃；离开期间若底层蓝图出现未保存草稿或已落库改动，恢复后仍诚实触发未保存拦截或后端 CAS 过期拒绝。
