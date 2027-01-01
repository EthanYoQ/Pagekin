## postprocess-single-regen-scenarios.mjs 的场景（已定稿章节单步重新生成剧情要点与角色状态，#1422）

场景在 `scripts/redesign/postprocess-single-regen-scenarios.mjs`。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `postprocess-single-regen` | 第 3 章定稿且后处理 `4 / 4 完成` 后，展开顶栏「更多操作」核对「重新生成章节剧情要点…」与「重新生成角色状态更新…」两项独立入口（`postprocess-single-regen-menu`）；挂起假模型触发角色状态单步重算，步骤行叠加显示「重新生成中…」且基线计数保持 `4 / 4 完成`（`postprocess-single-regen-running`）；放行损坏响应后步骤行叠加显示「重新生成失败，原结果已保留」、折叠 `<details>`「查看原因」（附「去设置」）与「重试」按钮，且 `post_process_runs.all_critical_passed` 保持为真（`postprocess-single-regen-failed`）；点「重试」恢复成功并继续单独重新生成章节剧情要点，验证林岚状态刷新写入且步骤区回到干净完成态。用假模型 | 第 3 章定稿后处理 | #1422 |
