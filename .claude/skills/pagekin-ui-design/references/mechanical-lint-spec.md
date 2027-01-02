# 机检规则清单（规划稿与现行实施状态）

本文件为机检规则规划稿及现有实施状态说明。同一个跑偏被指出两次以上，就写成脚本，不再只写说明。本文件给每条规则的检测边界、存量处理和落地阶段，其中已落地的规则以现行脚本与基线为准，其余供后续阶段实现。说明和规则并存：`DESIGN.md` 负责让模型生成前就知道规则，脚本负责验证结果，**不要因为有了脚本就删掉 `DESIGN.md` 的说明**。

除下文注明的现行基线外，存量计数来自对 `v1.5.6` 源码的历史静态扫描（2026-12），扫描范围见下节。「真实违规」是规则命中了确实不合规范的存量；「误报」是命中了合法实现；「漏报」是存在违规却检测不到。较长的正则放在各节表格下方的代码块里，表格只写编号。

## 目录

- 现有门禁与新脚本
- 第零项：技能完整性
- 颜色 C1 到 C6
- 盒子与线 B1 到 B6
- 尺寸 S1 到 S7
- 动效 M1 到 M4
- 组件 U1 到 U8
- 文案 T1 到 T5
- 浏览器验收矩阵 V1 到 V15
- 落地阶段

## 现有门禁与新脚本

- `pnpm run lint` 串联 `eslint`、`scripts/check-color-literals.mjs`、`scripts/brand/paper-ink-tokens.mjs --check`、`scripts/check-test-determinism.mjs`；另有 `scripts/check-comments.mjs`、`scripts/check-i18n-coverage.mjs`。
- `check-color-literals.mjs` 只扫 `src/components` 与 `src/styles/paper-ink`。
- `check-i18n-coverage.mjs` 的 30 字检查只覆盖登记的报错目录与可识别的报错语境。
- 拟议新增 `scripts/check-paper-ink-drift.mjs`（规划脚本，尚未接入当前 `pnpm run lint`）。规划扫描 `src/**/*.{css,tsx,ts}`，排除 `**/__tests__/**`、`*.test.*`、`*.browser.*`、`*.stories.*` 与 `tokens.css`。CSS 先去注释，按声明块分析；TSX 用 AST，不用正则匹配 JSX。
- 存量进基线文件，规则只许基线减少，做法参考 `scripts/check-baseline-shrink.mjs`。
- 每条规则配一条从真实历史提交取来的反例测试，证明会失败；再配一条合法正例，证明不误报。

## 第零项：技能完整性

`.gitignore` 第 50 行忽略了 `/.claude/`，`.claude/skills/verify/` 是强制加入的。

- **K0**：检查 `.claude/skills/pagekin-ui-design/SKILL.md` 与五份 `references/*.md` 都在 `git ls-files` 里，`SKILL.md` 内的相对链接都能解析，`DESIGN.md` 指向技能入口的链接存在。放进 `paper-ink-tokens.mjs --check` 或新脚本。阶段一。

