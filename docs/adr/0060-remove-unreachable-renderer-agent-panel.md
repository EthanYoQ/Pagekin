# 删除作者已打不开的智能体面板与渲染端智能体引擎

2026-12-05，#983。部分取代 ADR-0008。

状态：已接受。

## 背景

2026-10-11 维护者定「只隐藏聊天，代码保留」（`docs/research/ux-audit-1.2.2-preview-20261011/req-hide-ai-chat.md`），ADR-0008 与 ADR-0021 据此写明代码与 seam 保留，并约定真要删代码时再写新 ADR 取代 ADR-0008。2026-10-17 删除旧外壳（bbbf49850，#362）时，`AIPanel` 唯一的挂载点随之删除。此后作者在任何界面都打不开智能体面板。

## 决定

维护者 2026-12-05 定「确认不可达就删」。从渲染端与主进程的全部生产入口（`src/main.tsx`、`electron/main.ts`、`electron/preload.ts`、两个 worker）按 import 闭包计算，`AIPanel` 和它独占的代码都不在可达集内，渲染端构建产物里也没有面板独有的文案。以下代码整块删除：

- 面板组件：`src/components/panels/AIPanel.tsx` 与 `src/components/panels/agent/`，以及只被它们使用的 `MenuItem`、`useOutsideClick`、`utils/time`、`styles/agent-tools.css`。
- 渲染端智能体引擎：`agent-engine`、`context-builder`、`intent-router`、`src/services/agent/tools/` 下全部内置工具、`project-fact-targets`。
- 只为面板存在的 store：`agent-store`、`mcp-store`。

`propose_novel_config`、`propose_chapter_blueprint` 不带 `agentToolAction` 的直写分支随工具文件一起删除。注册它们的 `registerBuiltinTools` 与按名字执行工具的引擎都已不可达，@ 引用预取也在被删的 store 里。

不补替代入口。生成蓝图、填充配置、启动创作、检索知识库、绑定写作技能都已有页面按钮。

## 仍然成立的部分

ADR-0008 中主进程与共享层的约束继续成立：`electron/services/agent-generation.ts`、`agent-domain-tool-effect.ts`、`src/shared/agent-generation.ts`、`agent-response-protocol.ts` 仍由主进程注册，旧作品里的助手运行记录照常可读，`run-olddata` 场景继续验证打开这类作品不报错、界面不列出助手任务。`skill-registry` 与它引用的 `tool-registry` 仍被设置页的写作技能使用，保留；`agent-generation-client` 只剩 `tool-registry` 里的类型引用，也暂留。

这些可达但已无渲染端调用方的部分是否继续删除，另行判断。
