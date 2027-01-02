---
version: alpha
name: 书童 Pagekin
description: 用 AI 写长篇小说的桌面应用。界面像一本排版讲究的书：纸、墨，加一种黛蓝。
# 下面两个标记之间由 scripts/brand/paper-ink-tokens.mjs 从 tokens.css 生成，不要手改
# paper-ink-tokens:start
colors:
  light:
    primary: '{colors.light.accent}'
    frame: '#EEEDE8'
    sunken: 'rgba(23, 23, 26, .05)'
    surface: '#F7F6F2'
    surface-2: '#F1F0EC'
    paper: '#FFFEFB'
    layer: '#FFFEFB'
    scrim: 'rgba(23, 23, 26, .35)'
    ink: '#17171A'
    ink-2: '#55555E'
    ink-3: '#696972'
    ink-4: '#A1A1A8'
    rule: 'rgba(23, 23, 26, .07)'
    rule-strong: 'rgba(23, 23, 26, .14)'
    track: 'rgba(23, 23, 26, .1)'
    edge: 'color-mix(in srgb, #17171A 49%, transparent)'
    edge-strong: 'color-mix(in srgb, #17171A 66%, transparent)'
    wash: 'color-mix(in srgb, #17171A 6%, transparent)'
    wash-strong: 'color-mix(in srgb, #17171A 11%, transparent)'
    paper-press: '#F1F0EC'
    accent: '#2C4A8C'
    accent-hover: '#1F3870'
    accent-press: 'color-mix(in srgb, #1F3870 82%, #17171A)'
    accent-ink: '#FFFFFF'
    accent-soft: 'rgba(44, 74, 140, .09)'
    accent-line: 'rgba(44, 74, 140, .35)'
    ok: '#2F6B4F'
    ok-soft: 'rgba(47, 107, 79, .1)'
    warn: '#B54708'
    warn-soft: 'rgba(181, 71, 8, .1)'
    danger: '#B42318'
    danger-hover: 'color-mix(in srgb, #B42318 86%, #17171A)'
    danger-press: 'color-mix(in srgb, #B42318 74%, #17171A)'
    danger-ink: '#FFFFFF'
    danger-soft: 'rgba(180, 35, 24, .08)'
    danger-line: 'rgba(180, 35, 24, .5)'
  dark:
    primary: '{colors.dark.accent}'
    frame: '#111113'
    sunken: 'rgba(0, 0, 0, .25)'
    surface: '#18181C'
    surface-2: '#222228'
    paper: '#1D1D22'
    layer: '#1D1D22'
    scrim: 'rgba(0, 0, 0, .55)'
    ink: '#E6E4DF'
    ink-2: '#A3A2AB'
    ink-3: '#8B8A93'
    ink-4: '#5E5D66'
    rule: 'rgba(255, 255, 255, .08)'
    rule-strong: 'rgba(255, 255, 255, .16)'
    track: 'rgba(255, 255, 255, .1)'
    edge: 'color-mix(in srgb, #E6E4DF 40%, transparent)'
    edge-strong: 'color-mix(in srgb, #E6E4DF 56%, transparent)'
    wash: 'color-mix(in srgb, #E6E4DF 7%, transparent)'
    wash-strong: 'color-mix(in srgb, #E6E4DF 12%, transparent)'
    paper-press: 'color-mix(in srgb, #1D1D22 55%, #111113)'
    accent: '#A9BEF0'
    accent-hover: '#C2D1F5'
    accent-press: 'color-mix(in srgb, #A9BEF0 84%, #111113)'
    accent-ink: '#111113'
    accent-soft: 'rgba(169, 190, 240, .14)'
    accent-line: 'rgba(169, 190, 240, .45)'
    ok: '#8CC3A2'
    ok-soft: 'rgba(140, 195, 162, .14)'
    warn: '#E7A869'
    warn-soft: 'rgba(231, 168, 105, .14)'
    danger: '#F08A7E'
    danger-hover: 'color-mix(in srgb, #F08A7E 86%, #E6E4DF)'
    danger-press: 'color-mix(in srgb, #F08A7E 80%, #111113)'
    danger-ink: '#111113'
    danger-soft: 'rgba(240, 138, 126, .14)'
    danger-line: 'rgba(240, 138, 126, .55)'
typography:
  headline-lg:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '36px'
  headline-md:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '30px'
  headline-sm:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '24px'
  dialog-title:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '20px'
  popover-title:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '16px'
  notice-title:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '14px'
  prose:
    fontFamily: '"Noto Serif SC", "Songti SC", "SimSun", serif'
    fontSize: '18px'
    lineHeight: '2.05'
  ui:
    fontFamily: '"Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif'
    fontSize: '13px'
  ui-sm:
    fontFamily: '"Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif'
    fontSize: '12px'
  ui-xs:
    fontFamily: '"Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif'
    fontSize: '11px'
  stat:
    fontFamily: '"Instrument Serif", Georgia, serif'
    fontSize: '30px'
  mono:
    fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace'
    fontSize: '12px'
rounded:
  radius-sm: '4px'
  radius: '6px'
  radius-control: '9px'
  radius-lg: '10px'
  radius-panel: '14px'
  radius-pill: '999px'
spacing:
  prose-measure: '34em'
  s-1: '4px'
  s-2: '8px'
  s-3: '12px'
  s-4: '16px'
  s-5: '20px'
  s-6: '24px'
  s-8: '32px'
  s-10: '40px'
  s-12: '48px'
  s-16: '64px'
  sheet-w: '380px'
  sheet-w-wide: '620px'
  content-min-w: '600px'
motion:
  state-change:
    duration: '140ms'
    timingFunction: 'cubic-bezier(.2, .8, .2, 1)'
  surface-enter:
    duration: '220ms'
    timingFunction: 'cubic-bezier(.2, .8, .2, 1)'
  surface-exit:
    duration: '140ms'
    timingFunction: 'cubic-bezier(.2, .8, .2, 1)'
# paper-ink-tokens:end
---

# 书童的设计规则