## 颜色 C1 到 C6

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| C1 | 禁 Tailwind 彩色色阶 | 现行实现已落地于 `scripts/check-color-literals.mjs`（经 `pnpm run lint` 与 `scripts/check-baseline-shrink.mjs` 执行），实际扫描 `src/components` 与 `src/styles/paper-ink`；下方正则 C1 为规划扩展参考（含变体前缀 `hover:`、`dark:` 与 `cn()`、`clsx()` 里的字符串） | 当前基线 20 项：`ArchitectureConfirmDialog.tsx` 6、`ExportDialog.tsx` 2、`ArchFileViewer.tsx` 4、`PromptSettings.tsx` 8（`v1.5.6` 历史扫描为 24 项，含已清零的 `ModelForm.tsx` 4 项） | 已落地（基础范围） |
| C2 | 禁颜色字面量 | 现有规则扩大到 `src/index.css` 与全部渲染端 CSS；补 `oklch()`、`oklab()`、`lab()`、`lch()`、`hwb()`、Tailwind 任意色、SVG 静态 `fill` 与 `stroke`、绕过令牌的局部颜色变量 | `src/index.css` 62 处，进基线。保留 `transparent`、`currentColor`、`DESIGN.md` 登记的令牌混色 | 二 |
| C3 | 语义淡底只在登记位置 | 背景声明的值含语义淡底令牌（正则 C3），且所在选择器不在白名单；TSX 同查对应的任意值类 | 白名单按组件身份登记，见下方「C3 白名单」 | 三 |
| C4 | 新列表状态字不用语义色 | 选择器名含状态类词（正则 C4）且 `color` 取 `--ok`、`--warn`、`--danger` | 登记：`.stage-bp-plan-status[data-status=final]`、`.run-badge`、`.stage-ch-issue-tag`、`.stage-ch-issue-status`、`.run-log-level`、`.stage-chapter-status`、`.arch-badge`（`architecture.css` 第 142 到 149 行） | 三 |
| C5 | 禁旧主题分支 | `.dark` 选择器、`--color-*-rgb` 变量 | `src/index.css` 第 17、100、188、192、276 行，旧主题桥进基线；新增即失败 | 二 |
| C6 | 未登记的混色与彩色装饰投影 | `color-mix(` 的令牌组合与比例不在 `DESIGN.md` 混色表；`box-shadow` 的某一层**带模糊半径或偏移**且颜色取语义或强调令牌；`backdrop-filter`；Tailwind 通用阴影类 | 零模糊零偏移的 `0 0 0 Npx` 选中描边环不算投影：选项卡片选中（`blueprint.css` 第 588 到 595 行）、主题选项选中（`stage-settings.css` 第 280 到 283 行）、书封选中（`stage-library.css` 第 225 到 230 行，含已登记的 `inset 6px 0 0 color-mix(in srgb, var(--cover-ink) 10%, transparent)` 书脊压痕）、`--focus-ring`。主按钮 `--lift-accent` 登记为唯一带模糊的强调色投影 | 三 |

```text
C1  \b(bg|text|border|ring|outline|from|via|to|fill|stroke|divide|placeholder|shadow)-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}(\/\d+)?\b
C3  CSS: var\(--(ok|warn|danger|accent)-soft\)     TSX: bg-\[var\(--(ok|warn|danger|accent)-soft\)\]
C4  选择器名包含 status、state、phase、badge、tag 之一
C6  Tailwind 阴影类：shadow-(sm|md|lg|xl|2xl)
```

C3 白名单：`.pi-btn--secondary` 的 `aria-pressed` 与 `aria-selected` 态；`.pi-btn--danger` 悬停与按下；`.pi-menu-item[data-tone=danger]` 悬停与焦点；选项卡片选中；合并选中侧；查找匹配；徽章类；章节当前行；正文人物标签；运行胶囊展开；知识库选中行；差异高亮；`.stage-set-required[data-missing]`。

## 盒子与线 B1 到 B6

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| B1 | `Notice` 与 `InlineConfirm` 不带盒子 | 选择器的**最后一个复合选择器**是 `.pi-notice` 或 `.pi-inline-confirm`（不含后代按钮），声明里出现非重置的 `border`、`background`、`box-shadow`、`outline`、`border-radius` | 允许 `border: 0`、`background: none`、`transparent`、`:focus-visible` 的焦点环。`primitives.css` 只豁免原定义块。当前零命中 | 三 |
| B2 | `Notice` 不单独套装饰框 | TSX AST：找渲染 `Notice` 的元素，向上追到最近的带 className 祖先；该祖先**只包着这一个 `Notice`** 且带边框、底色或投影类时判违规 | 架构分节卡、运行任务卡里的 `Notice` 合法（它们还有别的内容）。经子组件间接渲染时要跟到组件定义 | 三 |
| B3 | 内容卡描边写成投影 | 先识别组件身份：选择器名表明是内容容器（card、item、section、panel）；再查 `1px solid` 的 `--rule` 或 `--rule-strong` 边框与纸面底同块 | 只靠「边框加背景」会误报 `stage-forms.css` 纸面控件、`stage-library.css` 入口卡、`stage-settings.css` 主题选项（16 个候选里多数合法） | 三 |
| B4 | 卡里不套描边盒 | 需要结构信息：在 TSX 里判断一个 `--surface` 底加 `--rule` 边的元素是否位于纸面卡片内 | 单个声明块判断不了嵌套。`plot.css` 第 167、340、410、523 行和 `src/index.css` 第 281 行是候选，逐个人工判定后进基线 | 三 |
| B5 | `--danger-line` 只给字段报错 | `border` 含 `var(--danger-line)`，选择器不指向输入、下拉、字段或篇幅框 | 1 处存量：`knowledge.css` 第 123 到 132 行危险区 | 二 |
| B6 | 分隔线只用 `--rule` | 上下边框取 `1px solid var(--rule-strong)` 且元素是分隔用途 | 1 处存量：`src/index.css` 第 229 到 236 行搜索面板。纸面控件、版本切换、选项卡片的边框不是分隔线 | 二 |

