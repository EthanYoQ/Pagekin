## finalized-blueprint-infer-scenarios.mjs 的场景（为缺蓝图的已定稿章节补反推蓝图与模型窗口动态分批，#1421）

场景在 `scripts/redesign/finalized-blueprint-infer-scenarios.mjs`。

| 名称 | 检查 | 截图停在 | 对应 |
|---|---|---|---|
| `finalized-blueprint-infer` | 作品含 5 章已定稿正文（第 1、3 章已有手写蓝图，第 2 章超一万字，第 4、5 章各七千余字），在 16K 规划模型下打开「更多蓝图操作 → 为缺蓝图的定稿章反推蓝图…」弹窗展示「共 3 章：第 2、4、5 章」与动态缩批「预计分 3 批请求」（`finalized-blueprint-infer-dialog`）；点击开始反推逐批读取全文（含万字尾标不截断）并携带前置已存蓝图上下文，完成后全书 5 章蓝图齐备且第 1、3 章手写蓝图未被覆盖、菜单项自动禁用。用假模型 | 补齐全部缺失定稿章后的蓝图页（选中第 2 章） | #1421 |