本页是书童纸墨界面的权威规范：令牌、核心原则、硬指标和组件令牌。逐页结构、完整配方、反例和机检方案在项目技能 [pagekin-ui-design](.claude/skills/pagekin-ui-design/SKILL.md) 里，按改动区域加载。仓库忽略了 `.claude/`，提交技能文件时要用 `git add -f`。

本页按 Google 的 [DESIGN.md 规范](docs/design/design-md/README.md)写成，完整规范见 [spec.md](docs/design/design-md/spec.md)。

## 三层规则

每条规则属于下面三层之一。冲突时，**改进**和**收紧**优先于基准。

| 层 | 含义 | 能不能照抄 `1.5.6` 源码 |
| --- | --- | --- |
| **基准** | `1.5.6`（提交 `a9cc37d938e5185d113e4f15518f70f92d53eacf`）的源码事实，`git show v1.5.6:<路径>` 能直接对上 | 能 |
| **改进** | `1.5.6` 之后维护者批准的改动 | **不能**，照抄会撤销改进 |
| **收紧** | 只约束新代码的规则；存量旧代码登记为例外，迁移前不算违规 | 新代码不能照抄存量例外 |

已批准的改进（正文里标「改进」）：

1. **本章批注栏**：底色改为面板与纸面 45% 混色；列表 `flex: 1` 撑满；条目改为 12px 审稿卡片，删除钮预留 34px；头尾各 1px `--rule`；清空 2 条及以上批注弹 `DangerConfirm`，1 条直接清空。`1.5.6` 是 `--surface` 底、横线分条、30px 预留、清空不确认。
2. **通知安全底距**：侧页打开时通知保持右下角锚点、向上避让受保护区域。`1.5.6` 固定在右下角，会盖住侧页底栏。
3. **持续状态不用通知**：正文改动导致核查或批注失效这类状态，进内容流里的 `Notice`。

收紧规则（正文里标「收紧」）见颜色配额、对话框宽度、文案和 Do's and Don'ts。

| 文件 | 管什么 |
| --- | --- |
| `@src/styles/paper-ink/tokens.css` | 数值的唯一来源 |
| `@src/styles/paper-ink/primitives.css` | 纸墨原语的实现；精确 CSS 以它为准 |
| `@docs/brand/README.md` | 名称、Logo、完整令牌表 |
| `@docs/design/2026-10-11-frontend-redesign/design-system.md` | 逐条验收标准；与本页冲突时以本页为准 |

页首键名就是去掉 `--` 的令牌名，例如 `{colors.light.accent}` 就是浅色的 `--accent`。`typography` 与 `motion` 的键名是用途。`primary` 是 `--accent` 的别名。改了 `tokens.css` 后运行 `node scripts/brand/paper-ink-tokens.mjs --write`，页首标记之间不要手改。

## Overview

书童是写长篇小说的桌面工具。它像一本排版讲究的精装书：纸面安静，墨色分层，只用一种黛蓝做记号。它不是后台控制台，也不是数据仪表盘。

**视觉权重从高到低**：正文纸面（衬线 18px、行高 2.05、每行约 34 字），阶段标题（衬线 600），主按钮（黛蓝压印块），表单控件（墨色），辅助元信息（`--ink-3` 的 11 到 12px 无衬线）。

**四条铁律：**

- **每层唯一主按钮。** 按当前可见的交互层计：页面、侧页、弹层、对话框各算一层；互斥分支只算显示的那个；拆分主按钮算一个。没有流程下一步的页面可以没有主按钮。
- **渐进式披露。** 依据、建议、原始报告、技术细节进 `<details>`；低频与危险动作进 `…` 菜单最后一组；运行、审稿、批注用右侧侧页。
- **颜色是配额。** 黛蓝、绿、橙、朱各有固定位置，见 Colors。
- **沿用 `1.5.6` 版式。** 先找同页或同类老模块，照它的宽度、留白、卡片形态和字体分工做。

## Colors

浅色与深色同一套令牌名，深色只改值。只有 `tokens.css` 能写颜色值；`scripts/check-color-literals.mjs` 目前只扫 `src/components` 与 `src/styles/paper-ink`。

**纸：由远到近、由暗到亮。** `--frame` 外框（顶栏与流程脊落在上面）；`--surface` 面板、审稿侧页、对话框底栏；`--paper` 正文纸张、页内卡片、次按钮、导航当前行；`--layer` 菜单、弹层、通知、对话框主体，等于纸面；`--scrim` 对话框遮罩，浅色 35% 墨、深色 55% 黑。`--surface-2` 是行悬停与图标块底；`--sunken` 是半透明凹槽底。

**墨：四级。** `--ink` 正文与标题；`--ink-2` 次要文字；`--ink-3` 说明、时间、占位、禁用字；`--ink-4` 只做占位图标与装饰，不准写字。`--ink-3` 落在 `--accent-soft` 上改用 `--ink-2`。

**对比度。** 普通文字 4.5:1，24px 以上大字、含义图标和控件边线 3:1。

- 登记值：`--ink-3` 在浅色外框、深色 `--surface-2` 上都是 4.64:1，这是指定不透明底上的最低登记值。
- 叠色要另算。例如浅色流程脊悬停是 `--sunken` 叠在外框上，合成后 `--ink-3` 约 4.19:1，属于 `1.5.6` 存量问题。新组件把 `--ink-3` 放到叠色底上时，要按合成色重算。
- `--danger`、`--ok`、`--accent` 在两套纸面上都在 6:1 以上。
- 深色危险实心按钮是 `--danger` `#F08A7E` 底加 `--danger-ink` `#111113` 字，7.76:1；配白字只有 2.43:1，不准用。
- 深色勾选框的勾是 `--accent-ink` `#111113`；白勾在 `#A9BEF0` 上只有约 1.86:1。

**登记过的混色**（新代码只准用这些比例，新增要先登记）：

