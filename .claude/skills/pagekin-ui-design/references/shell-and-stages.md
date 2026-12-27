# 外壳与各阶段页

本文件给出外壳与每类页面的结构和数值。除标「改进」或「收紧」外都是 **基准**（`v1.5.6` 源码事实），出处写在各节标题后，用 `git show v1.5.6:<路径>` 核对。颜色配额、字体边界和组件令牌在 `DESIGN.md`，这里不重复。

## 目录

- 顶栏
- 流程脊
- 悬浮面板与标签条
- 页面原型总表与选择
- 设定页
- 设置页
- 架构页
- 蓝图页
- 正文单章页
- 作品资料页
- 书房

## 顶栏

出处：`src/components/stage/styles/stage-topbar.css`、`StageTopBar.tsx`

- 整条：高 46px，左内边距 16px，元素间距 14px，可拖动窗口。从左到右：品牌印、作品名、面包屑、居中搜索区、运行胶囊、每日目标、保存状态、沉浸写作、窗口按钮。
- 品牌印：22px `--ink` 方块，圆角 6px；中间 15×16px 的书页精灵，**必须**用 `src/assets/brand/pagekin-mark.svg` 做 `mask`、填 `--frame`。不准换成文件图标、书本图标或手画 SVG。
- 作品名：28px 高，13.5px 无衬线 600，最宽 320px，过长省略，悬停 `--sunken`。
- 面包屑：继承 13px，`--ink-3`；斜杠色 `color-mix(in srgb, var(--ink-4) 62%, var(--frame))`，即 62% 的 `--ink-4`；当前项省略。
- 搜索区：中间一格 `flex: 1` 并开容器查询，搜索框在这一格里居中。搜索框 340×30px，圆角 9px，1px `--rule`，底 `color-mix(in srgb, var(--paper) 55%, transparent)`，12.5px `--ink-3`，右端 `Ctrl K` 键帽。窗口不小于 1024px 时这一格最窄 170px；这一格窄于 150px 时搜索框收成 30px 图标按钮，键帽和提示字隐藏，**入口始终保留**。
- 运行胶囊：28px 胶囊，纸面底，1px `--rule`，12px `--ink-2`；展开时 `--accent-line` 边加 `--accent-soft` 底，完成时 `--ok` 字。
- 保存状态：12px `--ink-3`，有未保存改动时 `--warn`。
- 窗口按钮：各 46px 宽，悬停 `--sunken`；关闭悬停 `--danger` 实底。
- 窗口窄于 1024px：间距 8px；面包屑、「已保存」字样（未保存时保留）、等待时间、目标文字只留给读屏；搜索区最窄 30px。窗口窄于 1280px：目标单位字隐藏，运行胶囊最宽 200px。

## 流程脊

出处：`src/components/stage/styles/stage-spine.css`、`StageSpine.tsx`

- 宽 276px，内边距 10px 12px 14px，行距 2px。直接落在 `--frame` 上，与面板之间不画线。
- 分组标签「创作流程」「作品资料」：11px，字距 .16em，`--ink-3`，内边距 4px 10px 8px；「作品资料」上方空 18px。
- 行：三列 `24px minmax(0, 1fr) auto`，列距 10px，内边距 7px 10px，圆角 9px，悬停 `--sunken`。
- 当前行：`--paper` 底，`box-shadow: 0 1px 2px var(--rule), 0 0 0 1px var(--rule)`。

| 行 | 平时 | 当前 |
| --- | --- | --- |
| 创作流程 | 名称衬线 14.5px 500，行高 1.55；状态 11.5px `--ink-3`；未开始整行 `--ink-2`，状态换到名称下一行 | 名称 600 `--accent`；状态 `--ink-2` |
| 作品资料 | 16px lucide 图标（线宽 1.75）加 13px 无衬线；字色 `color-mix(in srgb, var(--ink) 62%, var(--ink-2))` | 字色 `--accent`，字体字重不变 |
| 底部设置 | 同作品资料，字色 `--ink-2` | **字色仍是 `--ink-2`**，只有纸面底和细圈 |
| 章节 | 三列 `22px minmax(0, 1fr) auto`，列距 8px，内边距 5px 10px，圆角 7px，12.5px，行高 1.5；章号 14px 斜体 `--font-num` `--ink-3`；状态 10.5px | `--accent-soft` 底，`--ink` 字，600；章号与状态转 `--accent` |

