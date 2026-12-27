# 控件配方

本文件把 `v1.5.6` 原语整理成可复用的规则。**下面的 CSS 片段是视觉说明，不是完整实现**：真实原语在 `git show v1.5.6:src/styles/paper-ink/primitives.css`，新界面直接用组件（`Button`、`Check`、`SegmentedControl`、`Menu`）和原语类（`.pi-btn`、`.pi-input`、`.pi-field`），不要把片段抄成新样式。混色比例与主次按钮、输入框材质见 `DESIGN.md`，这里不重复。除标注外都是基准。

## 目录

- 按钮：尺寸与实现要点
- 文字、图标、危险按钮
- 切换按钮
- 拆分主按钮
- 禁用与加载
- 输入框与字段
- 芯片与徽章
- 分段切换
- 选项卡片
- 下划线页签
- 勾选与开关
- 折叠 details
- 对比度速查

## 按钮：尺寸与实现要点

| 尺寸 | 高 | 内边距 | 字号 | 圆角 | 图标间距 | 图标 | 图标按钮 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| sm | 28px | 0 12px | 12px | 6px（危险按钮 4px） | 6px | 14px | 28×28，图标 14px |
| md | 36px | 0 16px | 13px | 9px（危险按钮 4px） | 7px | 15px | 36×36，图标 16px |
| lg | 40px | 0 20px | 14px | 10px（危险按钮 4px） | 8px | 16px | 40×40，图标 18px |

- 字：无衬线 500（主按钮与危险实心 600），行高 1，字距 .05em（英文 .01em），不换行，等宽数字。带文字的按钮首个图标左移 2px。
- **危险按钮的 4px 圆角优先于尺寸圆角**：原语里 `.pi-btn--danger` 与 `.pi-btn--danger-solid` 重设了 `--pi-radius`，小号危险按钮也是 4px。
- **投影由两个变量合成**：`box-shadow: var(--pi-ring), var(--pi-shadow)`。`--pi-ring` 只在 `:focus-visible` 时等于 `--focus-ring`，`--pi-shadow` 是材质。两者各自变化，互不覆盖。自己写一条 `box-shadow` 会把焦点环吃掉。
- **过渡逐项写**：背景色、边框色、文字色、`box-shadow`、`transform`，以及用 `@property` 注册成颜色的渐变端点 `--pi-top`、`--pi-foot`，每项都是 140ms `--ease`。聚焦期间把 `box-shadow` 移出过渡列表，焦点环立即出现。只写一个 `transition: a, b, c 140ms` 只有最后一项有时长，是错的。

## 文字、图标、危险按钮

- 文字按钮：内边距 0 12px，`--ink-2`；悬停 `--wash` 底、`--ink` 字；按下 `--wash-strong` 加 `inset 0 1px 2px var(--sink)`。
- 图标按钮：正方形，无内边距，`--ink-2`；悬停与按下同文字按钮；按下另缩到 0.96；必须有 `aria-label`。
- 危险描边：`--danger` 字，描边 `--danger-edge`；悬停与按下 `--danger-soft` 底、`--danger` 边；按下只出 `inset 0 1px 2px var(--sink)`。不受光、不投影、不下沉。
- 危险实心：`--danger` 底、`--danger-ink` 字、`--danger-press` 边，600；悬停 `--danger-hover`；按下 `--danger-press` 加内凹。深色是 `#F08A7E` 底配 `#111113` 字，不准用白字。

## 切换按钮

次按钮带 `aria-pressed="true"` 或 `aria-selected="true"` 时：

- `--accent-soft` 底，四边 `--accent` 边线（不是 `--accent-line`），撤掉渐变与投影，不下沉；图标转 `--accent`。
- `aria-selected` 另加 `inset 0 -2px 0 var(--accent)` 底边线（页签式）。
- **对勾不会自动出现**。`Button` 只透传属性，调用方在选中时渲染对勾图标；注意原语 CSS（`primitives.css` 第 71 到 77 行）**只在 `aria-pressed="true"` 时**自动隐藏对勾后面的功能图标，`aria-selected="true"` 不会隐藏功能图标，调用方须自行切换图标避免出现双图标：

```tsx
<Button variant="secondary" aria-pressed={on} onClick={toggle}>
  {on && <Check size={15} aria-hidden />}
  <BookOpen size={15} aria-hidden />
  {label}
</Button>
```