| 用途 | 写法 |
| --- | --- |
| 标签条、运行侧页槽、批注栏（改进）底 | `color-mix(in srgb, var(--surface) 45%, var(--paper))` |
| 顶栏搜索框底 | `color-mix(in srgb, var(--paper) 55%, transparent)` |
| 蓝图列表行悬停 | `color-mix(in srgb, var(--ink) 4%, transparent)` |
| 蓝图列表当前行内描边 | `inset 0 0 0 1px color-mix(in srgb, var(--accent) 35%, transparent)` |
| 设定页底栏 | `color-mix(in srgb, var(--surface) 92%, var(--paper))` |
| 作品资料行与章节行字色 | `color-mix(in srgb, var(--ink) 62%, var(--ink-2))` |
| 面包屑斜杠 | `color-mix(in srgb, var(--ink-4) 62%, var(--frame))` |
| 11px 小字压在 `--warn-soft` 上（设置页必填小签） | `color-mix(in srgb, var(--warn) 80%, var(--ink))` |
| 书封书脊内压痕（书房书封与选中态，`stage-library.css`） | `inset 6px 0 0 color-mix(in srgb, var(--cover-ink) 10%, transparent)` |
| 设定与书房大卡投影 | `var(--stage-card-drop)`，浅深两套值不同，见 `stage-library.css` |

**选中描边环不是彩色投影。** 零模糊、零偏移的 `0 0 0 Npx` 圈用来画选中或聚焦，是登记过的写法：选项卡片选中 `0 0 0 1.5px var(--accent)` 或 `var(--warn)`（`blueprint.css`）、主题选项选中 `0 0 0 3px var(--accent-soft)`（`stage-settings.css`）、书封选中 `0 0 0 2px var(--surface), 0 0 0 4px var(--accent)`（`stage-library.css`）、`--focus-ring`。带模糊半径或偏移的彩色投影（例如 `0 20px 50px var(--accent-soft)`）一律不准用；主按钮的 `--lift-accent` 是唯一例外。

**颜色配额。**

| 层 | 黛蓝 `--accent` | 绿 `--ok` | 橙 `--warn` | 朱 `--danger` |
| --- | --- | --- | --- | --- |
| 通用角色（基准） | 主按钮；开关与勾选打开；当前位置；键盘焦点 | 完成图标与完成点 | 提醒图标 | 危险图标；危险按钮与菜单项；字段报错；危险确认与就地确认的后果句；运行失败原因 |
| 已登记组件状态（基准） | 次按钮选中 `--accent-soft`；运行胶囊展开；正文蓝图人物标签；知识库选中行淡蓝底；蓝图列表写作中各状态 | 蓝图列表「定稿」；运行状态完成；审稿复验「已解决」；设定页「可以继续」；设置「已保存」；差异新增 | 审稿严重度「提醒」；顶栏「未保存」；未保存标签圆点；跳过确认的选项卡片选中态；日志警告 | 危险描边按钮与危险菜单项悬停 `--danger-soft`；审稿严重度「错误」与复验「未解决」；运行状态失败；日志错误；差异删除 |
| 新列表（收紧） | 整列最多一种强调：进行中 | 不用 | 不用 | 不用 |

- 新列表的状态字默认 `--ink-3`，不配彩色圆点。蓝图列表允许多行黛蓝，是登记过的存量。
- 语义色不准铺整块底、整段正文或左侧竖条。`-soft` 淡底只用于上表登记的位置。
- **朱色句子只给必须的那几句**：字段报错、危险后果句、失败原因。影响说明、原因解释用 `--ink-2`。**字段报错永远保持朱色文字并关联到字段**，不能降成灰字、也不能只剩 `--danger-line` 边线（它对底只有 2.4 到 3.1:1）。

**线。** `--rule` 分隔线与卡片细圈（写成 `0 0 0 1px` 投影）；`--rule-strong` 选项卡片、入口卡、纸面控件、引文竖线；`--edge` 按钮与输入框边线，`--edge-strong` 用于底沿与悬停；`--track` 进度轨道；`--wash` 与 `--wash-strong` 墨色薄雾。

按钮材质令牌（`--accent-top`、`--accent-edge`、`--accent-base`、`--hi`、`--paper-top`、`--paper-foot`、`--paper-hi`、`--paper-edge`、`--lift`、`--lift-soft`、`--lift-accent`）只给按钮用，`--sink` 用于按钮按下与 `.pi-input` 凹槽内阴影；用 oklab 混色的几个 `designmd` 0.5.0 会判错，页首没有列。`designmd lint` 报的半透明底对比度与深色令牌「未被引用」两类警告是已知的。

## Typography

全部字体随安装包分发，Noto Sans SC 与 Noto Serif SC 是可变字重（100 到 900）。只有 JetBrains Mono 没内置。

| 令牌 | 用途 |
| --- | --- |
| `--font-display` | 页面与卡片标题 600、侧页与对话框标题 600、`Notice` 标题 600、阶段名、蓝图与书房眉标（400，字距 .24em） |
| `--font-prose` | 正文 `{typography.prose}`，首行缩进 2em，行宽 `{spacing.prose-measure}`；蓝图字段 16px/1.85；引文与摘录 |
| `--font-ui` | 基准 `{typography.ui}`、说明 `{typography.ui-sm}`、最小 `{typography.ui-xs}`；按钮、输入、菜单、通知、标签、徽章、架构眉标（12px 500，字距 .08em） |
| `--font-num` 斜体 | 罗马数字眉标、章号、统计 `{typography.stat}`；大号数字行高 0.8 |
| `--font-mono` | 日志与诊断，运行日志 11.5px/1.8 |

新样式字号只取 9 级阶梯：11、12、13、14、16、20、24、30、36px，正文另用 18px。

**衬线与无衬线边界**：会让作者停下来做决定的那一句用衬线，路过看一眼的用无衬线。

| 场景 | 写法 |
| --- | --- |
| 对话框标题（全部四类） | 衬线 600，20px，行高 1.4，字距 .02em，`--ink` |
| `DangerConfirm` 后果句 | 无衬线 400，13px，行高 1.6，`--ink` |
| `DangerConfirm` 不可恢复句 | 衬线 500，14px，行高 1.7，字距 .02em，`--danger` |
| `InlineConfirm` 后果句 | 衬线 500，14px，行高 1.6，字距 .02em，`--danger` |
| `Notice` 标题 | 衬线 600，14px，行高 1.6，字距 .02em；与说明间距 3px |
| `Notice` 说明 | 无衬线 13px，行高 1.7，`--ink-2` |
| `Toast` 标题 | 无衬线 500，13px，行高 1.55，字距 .02em |
| `Toast` 说明 | 无衬线 400，**13px**，行高 1.55，`--ink-2`；不准缩成 12px |
| 表单标签 `.pi-field` | 无衬线 400，12px，`--ink-2`；设定页（`.stage-setup-label`）与蓝图详情的字段标签是 500，只在这两页 |
| 输入文字 | 无衬线 13px，在对话框里继承行高 1.6 |
| 字段报错 | 无衬线 12px，`--danger` |

