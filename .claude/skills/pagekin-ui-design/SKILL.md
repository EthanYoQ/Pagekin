---
name: pagekin-ui-design
description: 设计、实现或审查书童（Pagekin）桌面应用里用户看得见的界面、交互反馈、界面文案和视觉样式。用于新增或修改页面、侧页、对话框、确认、提示、通知、按钮、表单、列表、流程脊、编辑器界面（CodeMirror 装饰、选区工具条）、配色与字体，按截图或设计稿做界面，对照 v1.5.6 截图，审查界面 PR，即使用户只说「加个按钮」「做个弹窗」「美化一下」。Use for Pagekin UI design, implementation, paper-ink styling, screenshot comparison and visual review. 纯数据逻辑、无视觉影响的重构、竞态修复和测试维护不需要加载。
---

# 书童界面设计

书童的界面像一本排版讲究的书：纸、墨，加一种黛蓝。它最常见的失败不是丑，而是慢慢长成 SaaS 仪表盘：彩色状态字、描边卡套卡、彩色横幅、遮住正文的浮层。本技能让任何模型做出的新界面都和 `v1.5.6` 是同一本书。

规则权威是仓库根目录 `DESIGN.md`。本技能补充按区域拆开的真配方、真实反例和机检方案。

## 先认清三层规则

`DESIGN.md` 开头的「三层规则」决定你能不能照抄旧源码：

- **基准**：`v1.5.6` 源码事实，可以照抄。
- **改进**：`v1.5.6` 之后批准的改动（本章批注栏、通知安全底距、持续状态进 `Notice`），**不能照抄旧源码**，否则会撤销改进。
- **收紧**：只管新代码；存量旧代码是登记过的例外，不要拿来当模板。

## 工作流

### 第 1 步：按任务读 `DESIGN.md` 的相关章节

`DESIGN.md` 约 770 行，其中一半是令牌和组件 YAML。不必每次通读：

| 任务 | 必读 | 按需 |
| --- | --- | --- |
| 小改（加按钮、改一句文案、调一个间距） | 三层规则、Overview、颜色配额、Do's and Don'ts | 用到的组件说明 |
| 新组件或新区块 | 上面全部，加 Typography、Components 的说明与反馈出口 | Layout、Elevation、Motion |
| 新页面、新侧页、新对话框 | 除令牌块外全部 | 需要具体数值时查页首令牌 |
| 全局设计审计 | 全文 | 无 |

### 第 2 步：加载涉及的参考，可以多份

| 改动涉及 | 加载 |
| --- | --- |
| 顶栏、流程脊、面板、标签条，或设定、架构、蓝图、正文、作品资料、设置、书房的页面主体 | [references/shell-and-stages.md](references/shell-and-stages.md) |
| 对话框、危险确认、就地确认、`Notice`、通知、右侧侧页、菜单、弹层（包括写作弹层） | [references/overlays-and-feedback.md](references/overlays-and-feedback.md) |
| 按钮、输入框、分段切换、选项卡片、页签、勾选、芯片、折叠区 | [references/controls-and-recipes.md](references/controls-and-recipes.md) |
| 审查界面 PR 或核对截图 | 上面涉及的参考，**再加** [references/drift-gallery.md](references/drift-gallery.md) |
| 写或改 CI 门禁脚本 | [references/mechanical-lint-spec.md](references/mechanical-lint-spec.md) |

一个新页面同时带表单和侧页时，三份都要读。只读和本次改动无关的参考会挤掉注意力，所以不要无差别全读。

### 第 3 步：对照 `v1.5.6` 同类老模块

```bash
git ls-tree -r --name-only v1.5.6 -- src/components/stage src/components/ui
git show v1.5.6:src/components/stage/blueprint/blueprint.css
```

| 任务 | 照这个 `v1.5.6` 模块 |
| --- | --- |
| 作品资料页（列表加详情） | 蓝图页：`StageBlueprint.tsx`、`blueprint.css` |
| 单栏表单页 | 设定页：`StageSetup.tsx`、`stage-setup.css` |
| 设置分页 | `StageSettings.tsx`、`stage-settings.css` |
| 一组可编辑大段内容 | 架构分节卡：`ArchitectureSection.tsx` |
| 右侧检查或建议侧页 | 审稿侧页：`ReviewSheet.tsx` |
| 后台任务进度 | 运行侧页：`RunSheet.tsx`、`RunCard.tsx` |
| 局部清理确认 | `RunDiagnostics.tsx`（区块级）、`RunRecoveryList.tsx`（条目级） |
| 带选项的表单对话框 | `BatchWriteDialog.tsx`（`InkDialog`，580px） |
| 删除或放弃修改 | `DangerConfirm.tsx` |
| 按钮旁的快速设置 | `WriteChapterPopover.tsx`、`write-popover.css` |

照抄数值，不要「差不多」。遇到「改进」项以 `DESIGN.md` 为准。找不到同类老模块时，在 PR 说明里写清楚，按 `DESIGN.md` 的原则做最小版本。

### 第 4 步：截图并逐条自检

按 `.claude/skills/verify/SKILL.md` 在真实 Electron 里截图。主比较视口固定 1440×900，浅色、深色各一张；再加一张窄宽度（1024 或 960）。亲自看图，逐条过：

1. 每个可见交互层是不是只有一个主按钮？
2. 新列表的状态字是不是只有墨色，最多一种黛蓝？
3. 持续成立的状态是不是写在内容流的 `Notice` 里，而不是会消失的通知？
4. 通知有没有挡住正文文字、侧页底栏或任何按钮？侧页打开时它是不是还在右下角、向上让开？
5. `InlineConfirm` 是不是紧挨它影响的对象（条目按钮行或区块标题下方），而不在侧页底栏？
6. `Notice` 有没有被单独套框？审稿侧页底栏是不是左说明、右计数？
7. 对话框选对组件了吗？`DangerConfirm`、`InkPrompt`、`InkDialog` 没有右上角 ×；危险确认的取消是次按钮。
8. 正文纸面是不是只用两档（64/38 或 48/30），侧页打开时按纸面容器判断？
9. 深色下危险实心按钮是深字、勾选框是深勾吗？字段报错还是朱色文字吗？
10. 有没有自造的圆角、字号、对话框宽度、混色比例或颜色字面量？进场有没有 `scale()`？

任何一条不过，回到第 3 步改，不要在 PR 里解释为什么这次例外。

## 交付提醒

- 改了视觉规则就同步改 `DESIGN.md`，并跑 `node scripts/brand/paper-ink-tokens.mjs --check`，以及在不含 `DESIGN.md` 的临时目录里传入仓库绝对路径跑 `npx -p @google/design.md@0.5.0 designmd lint "<仓库绝对路径>/DESIGN.md"`。
- `.claude/` 被仓库忽略，本技能文件提交时要 `git add -f`。