- 打开某章时，**父级「正文」行和该章节行同时处于当前态**。
- 阶段标记：完成 18px `--ok` 实心圆加 13px 纸色勾（线宽 2.6）；进行中 22px 进度环，线宽 2.5，轨道 `--accent-track`；未开始 22px `CircleDashed`，线宽 1.4，`--rule-strong`。
- 章节列表：挂在「正文」下，上空 6px；左外边距 21px 再留 12px 内边距，左边 1px `--track` 线；行距 1px；独立滚动。完成章右侧 6px `--ok` 圆点，不写绿字。
- 设置行所在的底部区 `margin-top: auto`，压到最底。

## 悬浮面板与标签条

出处：`stage-panel.css`、`stage-tabs.css`、`StageTabs.tsx`、`StageTabMenu.tsx`

- 面板：外边距右 10px、下 10px（书房和沉浸写作左边也 10px），圆角 14px，`--surface`，`--shadow-panel`，溢出隐藏，主体开容器查询。
- 标签条只在多页打开时出现，分两格：左边是横向滚动的标签，**右边是固定的标签菜单**（不随标签滚动）。整条底 `color-mix(in srgb, var(--surface) 45%, var(--paper))`，底边 1px `--rule`。
- 标签区：高 39px，内边距 0 4px 0 12px，标签间距 2px。标签菜单格：高 39px，内边距 4px 8px 0 0。
- 标签：32px 高，最宽 240px，上圆角 9px，文字内边距 0 4px 0 14px，12.5px `--ink-3`。当前标签 33px 高，下外边距 -1px，`--surface` 底，用 `box-shadow: 0 0 0 1px var(--rule)` 加 `clip-path: inset(-1px -1px 0 -1px)` 画三边细圈并盖住底线；字 500 `--ink`。不要用实体边框。
- 关闭钮 22px，圆角 6px，右外边距 6px；平时透明，悬停、当前或有未保存改动时显示；有未保存改动时显示 6px `--warn` 圆点，悬停换回关闭图标。
- 运行侧页槽：宽 380px，左边 1px `--rule`，底同标签条；加宽时 `clamp(var(--sheet-w), 100cqw - var(--content-min-w), var(--sheet-w-wide))`；面板容器窄于 980px 时绝对定位盖在内容上，加 `--shadow-pop`。

## 页面原型总表与选择

| 页面 | 原型 | 内容柱 | 页头 |
| --- | --- | --- | --- |
| 设定 | 单栏表单，`--surface` 整页 | 最宽 880px，内边距 56px 40px 48px，纵距 28px | `i` 44px 加衬线眉标「第一步 · 设定」，36px 标题 |
| 设置 | 左导航 232px 加右侧单栏 | 最宽 760px，内边距 48px 48px 64px，纵距 24px | 28px 标题加 14px 引导句 |
| 架构 | 单栏编号分节卡 | 最宽 1000px，内边距 52px 48px 64px，纵距 28px | 无衬线眉标「架构 · N / M 已确认」，36px 标题 |
| 蓝图 | 主从双栏 | 左列表 340px，右详情内容最宽 760px | `iii` 40px 加衬线眉标「第三步 · 蓝图」，28px 标题，底边 1px `--rule` |
| 正文 | 居中纸面 | 纸张最宽 756px | 阿拉伯章号 64px，38px 章名 |
| 书房 | 书架加概览卡 | 最宽 1180px | 衬线眉标「书房」，40px 标题 |

眉标有三种：设定、蓝图、书房是衬线 400，12px，字距 .24em（正文章节头字距 .2em），`--ink-3`；架构是无衬线 500，12px，字距 .08em。