**数字**（基准）：

- 罗马数字眉标只有设定页 `i`（44px）和蓝图页 `iii`（40px）；架构页用文字眉标；正文用阿拉伯章号；作品资料、设置、书房都不用。
- 章号不补零。版本历史列表的两位章号是存量例外（`StageHistory.tsx` 的 `.stage-hist-no` 使用 `padStart(2, '0')`），新代码不照抄。

**登记过的旧字号**（基准，新界面不照抄）：章号 64px（纸面可用宽度不超过 760px 时 48px）、章名 38px（窄时 30px，沉浸 40px）、蓝图详情章号 30px、蓝图与设置页标题 28px、书房标题 40px、设置导航标题 22px、侧页标题 15px、流程脊阶段名 14.5px（行高 1.55）、章节行与标签字 12.5px、顶栏作品名 13.5px、运行侧页 11.5px 与 12.5px、章节状态 10.5px。**不准在两档之间插值**（例如 56px 章号、34px 章名）。

英文界面换带拉丁标点的字体序列，见 `@docs/brand/README.md`；按钮字距从 .05em 收到 .01em。

## Layout

间距取 4px 倍数。并排按钮隔 `{spacing.s-2}`，侧页正文各块隔 `{spacing.s-3}`，对话框正文各块隔 `{spacing.s-4}`，结构化卡片之间隔 10px，单章蓝图字段之间隔 22px。窄宽度一律用容器查询，按页面自身宽度换版式。

**外壳硬指标**（基准）：

| 部位 | 数值 |
| --- | --- |
| 顶栏 | 高 46px，左内边距 16px，元素间距 14px（窗口窄于 1024px 时 8px）；搜索框 340×30px，在剩余空间居中 |
| 流程脊 | 宽 276px，内边距 10px 12px 14px，行距 2px；行内边距 7px 10px，圆角 9px；章节列表行距 1px、列距 8px |
| 悬浮面板 | 外边距右 10px、下 10px；圆角 `{rounded.radius-panel}`；`--shadow-panel` |
| 标签条 | 多页打开时出现；高 39px；右端固定标签菜单 |
| 侧页 | 宽 `{spacing.sheet-w}`；诊断加宽到 `{spacing.sheet-w-wide}`，并给内容区留 `{spacing.content-min-w}` |

**流程脊当前行**（基准）：都是纸面底加 `0 1px 2px var(--rule), 0 0 0 1px var(--rule)`，区别在字：

| 行 | 当前时的字 |
| --- | --- |
| 创作流程 | 衬线 14.5px，600，`--accent` |
| 作品资料 | 13px 无衬线，`--accent`，不加粗 |
| 底部设置 | 13px 无衬线，`--ink-2`，不变蓝 |
| 章节 | `--accent-soft` 底，`--ink` 字，600，章号转黛蓝；父级「正文」行同时保持当前 |

设置页内部导航的当前项是纸面底、细圈、14px 500 `--ink`，不用黛蓝。

**正文纸面**（基准）：最宽 756px；常规内边距 52px 72px 88px、章号 64px、章名 38px；纸面容器宽度不超过 760px 时切到 36px 32px 64px、48px、30px。右侧页打开后按纸面容器重新判断，不按窗口宽度。

**侧页**（基准）：头部（标题、副标题、关闭）加独立滚动的正文是通用骨架；**底栏可选**，只有存在跨条目的持续操作或状态时才有。

| 侧页 | 位置与外观 | 底栏 |
| --- | --- | --- |
| 审稿侧页 | 单章侧页位，外边距 0，贴面板右缘；`--surface`、`{rounded.radius-panel}`、`--shadow-panel` | 编辑态：左「勾选的意见会用于修稿」，右「已选 / 可处理」计数，12px `--ink-3`；只读历史不显示 |
| 运行侧页 | 面板右缘侧页槽，左 1px `--rule`，45% 混色底，无圆角无投影；面板窄于 980px 时浮起加 `--shadow-pop` | 无；动作属于各任务卡 |
| 本章批注栏（改进） | 单章侧页位，左 1px `--rule`，45% 混色底，宽 `min(380px, 40cqw)` | 有，批量操作 |

**模块分隔**，命中第一条就停：

1. **只靠留白**：`Notice` 上下、字段之间、区块之间。
2. **1px `--rule`**：页头底边、主从分栏交界、嵌入式侧页左缘、底栏顶边、卡片末尾归档区顶边、同一列表里结构相同的单行条目之间。
3. **`--paper` 卡片**：一条内容自成一件事。卡里不套白底卡，再分层用 `--sunken` 凹槽。

## Elevation & Depth

深度来自纸的叠放，越靠上越亮、投影越大。不用发光、毛玻璃或彩色阴影。

| 层 | 底色 | 投影 |
| --- | --- | --- |
| 外框 | `--frame` | 无 |
| 面板、审稿侧页、正文纸张 | `--surface`；纸张 `--paper` | `--shadow-panel` |
| 页内卡片 | `--paper` | `0 0 0 1px var(--rule)` |
| 菜单、弹层、通知 | `--layer` | `--shadow-pop` |
| 对话框 | `--layer` 主体，`--surface` 底栏 | `--shadow-dialog`，背后 `--scrim` |

**核心材质**（基准，视觉参考；完整实现直接用 `.pi-btn`、`.pi-input`，不要另写）：

