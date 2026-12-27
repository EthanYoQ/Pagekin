# ADR-0070 作品封面规范资产存储与双路线生成

日期：2026-12-27，关联 `#1495`、`#1398`、`#279`。

## 背景

书房书架此前仅按作品名哈希展示五色纯文字默认封面，作者无法为不同题材的作品设置辨识度更高的装帧、上传本地封面图，也无法用已配置的 AI 模型生成封面方案。同时，项目数据库刚在上一波次升至 schema 15，为封面再做一次 SQLite 迁移会增加便携备份字段策略、旧项目迁移和跨版本兼容成本；而且书房在未打开作品时也需要快速展示最近项目的封面，不能为此打开每个项目的 SQLite。

## 决定

### 1. 零 SQLite 迁移：以规范原始资产存入 `.ai-novel/cover/`

- `LATEST_SCHEMA_VERSION` 保持为 `15`，不修改 SQLite 表结构。
- 封面配置与本地图片统一存放在 `<projectRoot>/.ai-novel/cover/`：
  - `cover.json`：版本 1 的 `BookCoverConfig`（`default` | `route-b` | `route-a` | `image`）。
  - `cover.<png|jpg|webp>`：仅当 `kind === 'image'` 时存在；切换为其他封面或更换扩展名时自动清理旧图片文件，恢复默认封面时清理整个封面目录内容。
- 将 `'cover'` 纳入 `CANONICAL_RAW_PROJECT_ASSETS`（`electron/services/project-format-migration.ts`），并在 `electron/services/portable-project-assets.ts` 的 `directoryExpected` 中登记为目录资产，使 `.ainovel` 便携导出、恢复、云备份和旧项目副本导入自动携带封面且经过一致的物理路径与硬链接/符号链接校验。
- 书房已关闭的最近项目通过既有预览能力令牌（`book-cover:read-preview`）经 `ProjectPeekService.resolveCapabilityProjectRoot` 校验后直接读取 `.ai-novel/cover/`，不打开 SQLite。

### 2. 纯函数白名单 SVG 净化与沙箱渲染边界

- `src/shared/safe-cover-svg.ts` 实现无 DOM 依赖的确定性白名单解析与序列化器 `sanitizeCoverSvg(rawSvg, mode)`：
  - 体积上限：`route-b-motif` 不超过 8 KiB，`route-a-full` 不超过 96 KiB。
  - 严格拒绝 XML DOCTYPE、ENTITY、CDATA、处理指令、注释、`<script>`、`<foreignObject>`、`<image>`、`<style>`、`<iframe>`/`<object>`/`<embed>`、动画元素、`on*` 事件属性、`style` 属性及任何外链/危险协议（包含实体编码绕过）；仅允许指向文档内已定义 `id` 的本地 `url(#id)` 或同文档 `#id` 引用。
  - `route-b-motif` 禁止 `<text>`/`<tspan>`，自动剥离铺满背景的矩形并归一为 `currentColor`，渲染端将净化后的抽象语法树直接转为受控 React SVG 元素（全程无 `dangerouslySetInnerHTML`），自然适配浅色与深色纸墨主题。
  - `route-a-full` 编码为 `data:image/svg+xml;charset=utf-8,...`，与本地上传图片一样放入隔离的 `<img>` 元素渲染，由浏览器图像解码器天然隔离脚本与外链请求。

### 3. 三模式封面编辑与主进程双路线 AI 生成

- 所有模型调用均在主进程完成（`book-cover:generate-ai`），复用既有 `LLMFactory` 与参数策略，支持窗口销毁时中止请求。
- **纸墨简封（推荐，`route-b`）**：支持 5 种纸墨色板、3 种版式（线装题签、现代腰封、框景纹章）、6 字以内卷印与 12 字以内腰封题词，完全支持离线实时编辑；调用 AI 生成时若模型返回的纹章未通过净化，自动回退到内置几何纸墨纹章，确保弱模型或本地模型下仍可稳定成稿。
- **本地上传图片（`image`）**：通过文件选择器读取 PNG/JPG/WebP（魔数校验，最大 10 MB），使用 `nativeImage` 等比缩放到不超过 900×1200 后原子落盘，并提供“封面底部叠加书名”开关。
- **意象插画（可选，`route-a`）**：提供显式已配置生成模型下拉选择与可选视觉意象提示；若生成结果未通过 SVG 净化，明确提示并提供一键切回“纸墨简封”的回退动作。

## 后果

- 既有未设置封面的作品零开销保持原有五色排版书封与测试兼容；已有便携包导出/恢复流程无需改变数据库版本即可完整往返封面。
- SVG 净化边界与图片魔数/物理路径边界全部集中于共享纯模块和主进程服务，安全约束可被单元测试直接锁定。
