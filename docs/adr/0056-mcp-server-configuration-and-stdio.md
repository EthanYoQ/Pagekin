# MCP 服务器配置与标准输入输出消息（已移除）

2026-12-04，注释清理（#852）第 6 个 PR（electron）。

状态：已废弃并移除（2027-01-03）。

## 变更说明

ADR-0060 移除渲染端 `AIPanel` 与 `mcp-store` 后，主进程 `electron/mcp/`（`mcp-manager.ts`、`mcp-ipc-bridge.ts`）与 `src/shared/ipc-channels.ts` 中的 `MCPChannels` 已无任何生产调用方，属于早期内置聊天面板遗留的 MCP 客户端代码。经维护者确认，已完整移除主进程 MCP 客户端实现、启动注册与 9 个 `mcp:*` 通道。

老用户全局迁移清单（`electron/services/global-data-migration.ts` 的 `GLOBAL_OBJECTS`）中对历史 `mcp_config.json` 文件的兼容记录保持不变，避免影响已存在迁移回执的老用户启动。若未来需要开放外部 Agent 操作书童的能力，再按新架构单独设计实现。