这里的 `Check` 是 lucide 图标，不是 `ui/Check` 勾选组件。参考 `ImportNovelDialog.tsx` 的用法。

## 拆分主按钮

- 一组主按钮加 30px 箭头半边（小号 26px、大号 34px）。投影挂在组上：`0 1px 1px var(--lift), 0 5px 11px -5px var(--lift-accent)`；两半只各自受光。
- 刻痕：箭头半边左侧 1px，上下各留 7px（小号 5px），颜色 `--accent-base` 加 `1px 0 0 var(--hi)`，浅深同式。深色的 `--accent-base` 是黛蓝混 48% 外框，在浅蓝底上自然显出深线。
- 箭头展开时旋转 180 度。主体禁用时：组去投影；箭头半边 `--wash` 底、`--ink-2` 字；刻痕 `--edge`、无高光；箭头仍可打开。
- 箭头半边不能带 `aria-busy`，加载墨线和刻痕都用 `::before`。

## 禁用与加载

- 禁用：`--wash` 底，`--ink-3` 字，撤掉渐变、边线、投影和位移；文字按钮与图标按钮禁用时透明底。不用透明度。
- 加载：调用方同时给 `disabled` 与 `aria-busy="true"`，外观与悬停都不变；底沿左右各留 12px 画 2px 线：一条 24% 透明度的底线，加一段墨线 1.2 秒画过去再淡出（`scaleX`，这是进度，不算缩放进场）。文案改进行时，例如「保存中…」。

## 输入框与字段

- `.pi-input` 36px，材质见 `DESIGN.md`；悬停边线 `--edge-strong`；禁用 `--wash` 底、无边无内凹；占位 `--ink-3`。输入文字 13px，在对话框里继承行高 1.6。
- **紧凑档 32px（收紧）**：只给对话框里的短数字或短文本框，例如生成架构对话框的章节范围框 72×32px。卡片和侧页里一律 36px。不准做 28px 输入框加 11px 标签的压缩表单。
- 存量的矮控件：生成蓝图对话框的 30px 数字框（`blueprint.css` 第 532 到 535 行 `.stage-bp-num`，`GenerateBlueprintsDialog.tsx` 第 93、104、111 行）是输入框存量，不作模板；蓝图人物新增芯片 28px、蓝图角色下拉 26px、设定篇幅框内的 28px 透明数字框不算输入框。
- 多行：同材质，内边距 8px 12px，行高 1.7，只能纵向拉伸。
- `.pi-field`：纵向，间距 7px；标签 12px **400** `--ink-2`；可选说明 `<em>` 正体 `--ink-3`。设定页标签（`stage-setup.css` 第 76 到 80 行 `.stage-setup-label`）和蓝图详情页的字段标签是单独的 500，别处不要用。
- 报错：字段下方一句 12px `--danger` 文字，用 `aria-describedby` 关联；控件边线 `--danger-line`。边线不能单独表达错误。
- 设定、设置两页的纸面控件：40px，纸面底，1px `--rule-strong`，圆角 10px，13.5px，聚焦 `--focus-ring`。

## 芯片与徽章

三种，不要混用规格：

| 控件 | 规格 | 出处 |
| --- | --- | --- |
| 可编辑人物胶囊 | 28px 高，内边距 0 2px 0 10px，`--paper` 底，`0 0 0 1px var(--rule-strong)`；删除钮 22px 圆形图标按钮。新增入口是最窄 10em 的 28px 虚线胶囊，聚焦变实线 `--accent` | `blueprint.css` |
| 只读人物标签 | `--accent-soft` 底，`--accent` 字，12px，内边距 1px 8px，胶囊圆角 | `chapter.css` 正文蓝图 |
| 状态徽章 | 11px 500 胶囊，内边距 3px 9px，左侧 5px 圆点；完成 `--ok-soft`，提醒 `--warn-soft`，未开始 `--surface-2` 无圆点 | `architecture.css` |

徽章不要方角，不要 `--warn` 或 `--danger` 实线边。

## 分段切换