新页面选原型（收紧）：列表加详情用蓝图双栏（左 340px）；左侧分页导航加单栏用设置式（左 232px）；一组大段可编辑内容用架构分节卡；不要发明新的栏宽。

## 设定页

出处：`stage-setup.css`、`stage-forms.css`、`StageSetup.tsx`

- 页头：`i` 是 44px 斜体，行高 0.8，与眉标基线对齐，间距 12px；标题上空 16px、下空 10px，字距 .02em；引导句 14px `--ink-2`。
- 核心大纲卡：纸面，圆角 14px，内边距 20px 24px 16px，投影 `--stage-card-drop`；聚焦时外加 `--accent-line` 细圈与 4px `--accent-soft`。输入区无边框，20px 衬线行高 1.9，最矮 120px。卡底说明行以 1px `--rule` 隔开。
- 基本设定：自适应栅格每格最窄 180px，行距 20px，列距 16px；字段标签在上，间距 8px。
- 纸面控件：40px，圆角 10px，纸面底，1px `--rule-strong`，13.5px；字段标签 12px **500** `--ink-2`（`.stage-setup-label`）；缺必填时标签转朱色、边线 `--danger-line`。篇幅框里的行内数字框是 28px 透明无边，只此一处。
- 设定细则卡：纸面，圆角 14px，内边距 16px 24px 8px；每行三列 `136px minmax(0, 1fr) auto`，行内边距 10px 0，行间 1px `--rule`；正文 16px 衬线行内编辑区，悬停 `--wash`。卡片窄于 480px 时正文换到第二行。
- 底栏在滚动区外：内边距 12px 24px，顶边 1px `--rule`，底 `color-mix(in srgb, var(--surface) 92%, var(--paper))`；右侧 12px 提示，就绪时 `--ok`。
- 窗口矮于 760px：页头收紧，首屏放下基本设定。

## 设置页

出处：`stage-settings.css`、`StageSettings.tsx`

- 左导航 232px，右边 1px `--rule`，内边距 16px 12px；标题 22px 衬线 600；分组标签 11px，字距 .16em。
- 导航项 34px，圆角 9px，14px `--ink-2`，悬停 `--sunken`；当前项纸面底、`0 1px 2px var(--rule), 0 0 0 1px var(--rule)`、500 `--ink`，不用黛蓝。必填页挂 18px 胶囊小签，未配好时 `--warn-soft` 底、字色 `color-mix(in srgb, var(--warn) 80%, var(--ink))`（已登记在 `DESIGN.md` 混色表）。
- 设置行：左标题 14px 500，说明 12px `--ink-3`；右控件；行内边距 16px 0，行间 1px `--rule`，首行无线。下拉 240px。
- 模型卡：纸面，圆角 10px，`0 0 0 1px var(--rule)`，卡距 10px，左 34px 图标块；默认模型细圈换 `--accent-line`，加 11px `--accent-soft` 徽章。
- 主题选项卡：136px，圆角 10px，1px `--rule-strong`；选中 `--accent` 边加 `0 0 0 3px var(--accent-soft)`。
- 放弃未保存的修改走 `DangerConfirm`。
- 面板窄于 680px：左导航收成顶部一条，用下拉切页。

## 架构页

出处：`architecture.css`、`StageArchitecture.tsx`、`ArchitectureSection.tsx`

- 页头底对齐、可换行：眉标见上文；标题 36px 衬线 600，行高 1.2；引导句 14px，上空 12px。右侧动作组间距 8px，最右是主按钮。
- 分节卡纵向排列，卡距 12px；圆角 12px，纸面底，`0 0 0 1px var(--rule)`，聚焦时细圈换 `--rule-strong`。
- 卡头三列 `40px minmax(0, 1fr) auto`，列距 16px，内边距 18px 20px 18px 16px；编号 20px 斜体 `--font-num` `--ink-3`；标题 16px 衬线 600；摘要 13px `--ink-2`。
- 状态徽章：11px 胶囊，内边距 3px 9px，左侧 5px 圆点；完成 `--ok-soft`，提醒 `--warn-soft`，未开始 `--surface-2` 且无圆点。
- 卡内提示区左缩进 72px，与标题文字对齐，`Notice` 直接写在这里的文档流里；没有提示不占位。
- 页面窄于 560px：内边距 36px 24px 48px，卡片动作换到标题下方。
- 不要改成主从双栏。