## 尺寸 S1 到 S7

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| S1 | 对话框宽高登记 | CSS 只查对话框**根节点**：`.pi-dialog` 本身、`.pi-dialog:has(...)`、`.stage-dialog:has(...)`；分别处理 `width`、`max-width`、`min-width`、`max-height`。TSX AST 查 `DialogContent`、`InkDialog` 根的 `style` 与 className。宽度允许 480、580、640px；新代码最高 `calc(100vh - 96px)` 且只滚正文 | 不能按「选择器含 pi-dialog」：`.pi-dialog-mark` 与其 svg 的 18px 会误报。`max-width: calc(100vw - 48px)` 合法。存量进基线：`ArchitectureConfirmDialog.tsx` 第 42 行（最宽 460、`maxHeight: 90vh`）、`ExportDialog.tsx` 第 105 行（`maxHeight: none`）、`ImportNovelDialog.tsx` 第 539 行（最宽 560、`maxHeight: none`），三者都是整体滚动 | 二 |
| S2 | 弹层与侧页宽度登记 | `.pi-popover` 340px，`.stage-write-pop` 360px，选区预览 360px；侧页只准 `var(--sheet-w)`、`var(--sheet-w-wide)` 及登记表达式 | 合法表达式：`clamp(var(--sheet-w), 100cqw - var(--content-min-w), var(--sheet-w-wide))`、`min(var(--sheet-w), 40cqw)`、侧页槽内的 `width: 100%` | 三 |
| S3 | 字号登记 | CSS `font-size` 与 `font` 简写里的 px 值，不在 9 级与 18 且不在登记例外表；TSX 的任意字号类与 Tailwind 字号类 | 例外按**选择器**登记：章节头 64、48、38、40、30；设定 44；蓝图 40、28、30；设置 28、22；书房 40；侧页标题 15；流程脊 14.5、11.5、10.5；各处 12.5、13.5、11.5；设定大纲 20。TSX 约 181 个候选，进基线 | 二 |
| S4 | 圆角登记 | `border-radius` 的 px 值不在 4、6、7、9、10、11、12、14 且不是令牌或 `50%` | 误报要排除：加载墨线 2px、生命线 3px、键帽 5px、顶栏作品名与目标按钮 8px、书封不对称圆角、页签上圆角、`inherit`。15 个候选，逐个登记 | 二 |
| S5 | 输入框最矮 32px | 只查真正的文本输入：排除勾选、单选、隐藏类型的 `input`、`textarea`、`.pi-input` 及其变体的 `height`；32px 只准用在对话框里的短数字或短文本框 | 存量：`blueprint.css` 第 532 到 535 行 `.stage-bp-num` 30px，由 `GenerateBlueprintsDialog.tsx` 第 93、104、111 行使用，进基线。不算输入框：隐藏勾选输入 1px、人物新增芯片 28px、角色下拉 26px、设定篇幅数字框 28px | 二 |
| S6 | 罗马数字只在两处 | TSX 纯文本节点精确等于 i、ii、iii、iv、v、vi 之一（不限 className），所在文件不是 `StageSetup.tsx`、`StageBlueprint.tsx` | 当前零违规；要能抓到写在任意 eyebrow 类里的 `iv` | 一 |
| S7 | 新代码章号不补零 | `padStart(2, '0')` 的接收变量或表达式名含 chapter、number、no 且结果进 JSX | 1 处存量：`StageHistory.tsx` 第 203 行。时间、哈希、序号格式化不算 | 二 |