```css
/* 主按钮 */
background-image: linear-gradient(180deg, var(--accent-top), var(--accent));
border: 1px solid var(--accent-edge); border-bottom-color: var(--accent-base);
box-shadow: inset 0 1px 0 var(--hi), inset 0 -1px 0 color-mix(in srgb, var(--accent-base) 65%, transparent),
  0 1px 1px var(--lift), 0 5px 11px -5px var(--lift-accent);
/* 次按钮 */
background-image: linear-gradient(180deg, var(--paper-top), var(--paper-foot));
border-color: var(--edge) var(--edge) var(--edge-strong);
box-shadow: inset 0 1px 0 var(--paper-hi), 0 1px 0 var(--paper-edge), 0 3px 5px -3px var(--lift-soft);
/* 按下：受光撤掉，下沉 1px */
transform: translateY(1px); box-shadow: inset 0 2px 4px var(--sink);
/* 输入框 */
height: 36px; border: 1px solid var(--edge); background: var(--sunken); box-shadow: inset 0 1px 2px -1px var(--sink);
/* 输入框聚焦 */
border-color: var(--accent); box-shadow: inset 0 1px 2px -1px var(--sink), 0 0 0 1px var(--accent), 0 0 0 4px var(--accent-soft);
```

`.pi-btn` 的投影由 `--pi-ring`（焦点）与 `--pi-shadow`（材质）两个变量合成，渐变端点用 `@property` 注册成可过渡颜色，各属性分别写 140ms 过渡。单独写一条 `box-shadow` 会吃掉焦点环，所以新按钮一律用组件。

- 危险按钮是平的方肩朱印：4px 圆角（小号也是 4px，优先于小按钮的 6px），描边 `--danger-edge`，不受光、不投影、不下沉。
- 禁用是没上墨的平面：`--wash` 底、`--ink-3` 字，撤掉渐变、边线、投影和位移，不用透明度。
- 键盘焦点 `--focus-ring`，立即出现。紧挨的行把焦点画在内侧：`inset 0 0 0 2px var(--accent)`。
- 叠放由 `--z-*` 决定：侧页、弹层、遮罩、对话框、命令式弹窗、提示栈。

## Shapes

| 圆角 | 用在哪里 |
| --- | --- |
| `{rounded.radius-sm}` 4px | 危险按钮（所有尺寸）、勾选框、正文纸张、分段选中块 |
| `{rounded.radius}` 6px | 小号按钮、版本切换、分段轨道、品牌印、标签关闭钮 |
| `{rounded.radius-control}` 9px | 中号按钮、输入框、菜单项、流程脊行、设置导航项、搜索框 |
| `{rounded.radius-lg}` 10px | 大号按钮、通知、选项卡片、入口卡、模型卡、蓝图列表行、凹槽输出框、统计格整组 |
| 12px | 页内结构化条目卡：审稿、批注、运行、架构分节（`1.5.6` 字面量） |
| `{rounded.radius-panel}` 14px | 面板、审稿侧页、弹层、菜单、对话框 |
| `{rounded.radius-pill}` | 运行胶囊、徽章、人物胶囊、开关 |

图标只用 lucide 线描，颜色跟随文字，按钮与提示里线宽 1.75。品牌印必须用 `src/assets/brand/pagekin-mark.svg` 做遮罩，不准替换成别的图标。

## Motion & Micro-interaction

只在状态变化时动，全部用曲线 `--ease`。

| 动作 | 时长与位移 |
| --- | --- |
| 悬停、按下、展开 | `{motion.state-change}`；按钮下沉 1px，图标按钮缩到 0.96 |
| 侧页进场 | `{motion.surface-enter}`，从右 12px 淡入 |
| 弹层进场 | `{motion.state-change}`，从 6px 外浮起 |
| 菜单 | 不做进场 |
| 对话框与遮罩 | `{motion.surface-enter}` 淡入，不缩放 |
| 通知 | 进场 `{motion.surface-enter}` 从下 6px 淡入；退场 `{motion.surface-exit}` 下移 4px |

- 进场不准用 `scale()`（收紧）。唯一的缩放是图标按钮按下 0.96；加载墨线的 `scaleX()` 是进度，不算进场。
- 循环动画只表示「还在进行」：加载墨线、加载图标、更新下载图标。设置里的星标慢转是存量例外。
- 「减少动态效果」开启时去掉动画、过渡和位移，只留颜色与内凹。

## Voice & Content Strategy

- **语气**平实、具体、不责怪。
- **报错**一条一件事加一个动作，目标 20 字；`node scripts/check-i18n-coverage.mjs` 对登记的报错目录与可识别的报错语境限 30 字（`{变量}` 按 1 字计），其余提示按同一标准自查。
- **危险确认**：标题写动作和对象；后果句写会失去什么；不可恢复句只写能否恢复；确认按钮重复动词。
- **就地确认**的后果句是陈述句，例如「清空后这 12 行日志无法找回。」。
- **技术细节**进 `<details>`。
- **零实现术语**（收紧）：创作界面不出现 LanceDB、FTS、BM25、向量、Embedding、query、MCP、JSON、YAML、hook、「不可变」「权威」「快照」「语料」。token 只在「最大输出 Tokens」及相关提示里出现。不显示原始 JSON、内部枚举值或 `KiB` 字节单位。专业模型设置和诊断页可以出现必要的原词，但放进折叠区。
- **用词**以 `@docs/product-domain.md` 为准。按钮用动词；会再弹对话框的以「…」结尾（存量：蓝图页「AI 生成蓝图」缺省略号）。
- **三种语言**：`text(zh, en, ja)` 或消息表，中、英、日一起写。

## Components

每种组件只有一个实现，先找现成的。值按浅色写，深色把 `light` 换成 `dark`。YAML 只能表达单值；多值内边距、非阶梯字号和行高写在 YAML 后的说明里，以说明为准。

