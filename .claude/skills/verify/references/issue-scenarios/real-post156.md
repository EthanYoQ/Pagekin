## real-post156-scenarios.mjs 的场景（1.5.6 之后改版区域的真实模型实机验证）

场景在 `scripts/redesign/real-post156-scenarios.mjs`，均使用真实模型（需带 `--real-model` 并设置 `SILICONFLOW_API_KEY`，可选 `SILICONFLOW_GENERATION_MODEL` 指定模型如 `zai-org/GLM-5.3-Flash`，兼容 `--theme light` 与 `--theme dark`）。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `real-post156-blueprint-ripple` | 预置故事秘密后在蓝图页用真实模型执行「AI 检查」，再经页头 `…` 菜单「按指令微调多章…」打开 580px `BlueprintRippleDialog` 生成真实联动微调预览并勾选写入（需 `SILICONFLOW_API_KEY`） | 蓝图页检查结果、580px 微调配置页、审稿卡片式预览页 | #1526 |
| `real-post156-cover-and-skills` | 在书房打开 640px `BookCoverDialog` 用真实模型执行「AI 生成装帧方案」并保存纸墨封面，随后在设置「写作 Skills」页绑定内置审稿 Skill 并打开查看弹窗（需 `SILICONFLOW_API_KEY`） | 640px 封面对话框、写作 Skills 设置页 | #1526 |
| `real-post156-story-secrets-chapter` | 预置故事秘密与第 1–2 章定稿，用真实模型写作第 3 章并校验视角保密约束、完成审稿修稿合并，再切换到知识库页核对书架视图（需 `SILICONFLOW_API_KEY`） | 第 3 章正文与审稿视图、知识库书架页 | #1526 |