## 动效 M1 到 M4

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| M1 | 进场不缩放 | `@keyframes` 与 `@starting-style` 内的 `scale(`、`scale3d(`、独立 `scale:` 属性；TSX 内联 `transform` 与 `scale`；Tailwind `scale-*` 用在进场类；动画库 `initial` 含 `scale` | `scaleX(` 与 `scaleY(` 是进度，不算。图标按钮 `:active` 的 0.96 不在关键帧里，不命中。当前零命中 | 一 |
| M2 | 菜单无进场 | 菜单根节点（`.pi-menu` 本身）的 `animation` 不为 `none` | 当前零命中 | 一 |
| M3 | 禁用不用透明度 | CSS 禁用态块（`:disabled`、`[aria-disabled]`、`[disabled]`）里的 `opacity`；TSX 的 `disabled:opacity-*` | 漏报已知：`RelationshipGraph.tsx` 第 355、357 行，旧 `Input.tsx` 第 28 行，进基线 | 二 |
| M4 | 循环动画白名单 | `animation` 与 `animation-iteration-count` 里的 `infinite`；Tailwind `animate-spin`、`animate-pulse`、`animate-bounce` | 4 个候选：`plot.css` 第 155 行、`stage-library.css` 第 579 行（更新旋转）、`star-prompt.css` 第 102 行（星标，存量）、`primitives.css` 加载墨线。白名单按选择器登记 | 三 |

## 组件 U1 到 U8

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| U1 | 只有一个按钮组件 | TSX 里带 className 的原生 `<button>` | 保守扫描 27 个白名单外候选（`StageKnowledge.tsx` 第 123 行、`StageHistory.tsx` 第 198 行、`CodeMirrorEditor.tsx` 第 755 行等）。外壳与列表行按钮登记白名单，其余进基线 | 三 |
| U2 | 新代码不用旧 `Input.tsx` | 解析 import 来源（含别名与相对路径） | 按上述扫描范围（已排除 `*.stories.*`）实测 **5 处**业务调用，进基线 | 二 |
| U3 | 分段控件不竖排 | `.pi-seg` 根节点的 `flex-direction: column` | `knowledge.css` 第 58 到 65 行是 `flex-wrap` 自然换行，不算。当前零命中 | 一 |
| U4 | 主按钮不拉满 | TSX AST：`Button` 的 `variant` 解析为 `primary`（含常量与三元表达式），且 className 含 `flex-1`、`w-full` 或 `grow`；CSS 里指向主按钮的 `flex: 1` 或 `width: 100%` | 存量 `ModelForm.tsx` 第 654 到 657 行。登记：书房概览卡、运行侧页确认按钮（`run-sheet.css` 第 389 到 391 行）。`RunCard.tsx` 第 128 行用动态 variant，要能解析 | 三 |
| U5 | 一层一个主按钮 | 不做静态检测：互斥分支和独立对话框会让按文件计数失真（`StageKnowledge.tsx` 第 154、164、323 行）。由 V 矩阵在浏览器里按可见交互层计数 | — | 人工加四 |
| U6 | 通知不常驻 | `duration: 0`，以及 `toast.xxx(msg, 0)` 第二个参数为 0 | 出错通知合法。受控生命周期例外逐个登记：`project-store.ts` 第 77 到 83 行（任务进行期间的提示，任务结束即关闭）。`UpdateNotifier.tsx` 第 37 到 45 行是存量违规，进基线 | 三 |
| U7 | 危险确认取消是次按钮 | 组件测试断言 `DangerConfirm` 的取消带 `pi-btn--secondary`，且没有 × | — | 一 |
| U8 | 通知不遮挡受保护区 | 并入 V10 到 V12 | `v1.5.6` 本身不通过，修复后验收 | 四 |

## 文案 T1 到 T5

| 编号 | 规则 | 检测边界 | 存量与误报 | 阶段 |
| --- | --- | --- | --- | --- |
| T1 | JSON 不落进界面 | AST：`JSON.stringify(` 的结果作为 JSX 子节点、文本属性（`title`、`aria-label`、`placeholder`）或 `text(` 参数 | `key={JSON.stringify(session)}`（`CharacterCardImportButton.tsx` 第 71 行）这类非展示属性不算；诊断 `<pre>` 与 `<details>` 内不算 | 三 |
| T2 | 禁实现术语 | 中文消息值匹配正则 T2 | 按语境分：创作界面严格；模型设置「最大输出 Tokens」相关、诊断页、折叠区放宽。真实命中：`ImportNovelDialog.tsx` 第 403、555、786 行，`ReviewSheet.tsx` 第 209 行。进基线 | 三 |
| T3 | 禁字节单位 | 格式化函数输出 KiB、MiB、GiB，以及文案里直写的字节单位（正则 T3） | 真实命中：`SkillSettings.tsx` 第 57、99、372 到 374 行 | 三 |
| T4 | 禁枚举值直出 | 建立「内部值到人话」映射表，检查 JSX 插值是否直接输出 `metadata.language` 这类已知原始字段 | `SkillSettings.tsx` 第 144、481 行。辅助审查，人工判定 | 人工 |
| T5 | 弹窗按钮带省略号 | 关联点击处理：`onClick` 打开对话框（`set*Open(true)`、`openInkPrompt`、`confirm(`）的 `Button` 文案不以「…」结尾 | 存量：`StageBlueprint.tsx` 第 117 到 119、163 到 165 行。辅助审查 | 人工 |

