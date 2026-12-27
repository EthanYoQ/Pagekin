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
