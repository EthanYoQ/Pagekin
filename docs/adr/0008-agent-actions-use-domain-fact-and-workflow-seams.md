# AI 助手动作必须通过项目事实与工作流 seam

状态：渲染端的面板、引擎与工具已按 [ADR-0060](0060-remove-unreachable-renderer-agent-panel.md) 删除；主进程的助手通道与领域工具也已删除。本 ADR 保留历史背景与原边界记录，现行义务按三类划分：已删除的助手与工具机制仅作历史参考；旧作品助手数据的兼容读取与核对义务归 [ADR-0060](0060-remove-unreachable-renderer-agent-panel.md)；仍有效的工作流权威运行注册、取消检查点、来源绑定与模型授权约束归 [ADR-0059](0059-workflow-command-execution-and-recovery.md)。

AI 写作助手的普通文件写入只产生助手文件产物，不得以同名 Markdown 暗示已经修改项目事实；故事架构、结构化角色名单、章节蓝图和章节创作必须分别通过既有领域提交或创作工作流 seam。工作流工具只有在前置条件通过、运行被真实注册并能返回绑定项目会话的工作流启动收据后才能报告成功。保留语义目标不允许由通用文件工具覆盖；未来如需导入自由文本，必须采用显式的候选事实、预览校验和原子提交流程，而不是后台反向解析 Markdown。这样牺牲通用文件工具对领域数据的表面灵活性，换取 Agent、编辑器、任务面板和 SQLite 事实源对“成功”的一致理解，并消除导航动作或游离文件被误报为领域变更的故障类别。

## 一、已删除的助手与工具机制（历史适用范围，注释清理 #852，已按 [ADR-0060](0060-remove-unreachable-renderer-agent-panel.md) 移除）

以下条目仅记录已删除的旧助手协议与工具注册机制的历史设计背景，不代表当前存在可调用的助手入口、工具注册表或助手模型选择能力：

### 历史共享协议口径（`src/shared/agent-generation.ts`，#852 第 3 个 PR）

- `protocolText`：历史规则：主进程只重建被接受的协议文本，隐藏推理绝不带上（原文：Main reconstructs only the accepted protocol; hidden reasoning is never included.）。
- `editorContext` 与 `current` 对应的“选区上下文不能替代项目规范事实、历史 ACK 不得覆盖渲染端更新编辑”等仍有效约束，现由 [ADR-0059](0059-workflow-command-execution-and-recovery.md) 承接。

### 历史工具注册机制说明（原工具注册表已按 [ADR-0060](0060-remove-unreachable-renderer-agent-panel.md) 删除，#852 第 4 个 PR）

- 原工具注册表曾统一管理旧助手可调用的工具（内置 Tool / MCP Tool / Skill Tool），通过 `name`（MCP 使用 `mcp__serverId__toolName` 命名空间）、`description`、`requiresConfirmation`、`resultOffset` 分段续读与按来源注销等接口约束工具执行。
- 原工具上下文中关于取消信号（`abortSignal`）、副作用提交边界（`markSideEffectStarted`）、独立持久化写入结果（`commitState`）、可观察启动回执（`runId`）及由作者显式选定模型（`selectedModelId`，不由模型参数决定）等仍适用于现行工作流的运行约束，已归位至 [ADR-0059](0059-workflow-command-execution-and-recovery.md)。

## 二、旧作品助手数据的兼容读取与核对义务（现行所有者：[ADR-0060](0060-remove-unreachable-renderer-agent-panel.md)，#852 第 6 个 PR）

主进程保留对旧作品中已有助手运行记录、历史收据与旧产物的只读兼容与来源核对，详细口径已归位至 [ADR-0060](0060-remove-unreachable-renderer-agent-panel.md)「仍然成立的部分」与「2026-12-05 追加」：

- `electron/repositories/generation-run-repository.ts`（`agentResponse` 仅作执行控制，不混入可见小说产物）。
- `electron/services/__tests__/graph-generation.test.ts`（冻结历史候选布局，已保存效果不得跨候选迁移）。
- `electron/services/agent-generation-context.ts`（绑定快照核对，不得将需确认工作流注册降级为免确认读取）。
- `electron/services/agent-generation.ts`（复用既有运行与尝试收据，`withChildEffect` 子效果只由主进程正式写入方在领域事务内提交）。
- `electron/services/generation-source-binding.ts`（`agentInput` 仅限内部历史准入，不接受通用 `generation:begin` 提交）。

## 三、仍有效的工作流运行与授权约束（现行所有者：[ADR-0059](0059-workflow-command-execution-and-recovery.md)，#852 第 4 / 7 个 PR）

以下源自本 ADR 但在当前工作流中持续有效的约束，已归位至 [ADR-0059](0059-workflow-command-execution-and-recovery.md)「承接自 ADR-0008 的现行工作流运行与授权约束」：

- `src/stores/workflow-store.ts`（`generationModelId` 由渲染端持有且不得由模型参数填充；`requiresConfirmation` 即使工作流自动运行仍须作者显式确认）。
- `src/services/workflows/chapter-workflow.ts`（`generationModelId` 仅冻结在本次草稿运行上）。
- `src/services/workflows/creative-workflow-launcher.ts`（`CreativeWorkflowLaunchOptions`、`assertActive` 取消检查点、`onRegistered` 权威可见后回调、`launchCreativeWorkflow` 唯一启动入口）。