```yaml
components:
  app:
    backgroundColor: '{colors.light.frame}'
    textColor: '{colors.light.ink}'
    typography: '{typography.ui}'
  panel:
    backgroundColor: '{colors.light.surface}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-panel}'
  manuscript:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
    typography: '{typography.prose}'
    rounded: '{rounded.radius-sm}'
    width: '{spacing.prose-measure}'
  page-title:
    textColor: '{colors.light.ink}'
    typography: '{typography.headline-lg}'
  stage-numeral:
    textColor: '{colors.light.ink}'
  blueprint-detail-number:
    textColor: '{colors.light.accent}'
    typography: '{typography.stat}'
  caption:
    backgroundColor: '{colors.light.surface}'
    textColor: '{colors.light.ink-3}'
    typography: '{typography.ui-sm}'
  spine-stage-current:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.accent}'
    rounded: '{rounded.radius-control}'
  spine-resource-current:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.accent}'
    rounded: '{rounded.radius-control}'
    typography: '{typography.ui}'
  spine-settings-current:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink-2}'
    rounded: '{rounded.radius-control}'
    typography: '{typography.ui}'
  chapter-row-current:
    backgroundColor: '{colors.light.accent-soft}'
    textColor: '{colors.light.ink}'
  list-status:
    textColor: '{colors.light.ink-3}'
    typography: '{typography.ui-xs}'
  list-status-active:
    textColor: '{colors.light.accent}'
    typography: '{typography.ui-xs}'
  row-hover:
    backgroundColor: '{colors.light.surface-2}'
    textColor: '{colors.light.ink}'
  button-primary:
    backgroundColor: '{colors.light.accent}'
    textColor: '{colors.light.accent-ink}'
    rounded: '{rounded.radius-control}'
    padding: '{spacing.s-4}'
    typography: '{typography.ui}'
  button-primary-hover:
    backgroundColor: '{colors.light.accent-hover}'
    textColor: '{colors.light.accent-ink}'
  button-primary-active:
    backgroundColor: '{colors.light.accent-press}'
    textColor: '{colors.light.accent-ink}'
  button-secondary:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-control}'
    padding: '{spacing.s-4}'
    typography: '{typography.ui}'
  button-secondary-hover:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
  button-secondary-active:
    backgroundColor: '{colors.light.paper-press}'
    textColor: '{colors.light.ink}'
  button-secondary-selected:
    backgroundColor: '{colors.light.accent-soft}'
    textColor: '{colors.light.ink}'
  button-text:
    textColor: '{colors.light.ink-2}'
    rounded: '{rounded.radius-control}'
    padding: '{spacing.s-3}'
  button-text-hover:
    backgroundColor: '{colors.light.wash}'
    textColor: '{colors.light.ink}'
  button-text-active:
    backgroundColor: '{colors.light.wash-strong}'
    textColor: '{colors.light.ink}'
  button-icon:
    textColor: '{colors.light.ink-2}'
    rounded: '{rounded.radius-control}'
  button-danger:
    textColor: '{colors.light.danger}'
    rounded: '{rounded.radius-sm}'
    padding: '{spacing.s-4}'
  button-danger-hover:
    backgroundColor: '{colors.light.danger-soft}'
    textColor: '{colors.light.danger}'
  button-danger-solid:
    backgroundColor: '{colors.light.danger}'
    textColor: '{colors.light.danger-ink}'
    rounded: '{rounded.radius-sm}'
    padding: '{spacing.s-4}'
  button-danger-solid-hover:
    backgroundColor: '{colors.light.danger-hover}'
    textColor: '{colors.light.danger-ink}'
  button-danger-solid-active:
    backgroundColor: '{colors.light.danger-press}'
    textColor: '{colors.light.danger-ink}'
  button-disabled:
    backgroundColor: '{colors.light.wash}'
    textColor: '{colors.light.ink-3}'
  input:
    backgroundColor: '{colors.light.sunken}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-control}'
    padding: '{spacing.s-3}'
    typography: '{typography.ui}'
  field-label:
    textColor: '{colors.light.ink-2}'
    typography: '{typography.ui-sm}'
  field-error:
    textColor: '{colors.light.danger}'
    typography: '{typography.ui-sm}'
  form-control-paper:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-lg}'
    padding: '{spacing.s-3}'
  segmented-track:
    backgroundColor: '{colors.light.sunken}'
    rounded: '{rounded.radius}'
  segmented-item-selected:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-sm}'
    typography: '{typography.ui-sm}'
  check-on:
    backgroundColor: '{colors.light.accent}'
    textColor: '{colors.light.accent-ink}'
    rounded: '{rounded.radius-sm}'
  switch-off:
    backgroundColor: '{colors.light.rule-strong}'
    rounded: '{rounded.radius-pill}'
  switch-on:
    backgroundColor: '{colors.light.accent}'
    rounded: '{rounded.radius-pill}'
  sheet:
    backgroundColor: '{colors.light.surface}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-panel}'
    padding: '{spacing.s-4}'
    width: '{spacing.sheet-w}'
  sheet-wide:
    width: '{spacing.sheet-w-wide}'
  review-card:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink-2}'
  review-quote:
    textColor: '{colors.light.ink-3}'
  run-output:
    backgroundColor: '{colors.light.sunken}'
    textColor: '{colors.light.ink-2}'
    rounded: '{rounded.radius-lg}'
  run-log:
    backgroundColor: '{colors.light.sunken}'
    textColor: '{colors.light.ink-2}'
    rounded: '{rounded.radius-lg}'
  popover:
    backgroundColor: '{colors.light.layer}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-panel}'
    padding: '{spacing.s-5}'
    width: '340px'
  popover-title:
    textColor: '{colors.light.ink}'
    typography: '{typography.popover-title}'
  menu:
    backgroundColor: '{colors.light.layer}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-panel}'
  menu-item-hover:
    backgroundColor: '{colors.light.wash}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-control}'
  menu-item-danger-hover:
    backgroundColor: '{colors.light.danger-soft}'
    textColor: '{colors.light.danger}'
  dialog:
    backgroundColor: '{colors.light.layer}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-panel}'
    padding: '{spacing.s-6}'
    width: '480px'
  dialog-title:
    textColor: '{colors.light.ink}'
    typography: '{typography.dialog-title}'
  dialog-foot:
    backgroundColor: '{colors.light.surface}'
    padding: '{spacing.s-3}'
  dialog-scrim:
    backgroundColor: '{colors.light.scrim}'
  danger-consequence:
    textColor: '{colors.light.ink}'
    typography: '{typography.ui}'
  danger-recover-line:
    textColor: '{colors.light.danger}'
    typography: '{typography.notice-title}'
  inline-confirm-text:
    textColor: '{colors.light.danger}'
    typography: '{typography.notice-title}'
  notice-title:
    textColor: '{colors.light.ink}'
    typography: '{typography.notice-title}'
  notice-text:
    textColor: '{colors.light.ink-2}'
    typography: '{typography.ui}'
  notice-icon-ok:
    textColor: '{colors.light.ok}'
  notice-icon-warn:
    textColor: '{colors.light.warn}'
  notice-icon-danger:
    textColor: '{colors.light.danger}'
  toast:
    backgroundColor: '{colors.light.layer}'
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-lg}'
    padding: '{spacing.s-3}'
    typography: '{typography.ui}'
    width: '360px'
  toast-text:
    textColor: '{colors.light.ink-2}'
    typography: '{typography.ui}'
  option-card:
    textColor: '{colors.light.ink}'
    rounded: '{rounded.radius-lg}'
    padding: '{spacing.s-3}'
  option-card-selected:
    backgroundColor: '{colors.light.accent-soft}'
    textColor: '{colors.light.ink}'
  option-card-selected-warn:
    backgroundColor: '{colors.light.warn-soft}'
    textColor: '{colors.light.ink}'
  badge-ok:
    backgroundColor: '{colors.light.ok-soft}'
    textColor: '{colors.light.ok}'
    rounded: '{rounded.radius-pill}'
    typography: '{typography.ui-xs}'
  badge-warn:
    backgroundColor: '{colors.light.warn-soft}'
    textColor: '{colors.light.warn}'
    rounded: '{rounded.radius-pill}'
    typography: '{typography.ui-xs}'
  badge-muted:
    backgroundColor: '{colors.light.surface-2}'
    textColor: '{colors.light.ink-3}'
    rounded: '{rounded.radius-pill}'
    typography: '{typography.ui-xs}'
  stat-group:
    backgroundColor: '{colors.light.rule}'
    rounded: '{rounded.radius-lg}'
  stat-cell:
    backgroundColor: '{colors.light.paper}'
    textColor: '{colors.light.ink}'
  stat-value:
    textColor: '{colors.light.ink}'
    typography: '{typography.stat}'
  lifecycle-current:
    textColor: '{colors.light.accent}'
    typography: '{typography.ui-sm}'
  lifecycle-todo:
    textColor: '{colors.light.ink-3}'
  divider:
    backgroundColor: '{colors.light.rule}'
  progress-track:
    backgroundColor: '{colors.light.track}'
  empty-state-icon:
    textColor: '{colors.light.ink-4}'
  diff-added:
    backgroundColor: '{colors.light.ok-soft}'
    textColor: '{colors.light.ok}'
```