## 蓝图页

出处：`blueprint.css`、`StageBlueprint.tsx`、`BlueprintCard.tsx`、`BlueprintPlanList.tsx`

- 页头内边距 26px 28px 20px，底边 1px `--rule`；眉标行与标题间距 14px。右侧依次是次按钮「AI 生成蓝图」「批量创作」（存量缺省略号，新按钮要带），最右是拆分主按钮「写第 N 章」。
- 页头下最多一条全书汇总 `Notice`，外边距 12px 28px 0，与分栏只靠留白；超量章号进菜单或 `<details>`。
- 左列表：340px，内边距 16px 12px 24px，右边 1px `--rule`，行与行之间无额外间距。行四列 `30px minmax(0, 1fr) auto auto`，列距 10px，内边距 10px 12px，圆角 10px；章号左对齐。悬停 `color-mix(in srgb, var(--ink) 4%, transparent)`；当前行纸面底加 `inset 0 0 0 1px color-mix(in srgb, var(--accent) 35%, transparent)`，章名 600，章号转黛蓝。
- 章号 18px 斜体 `--font-num` `--ink-3`，不补零。状态字 11px：默认 `--ink-3`；下一章 `--ink-2`；草稿、已审、已修、运行中都是 `--accent`（存量允许多行黛蓝）；定稿 `--ok`。新列表不照抄这套多色（收紧，见 `DESIGN.md` 颜色配额）。
- 右详情：内边距 20px 36px 48px；内容最宽 760px，字段纵距 22px，字段间不插横线。
  - 吸顶操作条：`position: sticky; top: -20px`，`--surface` 底，内外边距 8px 12px 抵消；左 12px `--ink-3` 状态，右「保存此章」。
  - 章号行：间距 12px；章号 30px 斜体黛蓝，行高 1；章名是 24px 衬线 600 的无边框输入。
  - 字段标签 12px **500** `--ink-2`（只在蓝图详情与设定页），与内容间距 7px；内容 16px 衬线行高 1.85，内边距 4px 10px，左右外扩 10px，**静止时透明**，悬停 `--wash`，聚焦纸面底加焦点环。
  - 出场人物：28px 纸面胶囊，`0 0 0 1px var(--rule-strong)`；新增是虚线胶囊，聚焦变实线黛蓝。
  - 卡末「章节要点」上空 20px，顶边 1px `--rule`，是卡内唯一一条横线。
  - 单章详细检查写在详情区文档流里，依据、建议和第 2 条起的意见用 `<details>` 折叠。
- 页面窄于 760px：列表 240px，详情内边距 20px 24px 40px。窄于 520px：上下排，列表最高 40%，底边 1px `--rule`。

## 正文单章页

出处：`chapter.css`、`ChapterView.tsx`、`ChapterHead.tsx`、`ChapterActions.tsx`

**纸面两档**（硬规则，按纸面容器 `page` 的宽度判断，不按窗口）：

| 项目 | 常规 | 纸面容器不超过 760px |
| --- | --- | --- |
| 纸张内边距 | 52px 72px 88px | 36px 32px 64px |
| 章号 | 64px | 48px |
| 章名 | 38px | 30px |

