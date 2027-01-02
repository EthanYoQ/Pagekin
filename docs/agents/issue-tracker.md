# Issue tracker: GitHub

本仓库的规格、PRD 与实施任务使用 GitHub Issues 管理，所有操作默认通过 `gh` CLI 或已连接的 GitHub 工具完成。通用的提交 Issue、提 PR、脱敏与 AI 辅助披露流程统一见 [`CONTRIBUTING.md`](../../CONTRIBUTING.md)，本文只保留 Agent 协作所需的仓库目标、权限与发布边界。

## 约定

- 创建、读取、评论、加标签和关闭任务时，以 `EthanYoQ/Pagekin` 为目标仓库。
- 仅在当前任务具备明确的对外操作授权时，才创建、评论、打标签或关闭 GitHub Issue；无授权时保持只读。
- GitHub PR 不作为外部需求分流入口；只有用户明确指定的 PR 才进入审查流程。
- 规格 Issue 不因拆分实施 tickets 而自动关闭或改写。
- 实施 ticket 使用正文中的 `Blocked by` 记录依赖；GitHub 原生 issue dependency 可用时，同时写入原生依赖关系。
- 状态与类别标签按 [`triage-labels.md`](triage-labels.md) 维护。

## 发布与合并

- 源码、规格与工作流配置通过普通 Git 提交发布。
- 安装包、更新元数据和其他大体积构建产物不得提交到 Git 或 Git LFS。
- “仅测试云端构建”产生的安装包只能作为 GitHub Actions Artifact 保存，不得自动创建或修改 Release。