YAML 表达不了的精确值：

- `stage-numeral`：设定 44px、蓝图 40px，斜体 `--font-num`，行高 0.8。`blueprint-detail-number` 是蓝图详情的 30px 黛蓝章号。
- `chapter-row-current`：12.5px，600。
- `review-card`：内边距 12px 14px，圆角 12px，`0 0 0 1px var(--rule)`，卡距 10px。
- `review-quote`：衬线，继承卡片字号 13px，行高 1.7，左 2px `--rule-strong`，左内边距 10px，不加引号。**不准复用正文 18px/2.05 排版。**
- `run-log`：`--font-mono` 11.5px，行高 1.8。
- `stat-group`：圆角和 1px 缝属于整组，单格无圆角；单格内边距 12px 16px。
- 按钮 `padding` 是中号左右内边距，小号 `{spacing.s-3}`，大号 `{spacing.s-5}`；高度 28、36、40px。

**按钮** `@src/components/ui/Button.tsx`：

- 主、次、文字、图标、危险描边、危险实心六种；危险实心只在确认这一步。
- **次按钮选中态**（`aria-pressed` 或 `aria-selected`）：`--accent-soft` 底，四边 `--accent`，撤掉渐变与投影，不下沉；`aria-selected` 加 `inset 0 -2px 0 var(--accent)`。对勾不会自动出现，由调用方渲染 `<Check>` 图标，原语 CSS 只负责隐藏其后的功能图标。
- **拆分主按钮**：箭头半边 30px；中间刻痕 1px，上下各留 7px，颜色 `--accent-base` 加 `1px 0 0 var(--hi)`，浅深同式。

**输入框** `.pi-input`：36px；对话框里的短数字或短文本框（收紧）可以 32px，不准更矮。存量：生成蓝图对话框的数字框 30px（`blueprint.css` 的 `.stage-bp-num`），不作为新模板。设定页与设置页用 40px 纸面控件（只限这两页）。旧 `@src/components/ui/Input.tsx` 新界面不准用。

**反馈出口**，从上往下命中第一条就用：

| 判断 | 出口 |
| --- | --- |
| 会永久删除、覆盖或放弃尚未保存的用户输入、创作内容或重要配置 | 居中 `DangerConfirm`：删除章节或作品、清空全部蓝图、删除故事秘密、清空 2 条及以上批注（改进）、放弃未保存的设置、知识库或工作区修改 |
| 局部区域里的小清理，不碰创作内容 | 就地 `InlineConfirm`：清空运行日志、放弃单条恢复候选 |
| 某个字段的输入不满足要求 | 字段下方的报错（先于下一条判断，字段问题不进 `Notice`） |
| 状态会持续成立，直到作者处理 | 内容流里的 `Notice`：正文改动导致核查或批注失效、审稿合并后复验未完成、蓝图改动导致后续章节待重核 |
| 一次性事件已经发生 | 右下角 `Toast`：已复制、已保存副本、日志已清空、一次性操作失败（原内容保留） |

- **`InlineConfirm`** `@src/components/ui/InlineConfirm.tsx`（基准）：
  - 两种位置：条目级动作原地替换该条目的按钮行，并占满一行（运行侧页恢复候选）；区块级清理插在区块标题行下方，与标题、内容各隔 10px，确认期间禁用原触发按钮（运行诊断的清空日志）。
  - 审稿与核查侧页的底栏**绝对禁止**出现清理确认，也不准覆盖底栏的说明和计数。「底栏本身就是该动作操作区时可在按钮位替换」的例外不适用于这两种侧页。
  - 结构：`role="group"`，后果句、文字按钮「取消」、危险描边确认三者直接并列，`gap: 8px 12px`；后果句 `flex: 1 1 12em; min-width: 0`。焦点先落「取消」，Esc 取消并把焦点还给触发按钮。
  - 无白底、边框、投影、上下横线。
