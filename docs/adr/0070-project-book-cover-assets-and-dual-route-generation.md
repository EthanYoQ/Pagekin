# ADR-0070 作品封面规范资产存储与双路线生成

日期：2026-12-27，关联 `#1495`、`#1398`、`#279`。

## 背景

书房书架此前仅按作品名哈希展示五色纯文字默认封面，作者无法为不同题材的作品设置辨识度更高的装帧、上传本地封面图，也无法用已配置的 AI 模型生成封面方案。同时，项目数据库刚在上一波次升至 schema 15，为封面再做一次 SQLite 迁移会增加便携备份字段策略、旧项目迁移和跨版本兼容成本；而且书房在未打开作品时也需要快速展示最近项目的封面，不能为此打开每个项目的 SQLite。

## 决定

### 1. 零 SQLite 迁移：以规范原始资产存入 `.ai-novel/cover/`

- `LATEST_SCHEMA_VERSION` 保持为 `15`，不修改 SQLite 表结构。
- 封面配置与本地图片统一存放在 `<projectRoot>/.ai-novel/cover/`：
  - `cover.json`：版本 1 的 `BookCoverConfig`（`default` | `route-b` | `route-a` | `image`），作为封面提交的唯一提交点。
  - `cover-<sha256前16位>.<png|jpg|webp>`（同时向后兼容 `cover.<png|jpg|webp>`）：仅当 `kind === 'image'` 时存在；保存新图时先原子写入新版本号文件，再原子提交 `cover.json`，提交成功后才清理被替代的旧图片与残留临时文件；若 `cover.json` 写入失败则回滚删除新写图片，保留原封面完好。
  - 恢复默认封面时仅清理受管的 `cover.json`、受管封面图片与 `.tmp` 文件，仅当目录清空时删除 `cover/` 目录，不破坏目录中可能存在的无关子目录。
- 将 `'cover'` 纳入 `CANONICAL_RAW_PROJECT_ASSETS`（`electron/services/project-format-migration.ts`），并在 `electron/services/portable-project-assets.ts` 中将 `cover/` 登记为目录资产，枚举时只纳入 `cover.json` 与合法命名的封面图片文件（跳过残留 `.tmp` 或无关子项，符号链接与硬链接仍 fail-closed），使 `.ainovel` 便携导出、恢复、云备份和旧项目副本导入自动携带封面且保持一致的物理路径校验。
- 书房已关闭的最近项目通过 `book-cover:read-preview` 校验预览能力令牌（`hasRecentPreviewCapability` 与 `ProjectPeekService.resolveCapabilityProjectRoot`）后，经文件描述符物理读取 `.ai-novel/cover/`，不打开 SQLite；令牌失效或被撤销时返回失败，不返回默认封面以防覆盖缓存中的有效封面。

### 2. 纯函数白名单 SVG 净化与沙箱渲染边界

- `src/shared/safe-cover-svg.ts` 实现无 DOM 依赖的确定性白名单解析与序列化器 `sanitizeCoverSvg(rawSvg, mode)`：
  - 体积上限：`route-b-motif` 不超过 8 KiB，`route-a-full` 不超过 96 KiB。
  - 严格拒绝 XML DOCTYPE、ENTITY、CDATA、处理指令、注释、`<script>`、`<foreignObject>`、`<image>`、`<style>`、`<iframe>`/`<object>`/`<embed>`、动画元素、`<use>`（消除循环或指数展开 DoS 风险）、重复 `id`、孤立 UTF-16 代理项与 XML 1.0 非法控制字符、`on*` 事件属性、`style` 属性、CSS 反斜杠转义（`\`）、CSS 注释（`/*`）、`image-set()`/`cross-fade()`/`src()` 及任何外链或危险协议（包含实体编码绕过）；`clip-path`/`mask` 仅允许 `none` 或本地 `url(#id)`，所有本地引用校验在背景剥离等变换完成后执行。
  - `route-b-motif` 禁止 `<text>`/`<tspan>`，自动剥离可见树中的全幅背景矩形（保留 `<defs>` 内几何定义）并保留根元素上已校验的继承绘制属性（如 `stroke`、`stroke-width`），色彩归一为 `currentColor`；渲染端使用 `useId()` 为每次挂载隔离所有内联 `id` 与 `url(#id)`/`href` 引用，将净化后的抽象语法树转为受控 React SVG 元素（全程无 `dangerouslySetInnerHTML`），自然适配浅色与深色纸墨主题。
  - `route-a-full` 编码为 `data:image/svg+xml;charset=utf-8,...`，与本地上传图片一样放入隔离的 `<img>` 元素渲染，由浏览器图像解码器天然隔离脚本与外链请求。

### 3. 三模式封面编辑与主进程双路线 AI 生成

- 所有模型调用均在主进程完成（`book-cover:generate-ai`），复用既有 `LLMFactory` 与参数策略，支持窗口销毁时中止请求；未显式指定模型时，双路线统一按 `planning` 阶段路由并在缺失时回退到首个可用生成模型。
- **纸墨简封（推荐，`route-b`）**：支持 5 种纸墨色板、3 种版式（线装题签、现代腰封、框景纹章）、6 字以内卷印与 12 字以内腰封题词，完全支持离线实时编辑；AI 响应无法解析为合法 JSON 对象时直接返回失败，合法 JSON 中纹章缺失或未通过净化时回退到内置几何纸墨纹章。
- **本地上传图片（`image`）**：通过文件选择器读取 PNG/JPG/WebP（魔数校验，最大 10 MB），要求 `nativeImage.createFromBuffer` 成功解码且尺寸有效正数（损坏或截断文件报 `BOOK_COVER_IMAGE_FORMAT_INVALID`），超出 900×1200 时等比缩放并经版本号文件原子落盘，并提供“封面底部叠加书名”开关。
- **意象插画（可选，`route-a`）**：提供显式已配置生成模型下拉选择与可选视觉意象提示；若生成结果未通过 SVG 净化，通过标准纸墨 `<Notice>` 明确提示并提供一键切回“纸墨简封”的回退动作；AI 生成期间允许随时取消或关闭弹窗并丢弃晚到响应。

## 后果

- 既有未设置封面的作品零开销保持原有五色排版书封与测试兼容；已有便携包导出/恢复流程无需改变数据库版本即可完整往返封面。
- SVG 净化边界、图片解码与原子落盘边界、物理文件描述符校验全部集中于共享纯模块和主进程服务，安全与恢复契约可被单元测试直接锁定。