- 轨道 `--sunken`，内边距 2px，圆角 6px，`display: inline-flex`（行内宽度，不拉满）。
- 选项 26px 高，内边距 0 12px，圆角 4px，12px `--ink-2`；选中纸面底、`--ink`、500、`--shadow-seg`。
- 只用于 2 到 4 个、每项一两个词的互斥选项；不竖排，不当列表用。要带说明用选项卡片，要切换内容用页签。
- 键盘：整组只有选中项可聚焦，方向键、Home、End 切换。

## 选项卡片

出处：`BatchWriteDialog.tsx`、`blueprint.css` 的 `.stage-bp-modes` 与 `.stage-bp-mode`

- 两列栅格，格距 8px。不排三列，不竖排通栏。
- 卡片：`<label>` 包着**真实的** `input[type=radio]`（`accent-color: var(--accent)`），单选圆点与文字间距 8px，顶部对齐；内边距 12px，圆角 10px。
- 未选：`0 0 0 1px var(--rule-strong)`。选中：`0 0 0 1.5px var(--accent)` 加 `--accent-soft` 底。
- 跳过作者确认的那一项选中时：`0 0 0 1.5px var(--warn)` 加 `--warn-soft` 底；未选时与其他项相同；标题旁不加三角图标。
- 标题 13px 600 `--ink`；说明 12px `--ink-2`，上空 2px。
- 不要用 `role="radio"` 的 div 代替，键盘行为会缺。
- 色样选择（封面配色）不套选项卡片：24px 圆形色样，选中外加 2px 面板色间隙和 2px 黛蓝圈。

## 下划线页签

- 页签条：`display: flex; gap: 16px; padding: 0 16px; border-bottom: 1px solid var(--rule)`。
- 页签：内边距 10px 0，下外边距 -1px，2px 透明底边，12px `--ink-3`；选中 `--ink` 500，底边 `--accent`。
- 切换几页内容用它；紧凑侧页可用分段页签（见浮层参考的运行侧页）。

## 勾选与开关

- 勾选框：16px，1.5px `--edge` 边，圆角 4px，纸面底；勾上 `--accent` 底与边，勾是 11px、**`--accent-ink`**、线宽 3。深色的 `--accent-ink` 是 `#111113`，白勾在深色黛蓝上只有约 1.86:1。
- 开关：32×18px 胶囊，关 `--rule-strong`，开 `--accent`；滑块 14px 纸色，位移 14px。
- 禁用：勾选框 `--wash-strong` 平面；开关开着也撤掉黛蓝，只靠滑块位置。
- 勾选行列表：行距 2px；每行向左让出 12px，内边距 10px 12px，圆角 10px，悬停 `--wash`；标题 600，说明 12px `--ink-2`。

## 折叠 details

出处：`run-sheet.css` 的 `.run-earlier`、`write-popover.css` 的 `.stage-write-more`

- 摘要行：`display: flex; align-items: center; gap: 6px; width: fit-content`，12px `--ink-2`，隐藏浏览器自带三角，焦点 `--focus-ring`。
- 左边 lucide 右箭头，展开时 140ms 转 90 度。
- 展开内容上空 8px；需要视觉归属时左边 2px `--rule` 竖线、左内边距 10px。
- 证据或依据可能很多时，摘要里写数量，展开后才显示明细；对话框里滚动只发生在正文区。

## 对比度速查

WCAG 相对亮度实测：

| 组合 | 浅色 | 深色 |
| --- | --- | --- |
| `--ink-3` 在登记的不透明底上（最低） | 4.64（外框） | 4.64（`--surface-2`） |
| `--ink-3` 在流程脊悬停叠色上（存量问题） | 约 4.19 | 另算 |
| `--danger` 在纸面 | 6.52 | 6.91 |
| 危险实心按钮字 | 6.57 | 7.76（白字 2.43，禁用） |
| `--accent` 在纸面 | 8.45 | 9.04 |
| `--ok` 在纸面 | 6.24 | 8.35 |
| `--warn` 在纸面 | 5.38 | 8.16 |
| `--danger-line` 报错边线对输入框内外 | 2.41 到 2.67 | 2.84 到 3.08 |

新组合先按合成后的颜色计算；普通文字不到 4.5:1 就换墨色等级，不要调颜色值。11px 小字压在 `--warn-soft` 上要用 `DESIGN.md` 混色表登记的 `color-mix(in srgb, var(--warn) 80%, var(--ink))`。