- 不准在两档之间插值（例如 56px 章号、34px 章名、44/56/72px 留白）。
- 1440 宽窗口打开 380px 侧页后，纸面容器约 710px，已经命中第二档。
- 滚动区左右 32px、下 64px。纸张最宽 `calc(34 * var(--prose-size) + 144px)`，即 756px；上外边距 28px；圆角 4px；`--paper`；`--shadow-panel`。
- 章节头：章号（斜体，行高 0.8）与 12px 衬线眉标（字距 .2em）基线对齐，间距 14px。眉标是「第 N 章 · 章节角色」。下空 18px 是标题行：章名衬线 600，字距 .02em；版本切换（28px，1px `--rule-strong`，圆角 6px，12px）与章名**底部对齐**。纸面不超过 620px 时标题行可换行。
- 生命线：章节头下空 24px；四格等分，格距 6px；3px 圆头条加 12px 标签，间距 7px；已完成 `--ink`，当前黛蓝加 600，未到 `--track` 加 `--ink-3`。
- 操作栏：外边距 26px 0 34px，内边距下 26px，底边 1px `--rule`；唯一主按钮、次按钮、`…` 菜单、最右 12px 提示；「丢弃…」是小号危险描边。吸顶时底色跟随纸面。
- 提示区：操作栏下方 `Notice` 纵向排列，间距 12px，与正文隔 24px。
- 正文：宽不超过 34em，行高 2.05，首行缩进 2em，无首字下沉。
- 选区悬浮条：`--surface` 底，圆角 11px，`--shadow-pop`，内边距 4px；工具 32px 高 13px 500；分组竖线 1×16px `--rule-strong`。展开预览或批注时宽 360px。
- 审稿侧页与批注栏放在单章自己的侧页位，与纸面并排，不覆盖正文。
- 沉浸写作：面板去外边距、圆角和投影，全出血（浅色 `--paper`，深色 `--frame`），顶端一层 `radial-gradient(1100px 520px at 50% -160px, var(--accent-soft), transparent 70%)`；纸张最宽 `34 字 + 48px`，内边距 72px 24px 120px，章名 40px；底部 38px 状态条，进度条 120×3px 黛蓝。

## 作品资料页

出处：`characters.css`、`plot.css`、`knowledge.css`、`history.css`

- 不用罗马数字。页头用文字眉标或直接标题。
- 复用而不是另造（收紧）：列表加详情照蓝图双栏；条目卡照架构分节卡或审稿卡；表单照 `.pi-field` 与 `.pi-input`；设置式导航照设置页导航项。
- 列表状态字 `--ink-3`，最多一种黛蓝表示进行中；不写绿字、橙字，不配彩色圆点。受影响的条目用统一的文字标记（例如「待核对」）或筛选，而不是第二套颜色。新变体可以把列表改成三列显示更多信息，但保持蓝图列表的行密度和左对齐。
- 存量：知识库选中行用淡蓝底（`knowledge.css`），版本历史章号补零（`StageHistory.tsx` 第 203 行）。新页面不照抄。
- 危险动作收进 `…` 菜单最后一组，走 `DangerConfirm`；不在每张卡上常驻朱色按钮。

## 书房

出处：`stage-library.css`、`StageLibrary.tsx`、`BookOverview.tsx`

- 内容最宽 1180px，内边距 48px 48px 56px；主区与概览卡弹性换行，间距 40px。主区 `flex: 999 1 560px`，概览卡 `flex: 1 1 340px`，两者都是 `min-width: 0`（560 与 340 是弹性基准，不是最小宽度）。
- 页头：衬线眉标；40px 衬线 600 标题，字距 .02em。
- 开始入口：自适应栅格每格最窄 200px，格距 12px；入口卡纸面、1px `--rule-strong`、圆角 10px、内边距 12px 16px，左 34px `--surface-2` 图标块；悬停 `--shadow-button`，按下 `--paper-press` 加内凹下沉 1px。
- 书架：栅格每格最窄 150px，行距 28px，列距 20px；封面 3:4，圆角左 6px 右 10px，左侧 6px 书脊阴影；中文书名竖排 24px 衬线 600，字距 .12em；悬停上抬 3px，按下落回 1px；选中外圈 `0 0 0 2px var(--surface), 0 0 0 4px var(--accent)`。
- 概览卡：纸面，圆角 14px，内边距 24px，投影 `--stage-card-drop`；四段 3px 阶段条；三列统计格数字 24px；`--surface` 底 16px 衬线摘录；整宽主按钮（登记的整宽之一，另一处是运行侧页的确认按钮）。