- **`Notice`** `@src/components/ui/Notice.tsx`（基准）：无底色、无边框、无圆角、无左色条、无上下横线。动作是小号次按钮，排在文字下方左对齐。可以出现在页面流、侧页内容流，以及架构分节卡、运行任务卡这类所属内容容器的正常文档流里。禁止的是为 `Notice` 单独套装饰外框，或把页面级提示塞进无关卡片。
- **`Toast`** `@src/components/ui/ToastStack.tsx`：
  - 卡片 360px（最宽为窗口宽减 40px），圆角 10px，内边距 12px 8px 12px 12px；三列 `16px minmax(0, 1fr) auto`，列距 12px，行距 8px；图标槽 16×24px；文字区 `padding-top: 3px; gap: 2px`；动作行跨第 2 列到末列；关闭按钮 28×28px。字排见 Typography。
  - 栈（基准）：独立宿主挂在 `document.body` 下，`right: 20px; bottom: 48px`，卡距 8px，新的在下，悬停整栈暂停计时。
  - 侧页打开时（改进）：**不准横向左移进正文区**。保持右下角锚点，`bottom: max(var(--s-12), var(--toast-safe-bottom, 0px))`。`--toast-safe-bottom` 由外壳按实际可见的侧页底栏和受保护操作区算：窗口高度减受保护区顶部坐标，再加 12px；写到提示宿主上，侧页关闭、宽度变化、切换标签和窗口缩放时更新或清除。

**对话框**：所有类型共用 `--layer` 主体、`--surface` 底栏、底栏 1px `--rule` 顶边、14px 圆角、`--shadow-dialog`、统一遮罩和 20px 衬线 600 标题。最宽为窗口减 48px（基准）。高度随内容，不准按截图视口比例反推缩小。新代码（收紧）一律最高为窗口减 96px，只滚正文、标题与底栏保持可见；存量例外是整体滚动：`ArchitectureConfirmDialog.tsx` 第 44 行 `maxHeight: 90vh`、`ExportDialog.tsx` 第 112 行 `maxHeight: none`，不作为新模板。导入对话框现已使用 `InkDialog`。

| 组件 | 用途 | 右上角 × | 说明文字 |
| --- | --- | --- | --- |
| `DangerConfirm` `@src/components/ui/DangerConfirm.tsx` | 有明确后果与可恢复性的危险操作 | 无 | 18px 八角标记；正文左缩进 54px；墨色后果句加独立朱色衬线不可恢复句；**取消是次按钮**，确认危险实心 |
| `InkPrompt` danger（`confirm({ danger: true })`） | 命令式危险确认 | 无 | 八角标记；一段墨色消息，无独立不可恢复句；焦点先落取消 |
| `InkDialog` | 业务表单、批量创作 | 无 | 描述放正文 `.pi-dialog-text`，13px `--ink-2` |
| `DialogContent` `@src/components/ui/Dialog.tsx` | 通用可关闭对话框 | 有，距上右 16px，28px 图标按钮 | 副标题 `.pi-dialog-sub`，12px `--ink-2` |

宽度按布局登记（收紧）：480px 危险确认、短消息、单列表单（默认；导出与导入小说第二步同为 480px）；580px 双列选项、复杂多字段表单（批量创作、生成蓝图、导入小说第一步，见 `import-dialog.css`）；640px 多区块高密度生成表单（生成架构）。存量例外：旧架构确认最宽 460px，不作为新模板。弹层 340px，写作弹层 360px。

**单选**：2 到 4 个短词用分段切换（行内宽度）；每项带说明用选项卡片（两列栅格，格距 8px）。选项卡片保留真实 `input[type=radio]` 单选圆点，圆点与文字隔 8px；未选 1px `--rule-strong`；选中 1.5px 黛蓝圈加 `--accent-soft`；只有跳过作者确认的那一项在选中时换 1.5px `--warn` 加 `--warn-soft`。参考 `@src/components/stage/blueprint/BatchWriteDialog.tsx`。

**勾选与开关** `@src/components/ui/Check.tsx`：勾选框 16px，勾 11px、`--accent-ink`、线宽 3；开关 32×18px；禁用撤掉颜色。

## Do's and Don'ts

- **要** 改界面前用 `git show v1.5.6:<路径>` 对照同类老模块；遇到「改进」项时以本页为准，不照抄旧源码。
- **要** 只用登记过的令牌与混色比例；每层最多一个主按钮；危险操作与主操作外形不同。
- **要** 先判断状态是否持续成立：持续的进 `Notice`，一次性的才用 `Toast`。
- **要** 保持字段报错的朱色文字。
- **要** 在 1440×900 主视口下截浅、深两张，再截一张窄宽度。
- **不要** 给 `Notice` 或 `InlineConfirm` 套框、底色、投影或横线；审稿与核查侧页底栏里绝不出现 `InlineConfirm`。
- **不要** 让通知左移进正文阅读区，也不要让它盖住侧页底栏或任何可操作控件。
- **不要** 给新列表状态字配绿、橙、朱色或彩色圆点。
- **不要** 在作品资料、设置、书房页用罗马数字；新代码章号不补零；不要在正文两档字号之间插值。
- **不要** 给 `DangerConfirm`、`InkPrompt`、`InkDialog` 加右上角 ×。
- **不要** 在深色危险实心按钮或深色勾选框上用白字白勾。
- **不要** 写 Tailwind 彩色色阶、通用阴影类或组件库默认外观；不要自造圆角、字号、混色比例和对话框宽度。
- **不要** 用 `scale()` 做进场、用透明度表示禁用、给菜单加进场。
- **不要** 用第二种强调色；不要用 emoji、文字符号或手画 SVG 当图标；不要替换品牌印。
- **不要** 在创作界面显示原始 JSON、内部枚举值、字节单位或实现术语。