```text
T2  /不可变|权威|快照|语料|向量|Embedding|LanceDB|FTS|BM25|MCP|query|YAML|hook|请求批次|工作流未完成/
T3  \d+(\.\d+)?\s?(KiB|MiB|GiB|B)\b
```

## 浏览器验收矩阵 V1 到 V15

主比较视口统一 1440×900，另加 1024×900 与 960×600 两个窄视口。浅深两套各跑一遍。用 `.claude/skills/verify/SKILL.md` 的隔离环境与 Playwright 读取实际矩形和 computed style。

| 编号 | 验证内容 | 通过标准 |
| --- | --- | --- |
| V1 | 危险确认标准尺寸 | 1440×900 下宽 480px，水平垂直居中 |
| V2 | 危险确认窄窗口 | 960×600 下仍宽 480px，无溢出 |
| V3 | 表单对话框 | 580px，最高窗口减 96px，只滚正文，标题与底栏始终可见 |
| V4 | 关闭按钮 | `DangerConfirm`、`InkPrompt`、`InkDialog` 均无 × |
| V5 | 字体 | 标题、后果句、不可恢复句、通知、表单标签的字族、字号、字重、行高、字距与 `DESIGN.md` 一致 |
| V6 | 深色危险按钮与勾选框 | 危险实心 `#F08A7E` 底 `#111113` 字；勾选框勾为 `#111113` |
| V7 | 审稿侧页底栏 | 编辑态左说明、右计数；只读不显示；任何时候底栏里都没有清理确认 |
| V8 | 就地确认 | 分两例验证。条目级：确认出现在原按钮行的位置，原按钮行消失，确认占满一行。区块级：确认插在区块标题行下方，与标题、后续内容的间距都是 10px，触发按钮在确认期间禁用。两例都要：取消先获焦点；Esc 取消并把焦点还给触发按钮；`role="group"` |
| V9 | 持续状态 | 过期或待复验状态用 `Notice`；关闭再打开侧页后仍在 |
| V10 | 通知无侧页 | `right: 20px`、`bottom: 48px` |
| V11 | 通知有侧页 | 通知矩形不与正文可见文字、编辑光标、侧页底栏、侧页内任何按钮相交；与底栏至少隔 12px；右边距仍是 20px |
| V12 | 多条通知 | 长消息、带两个动作的通知、多条堆叠都满足 V11；窄视口下不溢出 |
| V13 | 正文窄容器 | 打开 380px 侧页后命中 48px 章号、30px 章名、36/32/64px 留白 |
| V14 | 双主题等价 | 浅深两套几何位置一致，颜色取各自令牌 |
| V15 | 真实外壳 | 品牌印、顶栏顺序与收缩、流程脊当前态（含设置行 `--ink-2`、父级正文同时当前）、标签条菜单与 `v1.5.6` 一致 |

另加两项组合检查：可见主按钮数量（按页面、侧页、弹层、对话框分层计数，排除隐藏和拆分按钮第二半）；键盘焦点（分段控件只有一个 Tab 停靠点，侧页开关时焦点正确转移，图标按钮有可访问名称）。

## 落地阶段

| 阶段 | 规则 | 说明 |
| --- | --- | --- |
| 一：局部可确定，零存量 | K0、U7、U3、M2、M1（含 `scaleX` 豁免）、S6 | 可以直接阻断 |
| 二：存量基线 | C1、C2、C5、U2、S1（只查根节点）、S3、S4、S5、S7、M3、B5、B6 | 存量进基线，只许减少 |
| 三：组件语义检查 | C3、C4、C6、B1 到 B4、S2、U1、U4、U6、M4、T1 到 T3 | 需要白名单按组件身份登记和 AST |
| 四：浏览器行为 | V1 到 V15、U8、主按钮可见数量、键盘焦点 | 用 verify 技能的隔离环境 |
| 人工审查辅助 | U5、T4、T5 | 写进 PR 审查清单，不假装自动化 |
